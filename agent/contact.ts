import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { receipt, text } from "./packet.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

// Optional CLI. A caller supplies only its session's MCP credential, never the gateway token.
export async function connectTools({ url, token }: { url: string; token: string }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url) || !token) throw new Error("invalid_access");
  const client = new Client({ name: "agora-contact", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
  });
  try { await client.connect(transport); }
  catch { await client.close(); throw new Error("connection_failed"); }
  return client;
}

const fields = z.record(z.string(), z.unknown());
const submission = z.enum(["send", "reply", "send_message"]);
const batch = z.strictObject({
  batch_id: text,
  items: z.array(z.strictObject({ action: submission, input: fields })).min(1),
  start: z.number().int().nonnegative().default(0),
  details: z.boolean().default(false),
});

type Response = { ok: boolean; data: Record<string, unknown> };
function failure(code: string, request_id?: string): Response {
  return { ok: false, data: request_id ? { code, request_id } : { code } };
}

// Allocate before crossing the transport. A lost response cannot supply a server-generated ID.
async function invoke(client: Client, name: string, input: Record<string, unknown>): Promise<Response> {
  const proxy = name === "call_tool";
  const action = proxy ? input.name : name;
  const writing = submission.safeParse(action).success;
  const args = proxy && writing ? fields.parse(input.arguments) : input;
  const requestId = writing ? text.parse(args.request_id === undefined ? randomUUID() : args.request_id) : undefined;
  if (requestId) args.request_id = requestId;
  try {
    const response = CallToolResultSchema.parse(await client.callTool({
      name, arguments: proxy && writing ? { ...input, arguments: args } : args,
    }));
    if (response.isError) {
      const first = response.content[0];
      if (first?.type !== "text") throw new Error();
      const error = z.object({ code: z.string().regex(/^[a-z_]+$/) }).parse(JSON.parse(first.text));
      return failure(writing && error.code === "invalid_result" ? "unconfirmed" : error.code, requestId);
    }
    if (!response.structuredContent) throw new Error();
    if (writing) {
      const ack = receipt.parse(proxy ? response.structuredContent.result : response.structuredContent);
      if (ack.request_id !== requestId || (args.to !== undefined && ack.to !== args.to)) throw new Error();
    }
    return { ok: true, data: response.structuredContent };
  } catch {
    return failure(writing || proxy ? "unconfirmed" : "unavailable", requestId);
  }
}

// A batch is an immutable input manifest. The index stays absolute across restarts.
async function runBatch(client: Client, input: unknown): Promise<Response> {
  const { batch_id, start, items, details } = batch.parse(input);
  if (start >= items.length) throw new Error("invalid_request");
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const id = item.input.request_id === undefined
      ? "batch-" + createHash("sha256").update(JSON.stringify([batch_id, index])).digest("hex")
      : text.parse(item.input.request_id);
    if (seen.has(id)) throw new Error("invalid_request");
    seen.add(id);
    item.input.request_id = id;
  }
  const results = [], failures = [];
  let stored = 0, next = start;
  for (; next < items.length; next++) {
    const item = items[next];
    const { ok, data } = await invoke(client, item.action, item.input);
    if (!ok) {
      failures.push({ index: next, ...data });
      if (data.code === "unconfirmed" || data.code === "unavailable" || data.code === "gateway_unavailable") break;
    } else {
      stored++;
      if (details) results.push({ index: next, ...data });
    }
  }
  return { ok: failures.length === 0, data: { batch_id, total: items.length, start, stored, failures,
    resume_from: next < items.length ? next : null, ...(details && { results }) } };
}

async function readInput(raw: string) {
  if (raw !== "-") return JSON.parse(raw);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 16 * 1024 * 1024) throw new Error("frame_too_large");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function main(): Promise<Response> {
  const [name, raw = "{}", ...extra] = process.argv.slice(2);
  if (!name || extra.length) return failure("invalid_request");
  const input = fields.parse(await readInput(raw));
  const client = await connectTools({ url: process.env.AGORA_MCP_URL ?? "", token: process.env.AGORA_MCP_TOKEN ?? "" });
  try {
    if (name === "batch") return await runBatch(client, input);
    if (submission.safeParse(name).success || name === "list_sessions" || name === "call_tool" || name === "search_tools") {
      return await invoke(client, name, input);
    }
    const menu = await client.listTools().catch(() => undefined);
    if (!menu) return failure("unavailable");
    if (name === "help" || name === "--help") return { ok: true, data: { version: 1, tools: menu.tools } };
    // Only commands in the actual menu are sent by name. Extensions use the same checked proxy.
    return await (menu.tools.some(tool => tool.name === name)
      ? invoke(client, name, input) : invoke(client, "call_tool", { name, arguments: input }));
  } finally { await client.close(); }
}

if (import.meta.main) {
  const response = await main().catch(error =>
    failure(["invalid_access", "connection_failed", "frame_too_large"].includes(error.message) ? error.message : "invalid_request"));
  if (!response.ok) process.exitCode = 1;
  console.log(JSON.stringify(response.data));
}
