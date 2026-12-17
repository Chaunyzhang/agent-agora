import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { startApplication } from "../application/host.ts";
import { defineAction } from "../interaction/catalog.ts";
import type { ToolOptions } from "./communication.ts";
import { connectTools } from "./contact.ts";

const core = ["discover", "send", "reply"];
const grant = (enabled: string[]) => ({ sessions: [
  { session_id: "A", enabled }, { session_id: "B", enabled: ["discover", "reply"] },
] });
const limit = { timeout: 15_000 };
type Ticket = Parameters<typeof connectTools>[0];

async function setup(t: TestContext, options: ToolOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "ag-tools-"));
  const app = await startApplication({ directory, instances: { local: { adapter: "claude-sdk" } },
    tools: { grants: grant(core), ...options } });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  for (const id of ["A", "B", "C"]) {
    app.open(id, "local", directory);
    await app.configure(id, { join_communication: true });
  }
  return { app, directory };
}

async function client(t: TestContext, ticket: Ticket) {
  const peer = await connectTools(ticket);
  t.after(() => peer.close());
  return {
    tools: async () => (await peer.listTools()).tools,
    async call(name: string, args: object) {
      const result = await peer.callTool({ name, arguments: { ...args } });
      const first = (result.content as { text: string }[])[0];
      return JSON.parse(first.text);
    },
  };
}

async function cli(ticket: Ticket, name: string, args: object, exit = 0) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "contact.ts"), name, "-"], {
    env: { HUBDEK_MCP_URL: ticket.url, HUBDEK_MCP_TOKEN: ticket.token }, timeout: 10_000,
  });
  const output: Buffer[] = [], errors: Buffer[] = [];
  child.stdout.on("data", b => output.push(b));
  child.stderr.on("data", b => errors.push(b));
  const done = once(child, "close");
  child.stdin.end(JSON.stringify(args));
  const [status] = await done;
  assert.equal(status, exit, Buffer.concat(errors).toString());
  const raw = Buffer.concat(output).toString();
  assert.ok(!raw.includes(ticket.token));
  return JSON.parse(raw);
}

test("会话权限覆盖原命令、MCP、通用调用和 CLI，回复只能发给真实发件人", limit, async t => {
  const { app } = await setup(t);
  const a = await client(t, app.contact("A")), b = await client(t, app.contact("B"));
  const c = await client(t, app.contact("C"));
  assert.deepEqual((await a.tools()).map(x => x.name), core);
  assert.deepEqual((await b.tools()).map(x => x.name), ["discover", "reply"]);
  assert.deepEqual(await c.tools(), []);
  assert.equal((await c.call("list_sessions", {})).code, "action_disabled");
  const list = await a.call("discover", {});
  assert.equal(list.sessions.length, 2);
  assert.ok(!("state" in list.sessions[0]));
  const first = await a.call("send", { to: "B", content: "hi" });
  const direct = { to: "A", content: "not allowed" };
  for (const name of ["send", "send_message"]) {
    assert.equal((await b.call(name, direct)).code, "action_disabled");
    assert.equal((await cli(app.contact("B"), name, direct, 1)).code, "action_disabled");
  }
  const bypass = { name: "send", arguments: direct };
  assert.equal((await b.call("call_tool", bypass)).code, "action_disabled");
  assert.equal((await cli(app.contact("B"), "call_tool", bypass, 1)).code, "action_disabled");
  const answer = { reply_to: first.id, content: "yes", request_id: "x" };
  assert.equal((await b.call("send_message", { ...answer, to: "C" })).code, "invalid_request");
  assert.equal((await b.call("reply", { ...answer, to: "C" })).code, "invalid_request");
  const stored = await b.call("send_message", { ...answer, to: "A" });
  assert.equal(stored.to, "A");
  assert.equal((await app.read("A", stored.id)).content, "yes");
  assert.deepEqual(await cli(app.contact("B"), "reply", answer), stored);
  app.configureActions({ sessions: [] });
  assert.equal((await b.call("send_message", { ...answer, to: "A" })).code, "action_disabled");
});

test("200 个动作只公开 5 个入口，搜索预算、中文、精确查询、输出校验与撤权", limit, async t => {
  const actions = Array.from({ length: 197 }, (_, n) => defineAction({
    id: "extra_" + n, name: "查询" + n, category: "测试", description: "查询一项数据",
    input: z.strictObject({ n: z.number() }), output: z.strictObject({ value: z.number() }),
    prepare({ session_id }, args) {
      assert.equal(session_id, "A");
      return { execute: () => n === 196 ? { secret: "not for client" } : { value: n + args.n } };
    },
  }));
  const { app } = await setup(t, { actions, grants: grant([...core, ...actions.map(a => a.id)]) });
  const ticket = app.contact("A"), a = await client(t, ticket), b = await client(t, app.contact("B"));
  const tools = await a.tools();
  assert.deepEqual(tools.map(tool => tool.name), [...core, "search_tools", "call_tool"]);
  assert.deepEqual((await cli(ticket, "help", {})).tools, tools);
  assert.ok(!JSON.stringify(tools).includes("extra_"));
  const items = await a.call("search_tools", { query: "查询" });
  assert.ok(items.more && items.tools.length > 0 && items.tools.length <= 10);
  assert.ok(Buffer.byteLength(JSON.stringify(items)) < 8000);
  const page = await a.call("search_tools", { query: "查询", offset: items.next });
  assert.ok(page.tools.length > 0 && page.tools[0].name !== items.tools[0].name);
  const exact = await a.call("search_tools", { query: "extra_1" });
  assert.equal(exact.tools.length, 1);
  assert.equal(exact.tools[0].inputSchema.properties.n.type, "number");
  assert.equal(exact.tools[0].outputSchema.properties.value.type, "number");
  const params = { name: "extra_1", arguments: { n: 41 } };
  assert.deepEqual((await b.call("search_tools", { query: "extra" })).tools, []);
  assert.equal((await b.call("call_tool", params)).code, "action_disabled");
  assert.deepEqual((await a.call("call_tool", params)).result, { value: 42 });
  assert.deepEqual((await cli(ticket, "call_tool", params)).result, { value: 42 });
  assert.deepEqual((await cli(ticket, "extra_1", params.arguments)).result, { value: 42 });
  assert.equal((await a.call("call_tool", { name: "call_tool" })).code, "invalid_request");
  assert.equal((await a.call("call_tool", { name: "extra_1", arguments: { n: "x" } })).code, "invalid_request");
  assert.deepEqual(await a.call("call_tool", { ...params, name: "extra_196" }), { code: "invalid_result" });
  app.configureActions(grant(core));
  assert.equal((await a.call("call_tool", params)).code, "action_disabled");
  assert.equal((await a.tools()).length, 3);
  t.diagnostic("200 registered, 5 visible, " + Buffer.byteLength(JSON.stringify(tools)) +
    " bytes in menu, " + items.tools.length + " search matches, " + Buffer.byteLength(JSON.stringify(items)) + " bytes");
});

test("等待审批期间退出并以同一 ID 重新加入，旧凭证不能冒用新会话", limit, async t => {
  const entered = Promise.withResolvers<void>(), decision = Promise.withResolvers<boolean>();
  const { app } = await setup(t, { authorize() { entered.resolve(); return decision.promise; } });
  const a = await client(t, app.contact("A"));
  const pending = a.call("send", { to: "B", content: "late" });
  await entered.promise;
  await app.configure("A", { join_communication: false });
  await app.configure("A", { join_communication: true });
  decision.resolve(true);
  assert.equal((await pending).code, "left");
  await assert.rejects(a.tools());
});

// Drop a completed response between the real MCP server and the CLI, after the gateway commit.
async function dropReceipt(t: TestContext, ticket: Ticket, nth: number) {
  const ids: string[] = [];
  let handshakes = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const rpc = body.length ? JSON.parse(body.toString()) : {};
    if (rpc.method === "initialize") handshakes++;
    const drop = rpc.method === "tools/call" && ids.push(rpc.params.arguments.request_id) === nth;
    const upstream = request(ticket.url, { method: req.method, headers: { ...req.headers, host: new URL(ticket.url).host } },
      async response => {
        if (!drop) { res.writeHead(response.statusCode!, response.headers); response.pipe(res); return; }
        const reply = [];
        for await (const chunk of response) reply.push(chunk);
        assert.match(Buffer.concat(reply).toString(), /stored/);
        res.destroy();
      });
    upstream.on("error", () => res.destroy());
    upstream.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { ticket: { ...ticket, url: "http://127.0.0.1:" + address.port + "/mcp" }, ids, count: () => handshakes };
}

test("单次发送在回执丢失时仍有请求号，原号补交不重复，改正文被拒绝", limit, async t => {
  const { app } = await setup(t);
  const proxy = await dropReceipt(t, app.contact("A"), 1);
  const data = { to: "B", content: "hello" };
  const lost = await cli(proxy.ticket, "send", data, 1);
  assert.equal(lost.code, "unconfirmed");
  assert.ok(lost.request_id && lost.request_id === proxy.ids[0]);
  const retry = { ...data, request_id: lost.request_id };
  const sent = await cli(proxy.ticket, "send", retry);
  assert.equal(sent.status, "stored");
  assert.equal((await cli(proxy.ticket, "send", { ...retry, content: "changed" }, 1)).code, "id_conflict");
});

test("50 条批量消息，第 27 条丢回执，重启 CLI 从原位置补交，磁盘上只有 50 条", limit, async t => {
  const { app, directory } = await setup(t);
  const proxy = await dropReceipt(t, app.contact("A"), 27);
  const items = Array.from({ length: 50 }, (_, i) => ({
    action: "send", input: { to: "B", content: "消息-" + (i + 1) },
  }));
  const plan = { batch_id: "letters", items };
  const stopped = await cli(proxy.ticket, "batch", plan, 1);
  assert.equal(proxy.count(), 1);
  assert.equal(stopped.stored, 26);
  assert.equal(stopped.resume_from, 26);
  assert.ok(proxy.ids[26]);
  assert.deepEqual(stopped.failures, [{ index: 26, code: "unconfirmed", request_id: proxy.ids[26] }]);
  assert.equal(proxy.ids.length, 27);
  const done = await cli(proxy.ticket, "batch", { ...plan, start: stopped.resume_from, details: true });
  assert.equal(proxy.count(), 2);
  assert.equal(done.stored, 24);
  assert.equal(done.results.length, 24);
  assert.equal(done.resume_from, null);
  assert.equal(proxy.ids[26], proxy.ids[27]);
  assert.equal(new Set(proxy.ids).size, 50);
  await app.close();
  const db = new DatabaseSync(join(directory, "messages.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT seq, content FROM messages ORDER BY seq").all();
    assert.deepEqual(rows.map(m => m.content), items.map(i => i.input.content));
    t.diagnostic("26 confirmed + 1 lost receipt; 24 resumed, 2 CLI processes, " + proxy.count() +
      " MCP handshakes, " + proxy.ids.length + " submissions, SQLite seq 1.." + rows.at(-1)?.seq);
  } finally { db.close(); }
});

test("批次逐项鉴权，明确拒绝与未知结果分开，重复请求号在写入之前拒绝", limit, async t => {
  const { app } = await setup(t);
  const msg = await app.send("A", { to: "B", content: "hi" });
  const ticket = app.contact("B");
  const items = [
    { action: "send", input: { to: "A", content: "no" } },
    { action: "reply", input: { reply_to: msg.id, content: "ok" } },
  ];
  const reply = await cli(ticket, "batch", { batch_id: "mixed", items }, 1);
  assert.equal(reply.stored, 1);
  assert.equal(reply.failures[0].code, "action_disabled");
  assert.equal(reply.resume_from, null);
  const duplicated = items.map(i => ({ ...i, input: { ...i.input, request_id: "dup" } }));
  assert.equal((await cli(ticket, "batch", { batch_id: "dup", items: duplicated }, 1)).code, "invalid_request");
});

test("搜索长参数时不截断 JSON，超预算返回摘要，未授权工具不出现在结果里", limit, async t => {
  const extension = (id: string) => defineAction({
    id, name: "长参数", description: "说明".repeat(4000), category: "测试",
    input: z.strictObject({}), output: z.object({ ok: z.boolean() }),
    prepare() { return { execute: () => ({ ok: true }) }; },
  });
  const { app } = await setup(t, { actions: [extension("large"), extension("hidden")], grants: grant(["large"]) });
  const peer = await connectTools(app.contact("A"));
  t.after(() => peer.close());
  const response = await peer.callTool({ name: "search_tools", arguments: { query: "长参数" } });
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 8000);
  assert.doesNotMatch(JSON.stringify(response), /hidden/);
  const data = JSON.parse((response.content as { text: string }[])[0].text);
  assert.equal(data.tools.length, 1);
  assert.equal(data.tools[0].abbreviated, true);
  assert.equal(data.next, null);
});

test("批次每项复查会话开关并向规则提供真实目标，观察失败不改变结果", limit, async t => {
  const targets: string[] = [];
  const events: unknown[] = [];
  const { app } = await setup(t, {
    authorize(request) {
      targets.push(request.target!);
      if (targets.length === 2) app.configureActions(grant([]));
      return true;
    },
    observe(event) { events.push(event); throw new Error("observer unavailable"); },
  });
  const items = ["B", "C", "B"].map(to => ({ action: "send", input: { to, content: "private-message" } }));
  const result = await cli(app.contact("A"), "batch", { batch_id: "changes", items }, 1);
  assert.equal(result.stored, 1);
  assert.deepEqual(targets, ["B", "C"]);
  assert.deepEqual(result.failures.map((item: { code: string }) => item.code), ["action_disabled", "action_disabled"]);
  assert.equal(events.length, 3);
  assert.doesNotMatch(JSON.stringify(events), /private-message/);
});
