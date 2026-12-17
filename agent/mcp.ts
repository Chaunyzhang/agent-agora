import { once } from "node:events";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const text = z.string().min(1).refine(value => value.isWellFormed());
const listing = z.strictObject({
  self: text,
  sessions: z.array(z.strictObject({
    address: text, agent: text, title: text.optional(), connected: z.boolean(), state: text, receiving: z.boolean(),
  })),
  addresses: z.array(text).optional(),
  next: z.number().int().nonnegative().nullable(),
});
export const outgoing = z.strictObject({
  to: text, content: text, reply_to: text.optional(),
  request_id: text.optional().describe("Unique per send. Reuse only for an identical retry."),
});
const receipt = z.strictObject({ status: z.literal("stored"), id: text, from: text, to: text, request_id: text });
export type Tools = {
  list(offset?: number): z.infer<typeof listing>;
  send(input: z.infer<typeof outgoing>): Promise<z.infer<typeof receipt>>;
};

export class SendError extends Error {
  readonly requestId: string;
  constructor(code: string, requestId: string) {
    super(code);
    this.requestId = requestId;
  }
}

function result(data: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    ...(isError ? { isError } : { structuredContent: data }),
  };
}

function serverFor(peer: Tools) {
  const server = new McpServer({ name: "agora", version: "1.0.0" });
  server.registerTool("list_sessions", {
    description: "Find sessions and any standalone addresses. Pass next as offset for more.",
    inputSchema: z.strictObject({ offset: z.number().int().nonnegative().optional() }),
    outputSchema: listing, annotations: { readOnlyHint: true },
  }, ({ offset }) => {
    try { return result(peer.list(offset)); }
    catch { return result({ code: "unavailable" }, true); }
  });
  server.registerTool("send_message", {
    description: "Send one message to an exact address. Stored confirms storage only.",
    inputSchema: outgoing, outputSchema: receipt, annotations: { destructiveHint: false },
  }, async input => {
    try { return result(await peer.send(input)); }
    catch (error) {
      if (error instanceof SendError) return result({ code: error.message, request_id: error.requestId }, true);
      return result({ code: "unavailable" }, true);
    }
  });
  return server;
}

// Each POST has its own protocol state. The bearer grants access to one session's tools only.
export async function startTools(resolve: (token: string) => Tools | undefined) {
  const http = createServer(async (req, res) => {
    if (req.headers.origin || req.headers.host !== host) return res.writeHead(403).end();
    if (req.url !== "/mcp") return res.writeHead(404).end();
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const peer = token && resolve(token);
    if (!peer) return res.writeHead(401).end();
    const server = serverFor(peer);
    res.once("close", () => { void server.close(); });
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 1024 * 1024,
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("unavailable");
  const host = "127.0.0.1:" + address.port;
  return {
    url: "http://" + host + "/mcp",
    async close() {
      const done = once(http, "close");
      http.close();
      http.closeAllConnections();
      await done;
    },
  };
}
