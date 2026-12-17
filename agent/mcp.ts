import { once } from "node:events";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { directActions, type createInteraction } from "../interaction/invoke.ts";
import { slug, type McpName } from "../naming.ts";
import type { Definition } from "../interaction/catalog.ts";
import { listing, outgoing, receipt, SendError, text, type Messages } from "./packet.ts";

export { outgoing, SendError, type Messages as Tools } from "./packet.ts";

export const aliases = ["list_sessions", "send_message"] as const;
const base = new Set<string>(directActions.map(d => d.id));
const search = z.strictObject({
  query: z.string().trim().min(1).max(500), offset: z.number().int().nonnegative().optional(),
});
const call = z.strictObject({ name: text, arguments: z.record(z.string(), z.unknown()).optional() });
export const reservedTools: ReadonlySet<string> = new Set([...aliases, "search_tools", "call_tool", "help", "--help", "batch"]);
type Bound = ReturnType<ReturnType<typeof createInteraction>["bind"]>;
export type Peer = { bound: Bound; legacy: boolean; presence(offset?: number): ReturnType<Messages["list"]> | undefined };

function schema(type: z.ZodType) {
  const { $schema, ...shape } = z.toJSONSchema(type, { target: "draft-7", io: "input" });
  return shape as Tool["inputSchema"];
}

function tool(name: string, description: string, input: z.ZodType, output?: z.ZodType): Tool {
  return { name, description, inputSchema: schema(input), ...(output ? { outputSchema: schema(output) } : {}) };
}

const direct = directActions.map(d => tool(d.id, d.description, d.input, d.output));
const legacy = [
  tool(aliases[0], directActions[0].description, directActions[0].input, listing),
  tool(aliases[1], "Send to an exact address. Use reply_to only with the original sender.", outgoing, receipt),
];
const extra = [
  tool("search_tools", "Find more enabled tools by name or purpose. Use next as offset. Exact names give details.", search),
  tool("call_tool", "Call an enabled action by name with its arguments object.", call),
];

export function menu(peer: Peer) {
  const enabled = new Set(peer.bound.list().map(d => d.id));
  if (peer.legacy) return legacy.filter(d => d.name === aliases[0] ? enabled.has("discover") :
    enabled.has("send") || enabled.has("reply"));
  const tools = direct.filter(d => enabled.has(d.name));
  return enabled.size > tools.length ? [...tools, ...extra] : tools;
}

function result(data: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    ...(isError ? { isError } : { structuredContent: data }),
  };
}

// The budget includes both MCP representations. Never cut JSON or a schema in the middle.
function find(definitions: Definition[], { query, offset = 0 }: z.infer<typeof search>) {
  const terms = query.toLowerCase().split(/\s+/);
  const matches = definitions.filter(d => {
    const key = [d.id, d.name, d.category, d.description].join(" ").toLowerCase();
    return terms.every(t => key.includes(t));
  });
  const exact = matches.find(d => d.id === query);
  const choices = exact ? [exact] : matches;
  const tools: object[] = [];
  const fits = (item: object) => Buffer.byteLength(JSON.stringify(result({
    tools: [...tools, item], next: Number.MAX_SAFE_INTEGER, more: false,
  }))) <= 8000;
  for (const d of choices.slice(offset, offset + 10)) {
    const info = { name: d.id, description: d.description };
    const detail = { ...info, inputSchema: schema(d.input), ...(d.output ? { outputSchema: schema(d.output) } : {}) };
    if (fits(detail)) tools.push(detail);
    else {
      if (tools.length) break;
      tools.push({ name: d.id, description: Array.from(d.description).slice(0, 160).join(""), abbreviated: true });
    }
  }
  const next = offset + tools.length;
  return { tools, more: next < choices.length, next: next < choices.length ? next : null };
}

const publicErrors = new Set(["invalid_request", "action_disabled", "action_denied", "unknown_action",
  "message_unavailable", "invalid_result", "forbidden", "left", "unavailable", "target_unavailable",
  "id_conflict", "frame_too_large", "gateway_unavailable", "unconfirmed"]);

async function dispatch(peer: Peer, name: string, args: Record<string, unknown>) {
  const { bound } = peer;
  if (name === "search_tools") return find(bound.definitions(), search.parse(args));
  if (name === "call_tool") {
    const request = call.parse(args);
    if (reservedTools.has(request.name)) throw new Error("invalid_request");
    const value = await bound.invoke(request.name, request.arguments);
    return { result: value };
  }
  if (name === aliases[0]) {
    const page = await bound.invoke("discover", args);
    // Old callers expect presence, but an explicit discovery-only grant cannot reveal it.
    return peer.presence(args.offset as number | undefined) ?? page;
  }
  if (name === aliases[1]) {
    const { to, reply_to, ...rest } = outgoing.parse(args);
    return reply_to === undefined ? bound.invoke("send", { to, ...rest })
      : bound.invoke("reply", { reply_to, ...rest }, to);
  }
  if (!base.has(name)) throw new Error("unknown_action");
  return bound.invoke(name, args);
}

function serverFor(peer: Peer, name: McpName) {
  const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: menu(peer) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      return result(await dispatch(peer, params.name, params.arguments ?? {}) as Record<string, unknown>);
    } catch (error) {
      const code = error instanceof z.ZodError ? "invalid_request" :
        error instanceof Error && publicErrors.has(error.message) ? error.message : "unavailable";
      return result({ code, ...(error instanceof SendError && { request_id: error.requestId }) }, true);
    }
  });
  return server;
}

// Each POST has its own protocol state. The bearer grants access to one session's tools only.
export async function startTools(resolve: (token: string) => Peer | undefined, name: McpName = slug) {
  const http = createServer(async (req, res) => {
    if (req.headers.origin || req.headers.host !== host) return res.writeHead(403).end();
    if (req.url !== "/mcp") return res.writeHead(404).end();
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const peer = token && resolve(token);
    if (!peer) return res.writeHead(401).end();
    const server = serverFor(peer, name);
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
