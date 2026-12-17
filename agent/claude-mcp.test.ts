import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allowList } from "../allow-list.ts";
import { startGateway } from "../gateway-server.ts";
import { claudeSdk } from "./adapters/claude-sdk.ts";
import { startCommunication } from "./communication.ts";
import { AgentRuntime } from "./runtime.ts";

// The real Claude Code SDK process must discover, authorize and execute these tool calls.
// Only the model stream comes from the test server.
function respond(res: ServerResponse, index: number, tool?: string, args?: object) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: object) =>
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  send("message_start", { message: { id: "msg_" + index, type: "message", role: "assistant",
    model: "claude-sonnet-4-6", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } });
  const block = tool ? { type: "tool_use", name: tool, input: {}, id: "tool_" + index } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(args) } : { type: "text_delta", text: "ok" };
  send("content_block_start", { index: 0, content_block: block });
  send("content_block_delta", { index: 0, delta });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 3 } });
  send("message_stop", {});
  res.end();
}

test("Claude SDK 真实进程使用本机模型，按会话挂载 MCP，恢复后重新授权，未获准工具不能发送", {
  timeout: 30_000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "agora-claude-tools-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const gateway = await startGateway({ database: join(dir, "messages"), authenticate: allowList(new Map([
    ["one", { from: "one", read: ["one"], write: ["two"] }],
    ["two", { from: "two", read: ["two"], write: ["one"] }],
  ])) });
  const chat = await startCommunication(gateway.url);
  const [list, send] = chat.claudeTools;
  const seen: string[][] = [], results: string[] = [];
  const api = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return res.writeHead(404).end();
    const { messages, tools } = JSON.parse(text);
    const last = messages.at(-1).content;
    const prior = Array.isArray(last) && last.find(item => item.type === "tool_result");
    seen.push(tools.map((x: { name: string }) => x.name));
    if (prior) results.push(JSON.stringify(prior));
    switch (seen.length) {
      case 1: return respond(res, 1, list, {});
      case 2: return respond(res, 2, send, { to: "two", content: "first" });
      case 4: return respond(res, 4, send, { to: "two", content: "denied" });
      case 6: return respond(res, 6, send, { to: "one", content: "second" });
      default: respond(res, seen.length);
    }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  let allow = true;
  const instance = claudeSdk({
    model: "claude-sonnet-4-6", mcpServers: chat.claudeServers,
    allowedTools: s => allow || s.session_id === "two" ? chat.claudeTools : [list],
    env: {
      HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, CLAUDE_CONFIG_DIR: dir,
      ANTHROPIC_API_KEY: "example-test-only", ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", NO_PROXY: "127.0.0.1",
    },
  });
  const rt = new AgentRuntime(join(dir, "runs"), new Map([["sdk", instance]]), { timeoutMs: 12_000 });
  t.after(async () => {
    await chat.close();
    await rt.close();
    await gateway.close();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const delivered: string[] = [];
  for (const id of ["one", "two"]) {
    rt.open(id, "sdk", cwd);
    const member = chat.join(rt, id, { token: id });
    await member.listen({ onMessage(m) { delivered.push([m.seq, m.from, m.to, m.content].join(" ")); } });
  }
  async function run(session_id: string, run_id: string) {
    const outcome = await rt.run({ session_id, run_id, input: "Use the communication tools." });
    assert.equal(outcome.status, "completed", rt.inspect(run_id)?.error_code ?? undefined);
  }
  await run("one", "first");
  assert.ok([list, send].every(name => seen[0]?.includes(name)), "MCP tools absent from model request");
  assert.match(results[0], /two/);
  assert.match(results[1], /stored/);
  await rt.release("one");
  allow = false;
  await run("one", "denied");
  assert.match(results[2], /"is_error":true/);
  await run("two", "second");
  assert.match(results[3], /stored/);
  assert.deepEqual(delivered, ["1 one two first", "2 two one second"]);
});
