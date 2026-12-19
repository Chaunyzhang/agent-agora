import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { connectGateway } from "../agent/gateway-client.ts";
import { subscribe, type Letter } from "../agent/inbox.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { acp } from "../agent/adapters/acp.ts";
import { applicationAccess, type Communication } from "./access.ts";
import { startApplication, type Application } from "./host.ts";
import { Settings } from "./settings.ts";
import { launchHost } from "./daemon-fixture.ts";

const peer = join(import.meta.dirname, "../agent/fixtures/acp-peer.ts");
const local = { timeout: 20_000 };
const profile = { adapter: "acp" as const, agent: "peer", command: process.execPath, args: [peer, "application"] };
const instances = { local: profile };
function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "hubdek-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function prompt(app: Application, id: string, input: string) {
  const result = await app.run(id, randomUUID(), input);
  assert.equal(result.type, "finished");
  assert.equal(result.status, "completed");
  return result.text;
}

test("宿主只读凭据 · 双向查询、动态撤权、无发送或预览权，既有凭据不扩权", local, async t => {
  const directory = temp(t);
  const visible = new Set(["A"]);
  const historyReader = { token: randomUUID(), allows: (id: string) => visible.has(id) };
  const communication = { clients: [{ token: randomUUID(), read: ["A"] }] };
  assert.throws(() => applicationAccess({ clients: [{ token: historyReader.token, read: [] }] }, historyReader),
    /invalid_communication/);
  const app = await startApplication({ directory, instances, communication, historyReader });
  t.after(() => app.close());
  for (const id of ["A", "B"]) {
    app.open(id, "local", directory);
    await app.configure(id, { join_communication: true });
  }
  await app.send("A", { to:"B", content:"one" });
  await app.send("B", { to:"A", content:"two" });
  async function client(token: string) {
    const ws = new WebSocket(app.gateway().url, { headers: { Authorization: "Bearer " + token } });
    await once(ws, "open");
    t.after(() => ws.terminate());
    return async (packet: object) => {
      const result = once(ws, "message");
      ws.send(JSON.stringify({type:"read", ...packet}));
      return JSON.parse(String((await result)[0]));
    };
  }
  const reader = await client(historyReader.token), inboxClient = await client(communication.clients[0].token);
  assert.equal((await reader({ from:"A" })).messages[0].content, "one");
  assert.equal((await reader({ to:"A" })).messages[0].content, "two");
  assert.equal((await inboxClient({ from:"A" })).code, "forbidden");
  assert.equal((await reader({ to:"B" })).code, "forbidden");
  assert.equal((await reader({ type:"send", id:"forged", to:"A", content:"x" })).code, "forbidden");
  assert.equal((await reader({ type:"subscribe", to:"A", live:true })).code, "forbidden");
  assert.equal((await reader({ type:"publish", to:"A", data:"x" })).code, "forbidden");
  visible.clear();
  assert.equal((await reader({ from:"A" })).code, "forbidden");
  assert.equal((await reader({ to:"A" })).code, "forbidden");
  visible.add("B");
  assert.equal((await reader({ to:"B" })).messages.length, 1);
  assert.equal((await inboxClient({ to:"A" })).messages.length, 1);
  assert.ok(app.list().every(row => !row.connected));
});

test("全量会话列表从运行库读取，旧会话无设置也可见，查询不启动进程", local, async t => {
  const directory = temp(t);
  const runtime = new AgentRuntime(join(directory, "runtime.sqlite3"), new Map([["local", acp(profile)]]));
  runtime.open("previous", "local", directory);
  await runtime.start("previous");
  const [row] = runtime.listSessions();
  assert.deepEqual(Object.keys(row).sort(), ["adapter", "agent", "created_at", "instance_id", "session_id"]);
  await runtime.close();
  assert.throws(() => runtime.listSessions(), /runtime_closed/);
  const app = await startApplication({ directory, instances });
  try {
    assert.equal(app.list().length, 1);
    assert.equal(app.list()[0].state, "offline");
    assert.equal(app.list()[0].title, null);
    assert.equal(app.list()[0].join_communication, false);
    assert.doesNotMatch(JSON.stringify(app.list()), /external_ref|cwd|token/);
    await assert.rejects(app.configure("missing", { auto_start: true }), /session_missing/);
    await assert.rejects(app.configure("previous", { title: "" }), /invalid_settings/);
    await app.configure("previous", { title: "local" });
    await app.configure("previous", { title: null });
    await assert.rejects(startApplication({ directory, instances }), /locked/);
  } finally { await app.close(); }
  const db = new DatabaseSync(join(directory, "application.sqlite3"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("PRAGMA table_info(session_settings)").all().map(x => x.name),
      ["session_id", "title", "auto_start", "join_communication"]);
    assert.equal(db.prepare("SELECT * FROM session_settings").all().length, 0);
  } finally { db.close(); }
});

test("管理端按需查询单个会话的工作目录，重启后可查且默认不公开", local, async t => {
  const directory = temp(t), cwd = join(directory, "工作目录");
  mkdirSync(cwd);
  const session = { session_id: "A" };
  const app = await startApplication({ directory, instances });
  try {
    assert.ok(!("cwd" in app.open("A", "local", cwd)));
    await app.configure("A", { join_communication: true });
    await app.start("A");
    assert.deepEqual(app.status("A", { includeCwd: true }), { ...app.status("A"), cwd: realpathSync(cwd) });
  } finally { await app.close(); }
  const host = await launchHost(directory, instances);
  try {
    const plain = await host.post("status", session);
    assert.equal(plain.connected, false);
    assert.ok(!("cwd" in plain));
    assert.deepEqual(await host.post("status", { ...session, include_cwd: false }), plain);
    const detail = await host.post("status", { ...session, include_cwd: true });
    assert.deepEqual(detail, { ...plain, cwd: realpathSync(cwd) });
    assert.doesNotMatch(JSON.stringify(detail), /external_ref|token/);
    assert.doesNotMatch(JSON.stringify(await host.post("list")), /cwd|external_ref|token/);
    await assert.rejects(host.post("status", { ...session, include_cwd: "true" }), /invalid_request/);
    await assert.rejects(host.post("list", { include_cwd: true }), /invalid_request/);
    await assert.rejects(host.post("start", { ...session, include_cwd: true }), /invalid_request/);
  } finally { await host.stop(); }
});

test("同品牌会话独立启停，未加入可直接使用，改名实时可见，退出撤销工具", local, async t => {
  const directory = temp(t);
  const app = await startApplication({ directory, instances });
  try {
    for (const id of ["a", "b", "c"]) app.open(id, "local", directory);
    await app.configure("a", { join_communication: true });
    await app.start("b");
    assert.equal(await prompt(app, "b", "servers"), "[]");
    assert.equal(app.discover("a").sessions.length, 0);
    await app.configure("b", { join_communication: true, title: "Old title" });
    assert.equal(await prompt(app, "b", "servers"), '["hubdek"]');
    const pid = await prompt(app, "b", "pid");
    await app.configure("b", { title: "New title", auto_start: true });
    assert.equal(await prompt(app, "b", "pid"), pid);
    assert.deepEqual(app.discover("a").sessions.map(s => [s.address, s.title, s.receiving]),
      [["b", "New title", true]]);
    const stopped = await app.stop("b");
    assert.ok(!stopped.connected && !stopped.receiving && stopped.joined && stopped.auto_start);
    assert.throws(() => process.kill(Number(pid), 0), /ESRCH/);
    await assert.rejects(app.run("b", "not-allowed", "pid"), /offline/);
    await app.start("b");
    await app.configure("b", { join_communication: false });
    assert.equal(await prompt(app, "b", "servers"), "[]");
    assert.equal(app.discover("a").sessions.length, 0);
    await assert.rejects(app.send("a", { to: "b", content: "none" }), /target_unavailable/);
    assert.equal(app.status("c").state, "offline");
  } finally { await app.close(); }
});

test("同一会话拒绝重叠变更，独立会话可用，连接异常退出后停止监听", local, async t => {
  const directory = temp(t);
  const app = await startApplication({ directory, instances });
  try {
    app.open("A", "local", directory);
    app.open("B", "local", directory);
    await app.configure("A", { join_communication: true });
    const starting = app.start("A");
    await assert.rejects(app.stop("A"), /session_busy/);
    await Promise.all([starting, app.start("B")]);
    const pid = Number(await prompt(app, "A", "pid"));
    const offline = Promise.withResolvers<void>();
    const off = app.watch(event => {
      if (event.session_id === "A" && !app.status("A").connected && !app.status("A").receiving) offline.resolve();
    });
    process.kill(pid, "SIGTERM");
    await offline.promise;
    off();
    assert.equal(app.status("A").state, "offline");
    assert.equal(app.status("B").state, "idle");
    await app.start("A");
    assert.equal(app.status("A").receiving, true);
    assert.notEqual(Number(await prompt(app, "A", "pid")), pid);
  } finally { await app.close(); }
});

test("重启时缺失实例只影响对应会话，设置保留，损坏游标不跳过也不自动执行", local, async t => {
  const directory = temp(t);
  let app = await startApplication({ directory, instances: { ...instances, missing: profile } });
  try {
    for (const id of ["A", "B", "C"]) {
      app.open(id, id === "A" ? "missing" : "local", directory);
      await app.configure(id, { auto_start: true, join_communication: true });
    }
    await app.close();
    const file = join(directory, createHash("sha256").update("B").digest("hex") + ".cursor");
    writeFileSync(file, "{}");
    app = await startApplication({ directory, instances });
    assert.deepEqual(app.list().map(s => [s.auto_start, s.connected, s.receiving, s.error]), [
      [true, false, false, "instance_missing"], [true, true, false, "invalid_cursor"], [true, true, true, undefined],
    ]);
    await assert.rejects(app.start("A"), /instance_missing/);
    assert.equal(app.status("A").auto_start, true);
    assert.equal(app.discover("C").sessions.length, 2);
  } finally { await app.close(); }
});

test("独立后台重启，在线通知、离线补收、应用游标和执行记录互不替代", local, async t => {
  const directory = temp(t);
  let host = await launchHost(directory, instances);
  try {
    const watch = await host.watch();
    for (const session_id of ["A", "B", "C"]) {
      await host.post("open", { session_id, instance_id: "local", cwd: directory });
      await host.post("configure", { session_id,
        settings: { title: "title-" + session_id, auto_start: session_id !== "B", join_communication: true } });
      await host.post("start", { session_id });
    }
    const fromA = async (content: string) => host.post("send", {
      session_id: "A", message: { to: "B", content, request_id: content },
    });
    const sent = await fromA("hello");
    const first = await watch.received(1);
    assert.equal(first.replay, false);
    assert.equal(first.id, sent.id);
    await host.post("stop", { session_id: "B" });
    await fromA("hello");
    const next = await fromA("offline");
    await assert.rejects(host.post("send", {
      session_id: "A", message: { to: "B", content: "different", request_id: "hello" },
    }), /id_conflict/);
    const cli = (action: string, raw?: string) => promisify(execFile)(process.execPath,
      [join(import.meta.dirname, "api.ts"), action, ...(raw ? [raw] : [])],
      { env: childEnvironment({ HUBDEK_HOME: directory }) });
    assert.equal(JSON.parse((await cli("list")).stdout).length, 3);
    await assert.rejects(cli("configure", JSON.stringify({ session_id: "A", settings: { listen_inbox: true } })),
      { code: 1 });
    assert.equal(watch.receipts.length, 1);
    const old = host.pid;
    await host.stop();
    host = await launchHost(directory, instances);
    assert.notEqual(host.pid, old);
    const rows = await host.post("list");
    assert.deepEqual(rows.map(s => [s.title, s.joined, s.connected, s.receiving]), [
      ["title-A", true, true, true], ["title-B", true, false, false], ["title-C", true, true, true],
    ]);
    const again = await host.watch();
    const b = await host.post("start", { session_id: "B" });
    assert.ok(b.connected && b.receiving && !b.auto_start);
    const replay = await again.received(2);
    assert.ok(replay.replay && replay.id === next.id);
    assert.equal((await host.post("read", { session_id: "B", message_id: next.id })).content, "offline");
    await assert.rejects(host.post("read", { session_id: "C", message_id: next.id }), /message_unavailable/);
    await fromA("now");
    assert.equal((await again.received(3)).replay, false);
    assert.deepEqual(again.receipts.map(x => x.seq), [2, 3]);
  } finally { await host.stop(); }
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0); }
  finally { db.close(); }
});

test("专有设置库拒绝其他数据库，后台拒绝公开目录和非法实例配置", local, async t => {
  const directory = temp(t);
  const shared = join(directory, "shared");
  mkdirSync(shared, { mode: 0o755 });
  const file = join(directory, "foreign");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE messages(content TEXT)");
  db.close();
  assert.throws(() => new Settings(file), /wrong_database/);
  assert.throws(() => new Settings(":memory:"), /disk_database_required/);
  await assert.rejects(startApplication({ directory: shared, instances }), /private_directory_required/);
  await assert.rejects(startApplication({ directory, instances: { bad: { ...profile, command: "" } } }),
    /invalid_instances/);
});

test("独立读者可在 B 离线时订阅与读历史，互不推进进度，不能代发或触发执行", local, async t => {
  const directory = temp(t);
  const tokens = [randomUUID(), randomUUID()];
  const policy = { clients: tokens.map(token => ({ token, read: ["B"] })) };
  let host = await launchHost(directory, instances, policy);
  try {
    for (const session_id of ["A", "B"]) {
      await host.post("open", { session_id, instance_id: "local", cwd: directory });
      await host.post("configure", { session_id, settings: { join_communication: true } });
    }
    const send = (content: string) => host.post("send", { session_id: "A", message: { to: "B", content } });
    async function receive(index: number) {
      const { url } = await host.post("gateway");
      const next = Promise.withResolvers<Letter>();
      const sub = await subscribe(url, tokens[index], "B", join(directory, "reader-" + index), async item => {
        next.resolve(item);
      });
      return async () => {
        const letter = await next.promise;
        await sub.close();
        return letter;
      };
    }
    const first = await receive(0), second = await receive(1);
    const sent = await send("one");
    assert.deepEqual((await Promise.all([first(), second()])).map(m => [m.id, m.replay]),
      [[sent.id, false], [sent.id, false]]);
    const advancing = await receive(0);
    const newer = await send("two");
    assert.equal((await advancing()).id, newer.id);
    const endpoint = await host.post("gateway");
    assert.deepEqual(Object.keys(endpoint), ["url"]);
    const reader = await connectGateway({ ...endpoint, token: tokens[1] });
    try {
      assert.equal((await reader.read("B", sent.id)).content, "one");
      await assert.rejects(reader.read("A", sent.id), /forbidden/);
      await assert.rejects(reader.send({ to: "B", content: "forged", id: randomUUID() }), /forbidden/);
    } finally { reader.close(); }
    await assert.rejects(subscribe(endpoint.url, tokens[0], "A", undefined, async () => {}), /forbidden/);
    assert.equal((await host.post("status", { session_id: "B" })).connected, false);
    await host.stop();
    host = await launchHost(directory, instances, policy);
    const resumed = await receive(0), behind = await receive(1);
    const replay = await behind();
    assert.deepEqual([replay.id, replay.replay], [newer.id, true]);
    const latest = await send("three");
    assert.equal((await resumed()).id, latest.id);
    const watch = await host.watch();
    await host.post("start", { session_id: "B" });
    await watch.received(3);
    assert.deepEqual(watch.receipts.map(m => m.id), [sent.id, newer.id, latest.id]);
    watch.close();
  } finally { await host.stop(); }
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 0); }
  finally { db.close(); }
});

test("独立地址可双向通信，不占用会话，发现与发送各自按外部规则执行", local, async t => {
  const directory = temp(t);
  const token = randomUUID(), address = "外部 / 01";
  const host = await launchHost(directory, instances, {
    clients: [{ token, address }],
    rules: [
      { from: "A", discover: ["B", address], send: [address] },
      { from: address, discover: [], send: ["B"] },
    ],
  });
  try {
    for (const session_id of ["A", "B", "C"]) {
      await host.post("open", { session_id, instance_id: "local", cwd: directory });
      await host.post("configure", { session_id, settings: { join_communication: true } });
    }
    const listing = await host.post("discover", { session_id: "A" });
    assert.deepEqual(listing.sessions.map(row => row.address), ["B"]);
    assert.deepEqual(listing.addresses, [address]);
    assert.equal((await host.post("list")).length, 3);
    assert.equal((await host.post("discover", { session_id: "C" })).sessions.length, 0);
    await assert.rejects(host.post("open", { session_id: address, instance_id: "local", cwd: directory }), /address_conflict/);
    await assert.rejects(host.post("send", { session_id: "A", message: { to: "B", content: "denied" } }), /target_unavailable/);
    await assert.rejects(host.post("send", { session_id: "C", message: { to: address, content: "denied" } }), /target_unavailable/);
    const sent = await host.post("send", { session_id: "A", message: { to: address, content: "request" } });
    const endpoint = await host.post("gateway");
    const client = await connectGateway({ ...endpoint, token }, address);
    try {
      assert.equal((await client.read(address, sent.id)).from, "A");
      const packet = { to: "B", content: "response", id: randomUUID() };
      await client.send(packet);
      assert.equal((await host.post("read", { session_id: "B", message_id: packet.id })).from, address);
      await assert.rejects(client.send({ ...packet, to: "C" }), /forbidden/);
      await host.post("configure", { session_id: "B", settings: { join_communication: false } });
      await assert.rejects(client.send({ ...packet, id: randomUUID() }), /forbidden/);
    } finally { client.close(); }
  } finally { await host.stop(); }
});

test("独立地址只按授权回查自己的已发历史，不能读取别人的对话或扩大订阅", local, async t => {
  const directory = temp(t), address = "本机 / 01", token = randomUUID();
  const clients = [{ token, address }, { token: randomUUID(), address: "X", readOwnSent: false }];
  let host = await launchHost(directory, instances, { clients });
  async function query(key: string, frame: object) {
    const { url } = await host.post("gateway");
    const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + key } });
    try {
      await once(ws, "open");
      const reply = once(ws, "message");
      ws.send(JSON.stringify({ type: "read", ...frame }));
      return JSON.parse((await reply)[0].toString());
    } finally { ws.close(); }
  }
  try {
    for (const session_id of ["A", "B"]) {
      await host.post("open", { session_id, instance_id: "local", cwd: directory });
      await host.post("configure", { session_id, settings: { join_communication: true } });
    }
    const own = { type: "send", id: randomUUID(), to: "A", content: "hello" };
    assert.equal((await query(token, own)).type, "stored");
    const other = await host.post("send", { session_id: "B", message: { to: "A", content: "private" } });
    const reply = await host.post("send", { session_id: "A", message: { to: address, content: "hi" } });
    assert.equal((await query(token, { from: address })).code, "forbidden");
    await host.stop();
    host = await launchHost(directory, instances, {
      clients: [{ token, address, readOwnSent: true }, clients[1]], rules: [],
    });
    assert.deepEqual((await query(token, { from: address })).messages.map((m: { id: string }) => m.id), [own.id]);
    assert.equal((await query(token, { to: address })).messages[0].id, reply.id);
    assert.equal((await query(token, { id: own.id })).messages[0].id, own.id);
    assert.deepEqual((await query(token, { id: other.id })).messages, []);
    for (const frame of [{ from: "B" }, { to: "A" }, { type: "subscribe", to: "A" }, own]) {
      assert.equal((await query(token, frame)).code, "forbidden");
    }
    assert.equal((await query(clients[1].token, { from: address })).code, "forbidden");
    assert.equal((await query(clients[1].token, { from: "X" })).code, "forbidden");
    assert.equal((await host.post("status", { session_id: "A" })).connected, false);
  } finally { await host.stop(); }
});

test("已发历史开关拒绝只读账户、指定他人地址和非布尔值", () => {
  const token = randomUUID();
  for (const client of [{ token, read: ["A"], readOwnSent: true }, { token, address: "X", readSent: ["A"] },
    { token, address: "X", readOwnSent: "true" }]) {
    assert.throws(() => applicationAccess({ clients: [client] } as Communication), /invalid_communication/);
  }
});

test("管理端按会话和任务号请求取消，迟到请求不能中止下一轮", local, async t => {
  const host = await launchHost(temp(t), instances);
  try {
    const session_id = "B";
    await host.post("open", { session_id, instance_id: "local", cwd: tmpdir() });
    await host.post("start", { session_id });
    const watch = await host.watch();
    for (const run_id of ["one", "two"]) {
      const busy = watch.changed(session_id);
      const running = host.post("run", { session_id, run_id, input: "stop" });
      await busy;
      assert.equal((await host.post("cancel", { session_id: "A", run_id })).requested, false);
      if (run_id === "two") assert.equal((await host.post("cancel", { session_id, run_id: "one" })).requested, false);
      assert.equal((await host.post("cancel", { session_id, run_id })).requested, true);
      assert.equal((await running).status, "cancelled");
    }
    watch.close();
    assert.equal((await host.post("status", { session_id })).state, "idle");
  } finally { await host.stop(); }
});

test("禁止重复授权、重复规则以及独立地址冒用已有会话", local, async t => {
  const directory = temp(t), token = randomUUID();
  const app = await startApplication({ directory, instances });
  app.open("reserved", "local", directory);
  await app.close();
  const rule = { from: "A", discover: [], send: [] };
  await assert.rejects(startApplication({ directory, instances, communication: {
    clients: [{ token, read: ["B"] }, { token, address: "other" }],
  } }), /invalid_communication/);
  await assert.rejects(startApplication({ directory, instances, communication: {
    rules: [rule, rule],
  } }), /invalid_communication/);
  await assert.rejects(startApplication({ directory, instances, communication: {
    clients: [{ token, address: "reserved" }],
  } }), /address_conflict/);
  const restored = await startApplication({ directory, instances });
  try { assert.equal(restored.list()[0].session_id, "reserved"); }
  finally { await restored.close(); }
});

test("同一运行目录可替换通信规则，移除配置后仍可读取原消息", local, async t => {
  const directory = temp(t);
  let app = await startApplication({ directory, instances });
  try {
    for (const id of ["A", "B"]) {
      app.open(id, "local", directory);
      await app.configure(id, { join_communication: true });
    }
    const original = app.discover("A");
    assert.deepEqual(Object.keys(original).sort(), ["next", "self", "sessions"]);
    const sent = await app.send("A", { to: "B", content: "original" });
    await app.close();
    app = await startApplication({ directory, instances, communication: { rules: [] } });
    assert.deepEqual(app.discover("A").sessions, []);
    await assert.rejects(app.send("A", { to: "B", content: "blocked" }), /target_unavailable/);
    await app.close();
    app = await startApplication({ directory, instances });
    assert.deepEqual(app.discover("A"), original);
    assert.equal((await app.read("B", sent.id)).content, "original");
    assert.equal((await app.send("A", { to: "B", content: "again" })).status, "stored");
  } finally { await app.close(); }
});

test("独立收件只订阅已加入的地址，区分补收和新消息，不启动外部程序", local, async t => {
  const app = await startApplication({ directory: temp(t), instances });
  t.after(() => app.close());
  for (const id of ["A","B"]) app.open(id,"local",process.cwd());
  await assert.rejects(app.ensureReceiving("B"), /not_joined/);
  for (const id of ["A","B"]) await app.configure(id, { join_communication:true });
  const before = await app.send("A", { to:"B", content:"earlier" });
  const arrivals: [string, boolean][] = [];
  const both = Promise.withResolvers<void>();
  app.watch(e => {
    if (e.type === "received" && e.session_id === "B") {
      arrivals.push([e.id,e.replay]);
      if (arrivals.length === 2) both.resolve();
    }
  });
  await Promise.all([app.ensureReceiving("B"),app.ensureReceiving("B")]);
  const after = await app.send("A",{ to:"B", content:"new" });
  await both.promise;
  assert.deepEqual(arrivals,[[before.id,true],[after.id,false]]);
  const b = app.status("B");
  assert.deepEqual([b.connected,b.receiving,b.last_run],[false,true,undefined]);
  await assert.rejects(app.run("B","direct","ignored"), /offline/);
  assert.ok((await app.start("B")).receiving);
  assert.ok(!(await app.stop("B")).receiving);
  await app.ensureReceiving("B");
  assert.equal((await app.configure("B",{join_communication:false})).receiving,false);
});
