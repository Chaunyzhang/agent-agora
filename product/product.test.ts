import { promisify } from "node:util";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { startApplication } from "../application/host.ts";
import { connectGateway } from "../agent/gateway-client.ts";
import { connectTools } from "../agent/contact.ts";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { ProductStore } from "./store.ts";
import { localWorkspaces } from "./workspace.ts";

const instances = { test: { adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] } };
function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "product-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, instances, owner: "me" };
}
type Options = Parameters<typeof serveProduct>[0];
async function start(t: TestContext, options: Options) {
  const close = await serveProduct(options);
  t.after(close);
  const { call, events } = productClient(options.directory);
  async function create(name: string) {
    const contact = await call({ action: "create", title: name, instance_id: "test", request_id: name });
    const { session_id, contact_id, conversation_id } = contact;
    await call({ action: "join", session_id });
    assert.equal((await call({ action: "start", session_id })).can_send, true);
    return { target: { contact_id }, session_id, conversation_id };
  }
  async function send(target: object, request_id: string, content = request_id) {
    let receipt;
    for await (const event of events({ signal: AbortSignal.timeout(8000) })) {
      if (event.type === "ready") receipt = await call({ action: "send", target, request_id, content });
      if (event.type === "turn" && event.turn.error) assert.fail(event.turn.error);
      if (event.type === "turn" && event.turn.status === "replied" && event.turn.request_id === request_id) {
        return { ...receipt, reply_id: event.turn.reply_id };
      }
    }
    assert.fail("disconnected");
  }
  return { close, call, events, create, send };
}
function audit(options: Options) {
  const db = new DatabaseSync(join(options.directory, "runtime.sqlite3"), { readOnly: true });
  try { return db.prepare("SELECT status FROM runs ORDER BY rowid").all().map(r => r.status); }
  finally { db.close(); }
}

test("已有联系人未加入通信仍可找，查看、启停、星标不产生对话", async t => {
  const opts = temp(t);
  const app = await startApplication(opts);
  app.open("A", "test", opts.directory);
  await app.close();
  const { call, close } = await start(t, opts);
  const [a] = (await call({ action: "contacts" })).contacts;
  assert.equal(a.session_id, "A");
  assert.equal(a.joined, false);
  assert.notEqual(a.contact_id, a.conversation_id);
  const target = { contact_id: a.contact_id };
  assert.deepEqual((await call({ action: "history", target })).messages, []);
  const power = (action: string) => call({ action, session_id: "A" });
  const on = await power("start");
  assert.equal(on.connected, true);
  assert.equal(on.blocked, "not_joined");
  await assert.rejects(call({ action: "send", target, content: "hi", request_id: "k" }), /not_joined/);
  assert.equal((await power("join")).can_send, true);
  const standby = await power("stop");
  assert.deepEqual([standby.blocked, standby.can_wake, standby.can_send, standby.connected], [null,true,true,false]);
  await call({ action: "star", ...target, starred: true });
  await close();
  const next = await start(t, opts);
  const [b] = (await next.call({ action: "contacts" })).contacts;
  assert.equal(b.contact_id, a.contact_id);
  assert.equal(b.starred, true);
  assert.deepEqual((await next.call({ action: "recent" })).conversations, []);
});

test("两窗口同时发送、丢回执、重启重试只有一个执行，冲突请求拒绝", async t => {
  const opts = temp(t);
  const { call, create, close } = await start(t, opts);
  const a = await create("A"), b = await create("B");
  const send = { action: "send", request_id: "one", target: a.target, content: "你好" };
  const other = productClient(opts.directory);
  const [x, y] = await Promise.all([call(send), other.call(send)]);
  assert.equal(x.message_id, y.message_id);
  assert.equal(x.seq, 1);
  assert.ok(x.stored && x.created_at);
  await assert.rejects(call({ ...send, content: "你好 " }), /id_conflict/);
  await assert.rejects(call({ ...send, target: b.target }), /id_conflict/);
  await close();
  assert.deepEqual(audit(opts), ["completed"]);
  const next = await start(t, opts);
  const result = await next.call(send);
  assert.equal(result.status, "replied");
  const { messages } = await next.call({ action: "history", target: { conversation_id: a.conversation_id } });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m: { mine: boolean }) => m.mine), [true, false]);
  assert.equal(messages[1].id, result.reply_id);
  assert.equal(messages[1].reply_to, x.message_id);
  assert.equal(messages[0].turn.status, "replied");
  await next.close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("只读我参与的双向历史，恢复索引不会执行，范围过滤发生在分页前", async t => {
  const opts = temp(t);
  const access = { address: opts.owner, token: "owner-token", readOwnSent: true };
  const app = await startApplication({ ...opts, communication: { clients: [access] } });
  const me = await connectGateway({ ...app.gateway(), token: access.token }, opts.owner);
  try {
    for (const id of ["A", "B", "C"]) {
      app.open(id, "test", opts.directory);
      await app.configure(id, { join_communication: true });
    }
    await me.send({ id: "original", to: "A", content: "for A" });
    await app.send("A", { to: opts.owner, content: "from A", reply_to: "original" });
    await app.send("B", { to: opts.owner, content: "from B" });
    await app.send("C", { to: "A", content: "private" });
  } finally { me.close(); await app.close(); }
  const { call, close } = await start(t, { ...opts, sessions: ["A", "C"] });
  const { contacts, profiles } = await call({ action: "contacts" });
  assert.equal(contacts.length, 2);
  assert.deepEqual(profiles, []);
  const recent = await call({ action: "recent", limit: 1 });
  assert.equal(recent.conversations.length, 1);
  assert.equal(recent.next_cursor, null);
  assert.equal(recent.conversations[0].last.content, "from A");
  const res = await call({ action: "history", target: { contact_id: contacts[0].contact_id } });
  assert.deepEqual(res.messages.map((m: { content: string }) => m.content), ["for A", "from A"]);
  await assert.rejects(call({ action: "start", session_id: "B" }), /not_found/);
  await close();
  assert.deepEqual(audit(opts), []);
});

test("完整会话 · 稀疏序号、跨网关分帧、大量隐藏记录和离线双向历史", async t => {
  const opts = temp(t);
  const app = await startApplication(opts);
  const ids: string[] = [];
  try {
    for (const id of ["A","B","hidden","other"]) {
      app.open(id, "test", opts.directory);
      await app.configure(id, { join_communication:true });
    }
    ids.push((await app.send("A", { to:"B", content:"first" })).id);
    for (let i = 0; i < 40; i++) await app.send("hidden", { to:"other", content:"gap" });
    for (let i = 0; i < 7; i++) ids.push((await app.send("B", { to:"A", content:"x".repeat(740000) })).id);
    for (let i = 0; i < 19; i++) await app.send("hidden", { to:"A", content:"private" });
    ids.push((await app.send("A", { to:"B", content:"last" })).id);
  } finally { await app.close(); }
  const { call, close } = await start(t, { ...opts, sessions:["A","B"] });
  for (const {contact_id} of (await call({action:"contacts"})).contacts) {
    const command = { action:"history", view:"session", target:{contact_id}, limit:8 };
    const latest = await call(command);
    assert.deepEqual(latest.messages.map((m:any)=>m.id), ids.slice(1));
    const previous = await call({ ...command, cursor:latest.next_cursor });
    assert.deepEqual(previous.messages.map((m:any)=>m.id), ids.slice(0,1));
    assert.equal(previous.next_cursor, null);
    await assert.rejects(call({ ...command, cursor:"1.2" }), /invalid_cursor/);
    await assert.rejects(call({ ...command, view:undefined, cursor:latest.next_cursor }), /invalid_request/);
  }
  assert.deepEqual((await call({action:"recent"})).conversations, []);
  await close();
  assert.deepEqual(audit(opts), []);
});

test("历史正序、最近对话倒序，翻页过程中新增消息不重不漏", async t => {
  const { call, create, send } = await start(t, temp(t));
  const a = await create("A"), b = await create("B");
  await send(a.target, "one");
  await send(b.target, "two");
  const first = await call({ action: "recent", limit: 1 });
  assert.equal(first.conversations[0].conversation_id, b.conversation_id);
  const page = { action: "history", target: a.target, limit: 1 };
  const last = await call(page);
  assert.equal(last.messages[0].seq, 2);
  await send(a.target, "three");
  const earlier = await call({ ...page, cursor: last.next_cursor });
  assert.equal(earlier.messages[0].seq, 1);
  assert.equal(earlier.next_cursor, null);
  assert.equal((await call({ action: "recent", cursor: first.next_cursor })).conversations[0].last.seq, 2);
  assert.equal((await call({ action: "recent" })).conversations[0].last.seq, 6);
});

test("订阅断开后按游标补收，流式片段不补收，旧后台游标要求刷新", async t => {
  const opts = temp(t);
  const { events, create, send, close } = await start(t, opts);
  const a = await create("A");
  let after = "";
  for await (const event of events({ signal: AbortSignal.timeout(5000) })) {
    if (event.type === "ready") { after = event.cursor; break; }
  }
  const ack = await send(a.target, "seg", "segments");
  const ids = [];
  for await (const event of events({ after, signal: AbortSignal.timeout(5000) })) {
    assert.ok(!["preview", "reset"].includes(event.type));
    if (event.type === "message") ids.push(event.message.id);
    if (event.type === "ready") break;
  }
  assert.deepEqual(ids, [ack.message_id, ack.reply_id]);
  await close();
  const next = await start(t, opts);
  for await (const event of next.events({ after, signal: AbortSignal.timeout(5000) })) {
    assert.equal(event.type, "reset");
    break;
  }
  const { messages } = await next.call({ action: "history", target: a.target });
  assert.equal(messages.length, 2);
  assert.equal(messages[1].content, "abcd");
});

test("订阅就绪后空闲取消会结束等待中的 next，无需新事件", { timeout: 3000 }, async t => {
  const { events } = await start(t, temp(t));
  const controller = new AbortController();
  const stream = events({ signal: controller.signal });
  assert.equal((await stream.next()).value.type, "reset");
  assert.equal((await stream.next()).value.type, "ready");
  const pending = stream.next();
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).done, true);
  assert.equal(controller.signal.aborted, true);
});

test("单向通信或动作授权不足时禁止发送，受限入口不暴露管理权限", async t => {
  const opts = temp(t);
  const app = await startApplication(opts);
  for (const id of ["A", "B", "C"]) {
    app.open(id, "test", opts.directory);
    await app.configure(id, { join_communication: true });
  }
  await app.close();
  const { call, close } = await start(t, {
    ...opts, communication: { rules: [
      { from: "me", discover: [], send: ["A", "B"] },
      { from: "B", discover: [], send: ["me"] },
      { from: "C", discover: [], send: ["me"] },
    ] }, grants: { sessions: ["A", "C"].map(session_id => ({ session_id, enabled: ["reply"] })) },
  });
  for (const session_id of ["A", "B", "C"]) {
    const c = await call({ action: "start", session_id });
    assert.equal(c.blocked, "forbidden");
    assert.ok(!c.can_send);
    await assert.rejects(call({ action: "send", target: { contact_id: c.contact_id },
      request_id: "denied", content: "text" }), /forbidden/);
  }
  for (const command of [
    { action: "run" }, { action: "gateway" }, { action: "status", session_id: "A", include_cwd: true },
    { action: "contacts", from: "me" }, { action: "history", target: { session_id: "A" } },
    { action: "create", instance_id: "test", request_id: "x", title: "a", cwd: "/" },
  ]) await assert.rejects(call(command), /invalid_request/);
  assert.equal(JSON.stringify(await call({ action: "contacts" })).includes(opts.directory), false);
  assert.deepEqual((await call({ action: "recent" })).conversations, []);
  await close();
  assert.deepEqual(audit(opts), []);
});

test("执行中显式不排队仍拒绝插队和停止，超时后的重试与历史回放不重跑", async t => {
  const opts = temp(t);
  const { create, call, close } = await start(t, { ...opts, runTimeoutMs: 600 });
  const a = await create("A");
  const cmd = { action: "send", target: a.target, request_id: "busy", content: "stop" };
  const ack = await call(cmd);
  assert.equal((await call(cmd)).message_id, ack.message_id);
  await assert.rejects(call({ ...cmd, request_id: "other", queue:false }), /session_busy/);
  await assert.rejects(call({ action: "stop", session_id: a.session_id }), /session_busy/);
  await close();
  const next = await start(t, opts);
  assert.equal((await next.call(cmd)).status, "unknown");
  assert.equal((await next.call({ action: "turn", request_id: cmd.request_id })).error, "timeout");
  assert.equal((await next.call({ action: "history", target: a.target })).messages.length, 1);
  await next.close();
  assert.deepEqual(audit(opts), ["unknown"]);
});

test("确认丢失时只重交原回复，不重复运行", async t => {
  const opts = temp(t), file = join(opts.directory, "product.sqlite3");
  const { create, send, close } = await start(t, opts);
  const a = await create("A");
  const ack = await send(a.target, "one", "exact reply");
  await close();
  // Simulate interruption after the gateway commit, before the product saved the receipt.
  const store = new ProductStore(file);
  const original = store.turn("one")!;
  store.save({ ...original, status: "reply_pending", reply_id: null, pending: "exact reply" });
  store.close();
  const recovered = await start(t, opts);
  const result = await recovered.call({ action: "turn", request_id: "one" });
  assert.equal(result.status, "replied");
  assert.equal(result.reply_id, ack.reply_id);
  assert.equal((await recovered.call({ action: "history", target: a.target })).messages.length, 2);
  await recovered.close();
  const saved = new ProductStore(file);
  assert.equal(saved.turn("one")!.pending, null);
  saved.close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("原生执行已完成但正文在写入前丢失，恢复时标记 reply_missing", async t => {
  const opts = temp(t);
  const { create, close } = await start(t, opts);
  const a = await create("A");
  await close();
  const store = new ProductStore(join(opts.directory, "product.sqlite3"));
  const row = store.begin("lost", a.session_id, "missing");
  const client = { address: store.owner, token: "temporary", readOwnSent: true };
  const app = await startApplication({ ...opts, communication: { clients: [client] },
    validation:localWorkspaces(store,opts).validation });
  const gateway = await connectGateway({ ...app.gateway(), token: client.token }, store.owner);
  try {
    await app.start(a.session_id);
    await gateway.send({ id: row.message_id, to: a.session_id, content: "missing" });
    assert.equal((await app.run(a.session_id, row.run_id, "missing")).status, "completed");
  } finally { gateway.close(); store.close(); await app.close(); }
  const next = await start(t, opts);
  const status = await next.call({ action: "send", target: a.target, request_id: "lost", content: "missing" });
  assert.equal(status.status, "unknown");
  assert.equal(status.error, "reply_missing");
  assert.equal(status.stored, true);
  assert.equal((await next.call({ action: "history", target: a.target })).messages.length, 1);
  await next.close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("用户目录私有、拒绝双宿主和地址替换，不覆盖同名普通文件", async t => {
  const opts = temp(t);
  chmodSync(opts.directory, 0o755);
  await assert.rejects(serveProduct(opts), /private_directory_required/);
  chmodSync(opts.directory, 0o700);
  const { close } = await start(t, opts);
  await assert.rejects(serveProduct(opts), /locked/);
  await close();
  await assert.rejects(serveProduct({ ...opts, owner: "someone-else" }), /owner_mismatch/);
  const path = join(opts.directory, "product.sock");
  writeFileSync(path, "mine");
  await assert.rejects(serveProduct(opts), /socket_path_in_use/);
  assert.equal(readFileSync(path, "utf8"), "mine");
});

test("独立后台进程经公开接口创建和收发，客户端退出不影响后台，异常退出后清理旧套接字", {
  timeout: 15_000,
}, async t => {
  const { directory } = temp(t);
  async function launch() {
    const child = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
      cwd: directory, env: childEnvironment({ HUBDEK_HOME: directory, HUBDEK_INSTANCES: JSON.stringify(instances) }),
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      await exited;
    });
    const [result] = await Promise.race([once(child.stdout, "data"), exited]);
    assert.equal(String(result).trim(), '{"status":"ready"}');
    return { child, exited };
  }
  const first = await launch();
  const { call, events } = productClient(directory);
  const create = { action: "create", instance_id: "test", title: "A", request_id: "new" };
  const { session_id, contact_id } = await call(create);
  assert.equal((await call(create)).session_id, session_id);
  await call({ action: "join", session_id });
  await call({ action: "start", session_id });
  const target = { contact_id };
  const command = { action: "send", request_id: "one", target, content: "from client" };
  for await (const event of events({ signal: AbortSignal.timeout(8000) })) {
    if (event.type === "ready") await productClient(directory).call(command);
    if (event.type === "turn" && event.turn.status === "replied") break;
  }
  await call({ action: "stop", session_id });
  first.child.kill("SIGKILL");
  await first.exited;
  assert.ok(lstatSync(join(directory, "product.sock")).isSocket());
  const next = await launch();
  assert.equal((await call(command)).status, "replied");
  assert.equal((await call({ action: "history", target })).messages.length, 2);
  next.child.kill("SIGTERM");
  assert.equal((await next.exited)[0], 0);
  assert.deepEqual(audit({ directory, instances }), ["completed"]);
});

test("无效会话范围不能退回全部会话，空清单不可见、不可新建", async t => {
  const opts = temp(t);
  const app = await startApplication(opts);
  try { app.open("private", "test", opts.directory); } finally { await app.close(); }
  for (const value of ["null", "false", "0", '""', '"private"', '[null]']) {
    await assert.rejects(async () => {
      const close = await serveProduct({ ...opts, sessions: JSON.parse(value) });
      await close();
    }, /invalid_sessions/, value);
    await assert.rejects(serveProduct({ ...opts, replySessions: JSON.parse(value) }), /invalid_sessions/, value);
  }
  const { call } = await start(t, { ...opts, sessions: [] });
  assert.deepEqual(await call({ action: "contacts" }), { contacts: [], profiles: [] });
  await assert.rejects(call({ action: "start", session_id: "private" }), /not_found/);
  await assert.rejects(call({ action: "create", instance_id: "test", request_id: "one", title: "A" }), /forbidden/);
});

test("回复已写入但用户网关连接中断，补收后回执自动更新，无需重启或重交", {
  timeout: 10_000,
}, async t => {
  const opts = temp(t);
  const { call, create, events, close } = await start(t, opts);
  const a = await create("A");
  const transmit = WebSocket.prototype.send;
  let cut = false, writes = 0;
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: Parameters<typeof transmit>) {
    const packet = JSON.parse(String(args[0]));
    if (packet.type === "send" && packet.to === opts.owner) writes++;
    // Drop the first inbound delivery after the gateway committed the answer.
    if (!cut && packet.type === "message" && packet.message.to === opts.owner) {
      cut = true;
      this.terminate();
      return;
    }
    return Reflect.apply(transmit, this, args);
  });
  const request_id = "gap";
  let observed = false;
  for await (const event of events({ signal: AbortSignal.timeout(5000) })) {
    if (event.type === "ready") await call({ action: "send", target: a.target, request_id, content: "hello" });
    if (event.type === "message" && !event.message.mine) { observed = true; break; }
  }
  assert.ok(cut && observed);
  const { messages } = await call({ action: "history", target: a.target });
  const result = await call({ action: "turn", request_id });
  t.diagnostic("messages=" + messages.length + " status=" + result.status + " reply writes=" + writes);
  assert.equal(messages.length, 2);
  assert.equal(result.status, "replied");
  assert.equal(result.reply_id, messages[1].id);
  assert.equal(result.error, null);
  assert.equal(writes, 1);
  await close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("后台可代答但不给 Agent 开放工具，反向授权和单向通信均不能越权", async t => {
  const opts = temp(t);
  const grants = { sessions: [{ session_id: "B", enabled: ["reply"] }] };
  const app = await startApplication({ ...opts, tools: { grants } });
  try {
    for (const id of ["A", "B", "C"]) {
      app.open(id, "test", opts.directory);
      await app.configure(id, { join_communication: true });
    }
    const tools = await connectTools(app.contact("A"));
    try {
      assert.deepEqual((await tools.listTools()).tools, []);
      assert.equal((await tools.callTool({ name: "reply", arguments: { reply_to: "fake", content: "x" } })).isError, true);
      assert.deepEqual(app.toolNames("B"), ["reply"]);
    } finally { await tools.close(); }
  } finally { await app.close(); }
  const { call, send, close } = await start(t, { ...opts, grants, replySessions: ["A", "C"],
    communication: { rules: [
      { from: "me", discover: [], send: ["A", "B", "C"] },
      { from: "A", discover: [], send: ["me"] },
      { from: "B", discover: [], send: ["me"] },
    ] },
  });
  const { profiles } = await call({ action: "contacts" });
  assert.deepEqual(profiles, [{ instance_id: "test", agent: "fixture" }]);
  for (const session_id of ["A", "B", "C"]) {
    const c = await call({ action: "start", session_id });
    const target = { contact_id: c.contact_id };
    assert.equal(c.can_send, session_id === "A");
    if (c.can_send) {
      const ack = await send(target, "request", "hello");
      const { messages } = await call({ action: "history", target });
      assert.equal(messages.length, 2);
      assert.equal(messages[1].reply_to, ack.message_id);
      assert.equal(messages[1].content, "hello");
    } else {
      assert.equal(c.blocked, "forbidden");
      await assert.rejects(call({ action: "send", target, request_id: session_id, content: "x" }), /forbidden/);
    }
  }
  await close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("回复发件连接丢失存储确认，只按原编号核对，用户仍只收到一条回复", async t => {
  const opts = temp(t);
  const { call, create, send, close } = await start(t, opts);
  const { target } = await create("A");
  const transmit = WebSocket.prototype.send;
  const answers: string[] = [];
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: Parameters<typeof transmit>) {
    const packet = JSON.parse(String(args[0]));
    if (packet.type === "stored" && packet.message.to === opts.owner) {
      answers.push(packet.message.id);
      if (answers.length === 1) { this.terminate(); return; }
    }
    return Reflect.apply(transmit, this, args);
  });
  const result = await send(target, "lost-receipt");
  const { messages } = await call({ action: "history", target });
  assert.deepEqual(answers, [result.reply_id, result.reply_id]);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].id, result.reply_id);
  await close();
  assert.deepEqual(audit(opts), ["completed"]);
});

test("未声明的配置和命令必须拒绝，不能静默采用默认授权", async t => {
  const options = temp(t);
  const extra = { ...options, unknownPolicy: ["A", "B"] };
  await assert.rejects(serveProduct(extra), /invalid_configuration/);
  await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, "server.ts")],
    { env: { HUBDEK_HOME: options.directory, PRODUCT_UNKNOWN_POLICY: "[]" }, timeout: 5000 }), /invalid_configuration/);
  const close = await serveProduct(options);
  try {
    const { call } = productClient(options.directory);
    await assert.rejects(call({ action: "unknown", from: "A", to: "B", request_id: "x", content: "x" }), /invalid_request/);
    assert.deepEqual((await call({ action: "recent" })).conversations, []);
  } finally { await close(); }
});

test("产品库缺失必要字段必须在恢复前拒绝且不改变表结构", t => {
  const { directory } = temp(t);
  const file = join(directory, "product.sqlite3");
  const store = new ProductStore(file, "me");
  store.begin("q", "B", "hello");
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("ALTER TABLE turns DROP COLUMN notice"); }
  finally { db.close(); }
  assert.throws(() => new ProductStore(file, "me"), /unsupported_schema/);
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.throws(() => after.prepare("SELECT notice FROM turns"), /no such column/);
    assert.equal(after.prepare("SELECT status FROM turns").get()?.status, "sending");
  } finally { after.close(); }
});
