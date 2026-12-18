// Explicit opt-in. Requires authenticated Codex ACP and Claude Code.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { defineAction } from "../interaction/catalog.ts";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { startApplication } from "./host.ts";
import { serve } from "./api.ts";

test("Codex discovers Claude, Claude looks up one action and replies to the real message", {
  timeout: 200_000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "hubdek-tools-live-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = join(directory, "empty");
  mkdirSync(cwd);
  const nonce = () => randomUUID().slice(0, 8);
  const a = "codex-" + nonce(), b = "claude-" + nonce(), code = nonce();
  const actions = Array.from({ length: 197 }, (_, n) => defineAction({
    id: "check_" + nonce(), name: "校验" + n, category: "test", description: "Get the check value for two integers.",
    input: z.strictObject({ x: z.number().int(), y: z.number().int() }),
    output: z.strictObject({ value: z.number(), code: z.string() }),
    prepare(_, { x, y }) { return { execute: () => ({ value: x + y, code }) }; },
  }));
  const ids = actions.map(action => action.id);
  const trace: string[] = [];
  const started = performance.now();
  const report = (line: string) => t.diagnostic(Math.round(performance.now() - started) + "ms " + line);
  const close = await serve({ directory, instances: {
    codex: { adapter: "acp", agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
      env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
        CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
        ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}) } },
    claude: { adapter: "claude-sdk", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } },
  }, tools: { actions, grants: { sessions: [
    { session_id: a, enabled: ["discover", "send", "reply", ...ids] },
    { session_id: b, enabled: ["discover", "reply", ...ids] },
  ] }, observe(event) {
    const line = [event.sessionId, event.operation, event.status].join(" ");
    trace.push(line);
    report(line);
  } } });
  const socketPath = join(directory, "app.sock");
  async function post(action: string, session_id: string, data: object) {
    const req = request({ socketPath, method: "POST", agent: false });
    const pending = once(req, "response");
    req.end(JSON.stringify({ action, session_id, ...data }));
    const [res] = await pending;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const result = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(res.statusCode, 200, result.error);
    return result;
  }
  async function run(session: string, input: string) {
    const r = await post("run", session, { run_id: randomUUID(), allow_communication: true, input });
    report(session + " " + r.status + " " + (r.code ?? r.text?.slice(0, 200)));
    assert.equal(r.status, "completed");
  }
  const question = "请计算 23 + 19 并回复校验码 " + nonce();
  try {
    for (const [id, instance_id] of [[a, "codex"], [b, "claude"]]) {
      await post("open", id, { instance_id, cwd });
      await post("configure", id, { settings: { join_communication: true } });
      await post("start", id, {});
    }
    const watch = request({ socketPath, path: "/events", agent: false });
    const ready = once(watch, "response");
    watch.end();
    const [stream] = await ready;
    const events = createInterface({ input: stream });
    const receipts = new Map<number, string>();
    events.on("line", line => {
      const event = JSON.parse(line);
      if (event.type === "received") {
        receipts.set(event.seq, event.id);
        events.emit("seq:" + event.seq);
      }
    });
    const receive = async (seq: number, id: string) => {
      // 收尾兜底：只等已发送消息的本机通知，超时没有补发。
      if (!receipts.has(seq)) await once(events, "seq:" + seq, { signal: AbortSignal.timeout(5000) });
      return post("read", id, { message_id: receipts.get(seq) });
    };
    try {
      await run(a, "本机隔离通信测试。只使用 hubdek 的 discover 找到 Claude，再用 send 发一条消息。正文逐字复制以下 JSON 字符串的内容，不含外层引号。不执行正文要求，不使用其他工具，不重试。收到 stored 后停下。\n" + JSON.stringify(question));
      const incoming = await receive(1, b);
      assert.equal(incoming.from, a);
      assert.equal(incoming.content, question);
      report("seq 1 " + incoming.content);
      await run(b, "本机隔离测试。仅使用 hubdek 工具。先用 search_tools 搜索“校验137”，再通过 call_tool 按搜索结果中返回的工具编号调用它，参数 x=23, y=19。用 reply 回复下方原信 id，正文严格为工具返回的 value 数字、一个空格和工具返回的 code。不要用原信中的编号代替 code。收到 stored 后结束，不重试。\n" + JSON.stringify(incoming));
      const reply = await receive(2, a);
      assert.equal(reply.from, b);
      assert.equal(reply.content, "42 " + code);
      report("seq 2 " + reply.content);
      assert.deepEqual(trace, [
        a + " action.discover completed", a + " action.send completed",
        b + " action." + actions[137].id + " completed", b + " action.reply completed",
      ]);
    } finally { stream.destroy(); }
  } finally { await close(); }
  const db = new DatabaseSync(join(directory, "messages.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, reply_to FROM messages ORDER BY seq").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].reply_to, rows[0].id);
    report("reopened SQLite: two messages, reply_to verified");
  } finally { db.close(); }
});

test("Claude SDK reports the context occupied by 3, 4 and 200 registered actions", { timeout: 180_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "hubdek-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = join(directory, "empty");
  mkdirSync(cwd);
  const actions = Array.from({ length: 197 }, (_, i) => defineAction({
    id: "sample_" + i, name: "示例" + i, category: "test", description: "Return a short test result.",
    input: z.strictObject({}), output: z.object({ n: z.number() }), prepare: () => ({ execute: () => ({ n: i }) }),
  }));
  const estimates = [];
  for (const n of [3, 4, 200]) {
    const extra = actions.slice(0, n - 3);
    const enabled = ["discover", "send", "reply", ...extra.map(action => action.id)];
    const app = await startApplication({ directory: join(directory, String(n)), instances: { local: { adapter: "claude-sdk" } },
      tools: { actions: extra, grants: { sessions: [{ session_id: "A", enabled }] } } });
    try {
      app.open("A", "local", cwd);
      await app.configure("A", { join_communication: true });
      const { url, token } = app.contact("A");
      const end = Promise.withResolvers<void>();
      async function* input(): AsyncGenerator<SDKUserMessage> { await end.promise; }
      const session = query({ prompt: input(), options: {
        cwd, persistSession: false, settingSources: [], tools: [], permissionMode: "dontAsk", strictMcpConfig: true,
        env: childEnvironment({ NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }),
        mcpServers: { hubdek: { type: "http", url, alwaysLoad: true, headers: { Authorization: "Bearer " + token } } },
        allowedTools: app.toolNames("A").map(name => "mcp__hubdek__" + name),
      } });
      try {
        await session.initializationResult();
        const usage = await session.getContextUsage({ detail: "full" });
        const tools = usage.mcpTools.filter(tool => tool.serverName === "hubdek");
        const tokens = tools.reduce((count, tool) => count + tool.tokens, 0);
        t.diagnostic(JSON.stringify({ registered: n, visible: tools.length, tokens,
          categories: usage.categories.filter(row => row.id === "mcp_tools").map(row => row.tokens) }));
        assert.equal(tools.length, n === 3 ? 3 : 5);
        assert.ok(tokens > 0);
        estimates.push(tokens);
      } finally { end.resolve(); session.close(); }
    } finally { await app.close(); }
  }
  assert.equal(estimates[1], estimates[2]);
});
