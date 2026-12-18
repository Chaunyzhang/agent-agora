import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "hubdek-claude-tools-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const gateway = await startGateway({ database: join(dir, "messages"), authenticate: allowList(new Map([
    ["one", { from: "one", read: ["one"], write: ["two"] }],
    ["two", { from: "two", read: ["two"], write: ["one"] }],
  ])) });
  const chat = await startCommunication(gateway.url);
  const list = "mcp__hubdek__discover", send = "mcp__hubdek__send";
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
    allowedTools: s => allow || s.session_id === "two" ? chat.claudeToolsFor(s) : [list],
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
  assert.ok(seen.every(names => !names.includes("Read") && !names.includes("Bash")));
});

test("Claude SDK 真实工具逐轮审批。无授权、拒绝和回调异常均不能读取文件", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-native-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const path = join(cwd, "sample.txt");
  writeFileSync(path, "read-proof-1346");
  const results: string[] = [], menus: string[][] = [];
  let index = 0;
  const api = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    menus.push(tools.map((item: { name: string }) => item.name));
    const content = messages.at(-1).content;
    const prior = Array.isArray(content) && content.find(item => item.type === "tool_result");
    if (prior) {
      results.push(JSON.stringify(prior));
      return respond(res, ++index);
    }
    return respond(res, ++index, "Read", { file_path: path });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const driver = claudeSdk({ model: "claude-sonnet-4-6", nativeTools: ["Read"], env: {
    HOME: dir, TMPDIR: dir, CLAUDE_CONFIG_DIR: dir, NO_PROXY: "127.0.0.1",
    ANTHROPIC_API_KEY: "example-test-only", ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  } });
  const rt = new AgentRuntime(join(dir, "runs"), new Map([["sdk", driver]]), { timeoutMs: 15_000 });
  t.after(async () => {
    await rt.close();
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const calls: string[] = [];
  rt.open("A", "sdk", cwd);
  for (const run_id of ["none", "no", "error", "yes"]) {
    const r = await rt.run({ session_id: "A", run_id, input: "Read sample.txt" }, {
      approve: run_id === "none" ? undefined : async req => {
        calls.push([req.session_id, req.run_id, req.tool].join(" "));
        if (run_id === "error") throw new Error("denied");
        return run_id === "yes" && (req.input as { file_path?: string }).file_path === path;
      },
    });
    assert.equal(r.status, "completed", rt.inspect(run_id)?.error_code ?? undefined);
  }
  assert.deepEqual(calls, ["A no Read", "A error Read", "A yes Read"]);
  assert.ok(menus.every(m => m.includes("Read") && !m.includes("Write") && !m.includes("Bash")));
  assert.deepEqual(results.map(r => r.includes("read-proof-1346")), [false, false, false, true]);
  assert.deepEqual(results.map(r => r.includes('"is_error":true')), [true, true, true, false]);
});
