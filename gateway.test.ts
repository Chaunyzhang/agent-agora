import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { on, once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { allowList, startGateway, type Authenticate } from "./gateway.ts";
import type { Observation, Observer } from "./observation.ts";
import { runtimeLog } from "./runtime-log.ts";

const entries = {
  alpha: { from: "A", read: ["A", "X"], write: ["B", "X"] },
  beta: { from: "B", read: ["B", "X"], write: ["A", "X"] },
  gamma: { from: "C", read: ["X"], write: ["B", "X"] },
};
const authenticate = allowList(new Map(Object.entries(entries)));
const options = { timeout: 15_000 };

function disk() {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-gateway-"));
  return {
    database: join(dir, "messages.sqlite3"),
    clean: () => rmSync(dir, { recursive: true }),
  };
}

async function serve(t: TestContext, auth: Authenticate = authenticate, observe?: Observer) {
  const { database, clean } = disk();
  const gateway = await startGateway({ database, authenticate: auth, observe });
  t.after(async () => { await gateway.close(); clean(); });
  return { ...gateway, database };
}

function dial(url: string, token?: string) {
  return new WebSocket(url, { headers: token ? { Authorization: "Bearer " + token } : {} });
}

async function peer(t: TestContext, url: string, token: string) {
  const ws = dial(url, token);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const frames = on(ws, "message", { close: ["close"] });
  const send = (packet: unknown) => ws.send(JSON.stringify(packet));
  async function next(type?: string) {
    const frame = await frames.next();
    assert.ok(!frame.done, "unexpected disconnect");
    const packet = JSON.parse(frame.value[0].toString());
    if (type) assert.equal(packet.type, type);
    return packet;
  }
  async function subscribe(to: string, afterSeq: number | null = 0, live = false) {
    send({ type: "subscribe", to, afterSeq, live });
    assert.deepEqual(await next(), { type: "subscribed", to });
  }
  return { ws, send, next, subscribe };
}

function ask(id: string, to = "B") {
  return { type: "send", id, to, content: "你好 " + id };
}

function count(database: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM messages").get()!.n;
  } finally {
    db.close();
  }
}

test("启动入口拒绝缺失或无效的允许列表，不回显配置、不创建消息库", options, t => {
  const { database, clean } = disk();
  t.after(clean);
  for (const access of [undefined, '{"private_marker":{"from":"A","read":"*","write":[]}}']) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "gateway.ts")], {
      env: { HUBDEK_DB: database, HUBDEK_ACCESS: access }, encoding: "utf8", timeout: 3000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /HUBDEK_ACCESS/);
    assert.doesNotMatch(result.stderr, /private_marker/);
    assert.equal(existsSync(database), false);
  }
});

test("握手前鉴权，缺凭证、无权限、回调异常均拒绝，撤权后停止广播", options, async t => {
  const list = new Map(Object.entries(entries));
  const check = allowList(list);
  const { url, database, close } = await serve(t, async request => {
    if (request.headers.authorization === "Bearer throws") throw new Error("auth unavailable");
    return check(request);
  });
  for (const token of [undefined, "denied"]) {
    await assert.rejects(once(dial(url, token), "open"), /401/);
  }
  await assert.rejects(once(dial(url, "throws"), "open"), /503/);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  for (const packet of [
    { ...ask("fake"), from: "C" }, ask("wrong", "A"),
    { type: "subscribe", to: "B" }, { type: "publish", to: "A", data: "denied" },
  ]) {
    a.send(packet);
    assert.equal((await a.next("error")).code, "forbidden");
  }
  await b.subscribe("B", 0, true);
  list.delete("beta");
  a.send({ type: "publish", to: "B", data: "private" });
  assert.equal((await b.next("error")).code, "forbidden");
  b.send(ask("revoked", "A"));
  assert.equal((await b.next("error")).code, "forbidden");
  await close();
  assert.equal(count(database), 0);
});

test("外部回调可分别授权正式记录和实时内容", options, async t => {
  const { url } = await serve(t, request => {
    switch (request.headers.authorization) {
      case "Bearer history": return { from: "H", allow: op => op === "read" };
      case "Bearer preview": return { from: "P", allow: op => op === "live" };
      default: return authenticate(request);
    }
  });
  const a = await peer(t, url, "alpha");
  const history = await peer(t, url, "history");
  const preview = await peer(t, url, "preview");
  history.send({ type: "subscribe", to: "B", live: true });
  assert.equal((await history.next("error")).code, "forbidden");
  preview.send({ type: "subscribe", to: "B", afterSeq: 1234 });
  assert.equal((await preview.next("error")).code, "forbidden");
  await history.subscribe("B");
  await preview.subscribe("B", null, true);
  a.send({ type: "publish", to: "B", data: "draft" });
  a.send(ask("final"));
  a.send({ type: "publish", to: "B", data: "next" });
  assert.equal((await history.next("message")).message.id, "final");
  assert.equal((await preview.next("live")).data, "draft");
  assert.equal((await preview.next("live")).data, "next");
});

test("正式消息可双向回复，重投返回原记录且不重复广播，冲突明确拒绝", options, async t => {
  const { url, database, close } = await serve(t);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  await a.subscribe("A");
  await b.subscribe("B");
  const question = { ...ask("q1"), meta: { base64: "AP8=" }, requestId: "req1" };
  a.send(question);
  const original = await a.next("stored");
  assert.equal(original.requestId, "req1");
  assert.deepEqual(original.message.meta, question.meta);
  assert.equal(original.message.from, "A");
  assert.deepEqual((await b.next("message")).message, original.message);
  a.send(question);
  assert.deepEqual(await a.next("stored"), original);
  for (const change of [{ content: "changed" }, { meta: "AP8=" }, { to: "X" }, { reply_to: "q0" }]) {
    a.send({ ...question, ...change });
    assert.deepEqual(await a.next(), { type: "error", code: "id_conflict", requestId: "req1" });
  }
  a.send(ask("q2"));
  assert.equal((await a.next("stored")).message.seq, 2);
  assert.equal((await b.next("message")).message.id, "q2");
  b.send({ ...ask("answer", "A"), reply_to: "q1", meta: "原样\0保留" });
  const response = (await a.next("message")).message;
  assert.equal(response.reply_to, "q1");
  assert.equal(response.meta, "原样\0保留");
  assert.deepEqual((await b.next("stored")).message, response);
  await close();
  assert.equal(count(database), 3);
});

test("3000 次实时发布只给订阅者转发，正式记录只有一条", options, async t => {
  const { url, database, close } = await serve(t);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  const other = await peer(t, url, "beta");
  await b.subscribe("B", 0, true);
  await other.subscribe("B");
  for (let i = 0; i < 3000; i++) a.send({ type: "publish", to: "B", data: { i } });
  a.send(ask("final"));
  const stored = (await a.next("stored")).message;
  for (let i = 0; i < 3000; i++) {
    assert.deepEqual(await b.next(), { type: "live", from: "A", to: "B", data: { i } });
  }
  assert.deepEqual((await b.next("message")).message, stored);
  assert.deepEqual((await other.next("message")).message, stored);
  await close();
  assert.equal(count(database), 1);
  t.diagnostic("3000 live frames, 1 stored message, 2 subscribers");
});

test("同址两连接各带游标，跨页补收期间并发写入，顺序与落盘一致", options, async t => {
  const { url, database, close } = await serve(t);
  const a = await peer(t, url, "alpha");
  const c = await peer(t, url, "gamma");
  const first = await peer(t, url, "beta");
  const second = await peer(t, url, "beta");
  const history = 112;
  for (let i = 1; i <= history; i++) a.send(ask("past" + i, "X"));
  for (let i = 1; i <= history; i++) assert.equal((await a.next("stored")).message.seq, i);
  // Both frames travel on one socket. The second is processed during replay.
  first.send({ type: "subscribe", to: "X", afterSeq: 2 });
  first.send(ask("during", "X"));
  await first.next("subscribed");
  await second.subscribe("X", 100);
  for (let i = 0; i < 32; i++) {
    a.send(ask("A" + i, "X"));
    c.send(ask("C" + i, "X"));
  }
  const actual = [];
  let overlap = false;
  const total = history + 1 + 64;
  for (let i = 0; i < total - 2 + 1; i++) {
    const packet = await first.next();
    if (packet.type === "stored") {
      assert.equal(packet.message.id, "during");
      overlap = actual.length < history - 2;
    } else {
      assert.equal(packet.type, "message");
      actual.push(packet.message);
    }
  }
  assert.ok(overlap);
  for (const message of actual.slice(100 - 2)) {
    assert.deepEqual((await second.next("message")).message, message);
  }
  await close();
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM messages WHERE seq > 2 ORDER BY seq").all();
    assert.equal(rows.length, total - 2);
    assert.deepEqual(actual, rows.map(row => ({ ...row })));
    t.diagnostic("cursors 2 and 100, both received seq 101.." + total + " in SQLite order");
  } finally {
    db.close();
  }
});

test("只订实时内容、退订和重新订阅互不污染，地址保持原样", options, async t => {
  const address = "  X/雪? @#\0  ";
  const { url } = await serve(t, () => ({ from: "A", allow: () => true }));
  const sender = await peer(t, url, "sender");
  const listener = await peer(t, url, "reader");
  sender.send(ask("past", address));
  await sender.next("stored");
  await listener.subscribe(address, null, true);
  sender.send(ask("ignored", address));
  sender.send({ type: "publish", to: address.trim(), data: "wrong" });
  sender.send({ type: "publish", to: address, data: "ok" });
  assert.deepEqual(await listener.next(), { type: "live", from: "A", to: address, data: "ok" });
  listener.send({ type: "unsubscribe", to: address });
  await listener.next("unsubscribed");
  sender.send({ type: "publish", to: address, data: "dropped" });
  sender.send(ask("new", address));
  await sender.next("stored");
  await sender.next("stored");
  await listener.subscribe(address, 2);
  assert.equal((await listener.next("message")).message.id, "new");
});

test("非法请求不会写库，拒绝损坏的二进制元数据和游标", options, async t => {
  const { url, database, close } = await serve(t);
  const a = await peer(t, url, "alpha");
  a.ws.send("{");
  assert.equal((await a.next("error")).code, "invalid_request");
  a.send({ ...ask("broken"), content: "\ud800", requestId: "bad-text" });
  assert.deepEqual(await a.next(), { type: "error", code: "invalid_request", requestId: "bad-text" });
  a.send({ type: "publish", to: "B", data: { nested: ["\udcff"] }, requestId: "bad-nested" });
  assert.deepEqual(await a.next(), { type: "error", code: "invalid_request", requestId: "bad-nested" });
  a.send({ ...ask("broken"), requestId: "\ud800" });
  assert.deepEqual(await a.next(), { type: "error", code: "invalid_request" });
  a.ws.send('{"type":"publish","to":"X","data":' + "[".repeat(15000) + "0" + "]".repeat(15000) + "}");
  assert.equal((await a.next("error")).code, "invalid_request");
  for (const invalid of [
    null, [], { type: "unknown", to: "X" }, { type: "publish", to: "B" },
    ask("\ud800"), ask("bad", "B\udcff"), { ...ask("bad"), content: "\ud800" },
    { ...ask("bad"), meta: { base64: "!" } }, { ...ask("bad"), reply_to: 4 },
    ...[-1, 0.1, null, "1", Number.MAX_SAFE_INTEGER + 1].map(afterSeq => ({ type: "subscribe", to: "X", afterSeq })),
  ]) {
    a.send(invalid);
    assert.equal((await a.next("error")).code, "invalid_request");
  }
  await a.subscribe("A");
  await close();
  assert.equal(count(database), 0);
});

test("续读游标按地址校验，可带消息 ID 识别同序号的另一条消息", options, async t => {
  const { url } = await serve(t);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  for (const message of [ask("one"), ask("elsewhere", "X"), ask("three")]) {
    a.send(message);
    await a.next("stored");
  }
  const sub = { type: "subscribe", to: "B", afterSeq: 1 };
  for (const cursor of [{ afterId: "old" }, { afterSeq: 2 }, { afterSeq: 500 }]) {
    b.send({ ...sub, ...cursor });
    assert.equal((await b.next("error")).code, "invalid_cursor");
  }
  b.send({ ...sub, afterId: "one" });
  await b.next("subscribed");
  assert.equal((await b.next("message")).message.id, "three");
});

test("拒绝第二个写入网关，端口冲突后释放占用的磁盘库", options, async t => {
  const { database, url } = await serve(t);
  await assert.rejects(startGateway({ database, authenticate }), { errcode: 5 });
  const other = disk();
  try {
    const port = Number(new URL(url).port);
    await assert.rejects(startGateway({ database: other.database, authenticate, port }), { code: "EADDRINUSE" });
    const retry = await startGateway({ database: other.database, authenticate });
    await retry.close();
  } finally {
    other.clean();
  }
});

test("握手鉴权迟迟不返回时关闭连接，其他连接照常发信", options, async t => {
  const { url } = await serve(t, request => request.headers.authorization === "Bearer wait"
    ? new Promise(() => {}) : authenticate(request));
  const pending = dial(url, "wait");
  const rejected = assert.rejects(once(pending, "open"), /504/);
  const a = await peer(t, url, "alpha");
  a.send(ask("during-auth"));
  assert.equal((await a.next("stored")).message.id, "during-auth");
  await rejected;
});

test("独立网关进程阻止绕写，强制退出后重启，游标补收且重试不重播", options, async t => {
  const { database, clean } = disk();
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    clean();
  });
  async function boot() {
    const child = spawn(process.execPath, [join(import.meta.dirname, "gateway.ts")], {
      env: { HUBDEK_DB: database, HUBDEK_ACCESS: JSON.stringify(entries) },
    });
    children.add(child);
    const [info] = await once(child.stdout, "data");
    return { child, url: JSON.parse(info.toString()).url as string };
  }
  const first = await boot();
  const a = await peer(t, first.url, "alpha");
  const b = await peer(t, first.url, "beta");
  await b.subscribe("B");
  a.send(ask("one"));
  const cursor = (await b.next("message")).message.seq;
  await a.next("stored");
  b.ws.close();
  await once(b.ws, "close");
  a.send({ type: "publish", to: "B", data: "missed" });
  const two = { ...ask("two"), meta: { base64: "AP8=" } };
  a.send(two);
  const saved = await a.next("stored");
  a.send(ask("two"));
  assert.equal((await a.next("error")).code, "id_conflict");
  const bypass = new DatabaseSync(database, { timeout: 0 });
  try {
    assert.throws(() => bypass.exec("INSERT INTO messages(id, [from], [to], content) VALUES ('rogue','X','B','x')"),
      { errcode: 5 });
  } finally {
    bypass.close();
  }
  first.child.kill("SIGKILL");
  assert.deepEqual(await once(first.child, "exit"), [null, "SIGKILL"]);
  const second = await boot();
  const reader = await peer(t, second.url, "beta");
  const writer = await peer(t, second.url, "alpha");
  await reader.subscribe("B", cursor, true);
  assert.deepEqual((await reader.next("message")).message, saved.message);
  writer.send(two);
  assert.deepEqual(await writer.next("stored"), saved);
  writer.send(ask("three"));
  assert.equal((await reader.next("message")).message.seq, 3);
  second.child.kill("SIGTERM");
  assert.deepEqual(await once(second.child, "exit"), [0, null]);
  assert.equal(count(database), 3);
  t.diagnostic(`PIDs ${first.child.pid} -> ${second.child.pid}, bypass SQLITE_BUSY, replay seq 2, continued at 3`);
});

test("接收方阻塞时限制积压，其他连接继续收信，慢连接可以补收", options, async t => {
  const { url } = await serve(t);
  const a = await peer(t, url, "alpha");
  const slow = await peer(t, url, "beta");
  const normal = await peer(t, url, "beta");
  await slow.subscribe("B", 0, true);
  await normal.subscribe("B");
  slow.ws.pause();
  const closed = once(slow.ws, "close");
  const data = "x".repeat(256 * 1024);
  for (let i = 0; i < 96; i++) a.send({ type: "publish", to: "B", data });
  a.send(ask("durable"));
  assert.equal((await a.next("stored")).message.seq, 1);
  assert.equal((await normal.next("message")).message.id, "durable");
  slow.ws.resume();
  assert.equal((await closed)[0], 1013);
  const resumed = await peer(t, url, "beta");
  await resumed.subscribe("B");
  assert.equal((await resumed.next("message")).message.id, "durable");
});

test("历史读取按收件与发件分别授权，按 ID 查询也不能绕过权限", options, async t => {
  const grants = new Map(Object.entries({
    ...entries, gamma: { ...entries.gamma, write: ["A"] },
    owner: { ...entries.beta, readSent: ["B"] },
  }));
  const { url } = await serve(t, allowList(grants));
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  const c = await peer(t, url, "gamma");
  const owner = await peer(t, url, "owner");
  a.send(ask("q"));
  await a.next("stored");
  b.send({ ...ask("r", "A"), reply_to: "q", meta: { base64: "AP8=" } });
  const reply = (await b.next("stored")).message;
  c.send(ask("private", "A"));
  await c.next("stored");
  for (const filter of [{ from: "B" }, { to: "A" }, { from: "B", to: "A" }]) {
    b.send({ type: "read", ...filter });
    assert.equal((await b.next("error")).code, "forbidden");
  }
  for (const filter of [{ from: "B" }, { from: "B", to: "A" }, { id: "r" }]) {
    owner.send({ type: "read", ...filter });
    assert.deepEqual((await owner.next("history")).messages, [reply]);
  }
  owner.send({ type: "read", to: "A" });
  assert.equal((await owner.next("error")).code, "forbidden");
  owner.send({ type: "read", id: "private" });
  const hidden = await owner.next("history");
  owner.send({ type: "read", id: "absent" });
  assert.deepEqual(await owner.next(), hidden);
  assert.deepEqual(hidden.messages, []);
  owner.send({ type: "read", from: "A", to: "B", id: "q", requestId: "one" });
  const result = await owner.next("history");
  assert.equal(result.requestId, "one");
  assert.equal(result.messages[0].id, "q");
  grants.delete("owner");
  owner.send({ type: "read", from: "B" });
  assert.equal((await owner.next("error")).code, "forbidden");
});

test("历史读取不订阅，分页固定上界，跨地址序号有空隙也可读完", options, async t => {
  const { url } = await serve(t);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  for (let n = 1; n <= 21; n++) a.send(ask("m" + n, n % 2 ? "B" : "X"));
  for (let n = 1; n <= 21; n++) await a.next("stored");
  b.send({ type: "read", to: "B", afterSeq: 1, limit: 9 });
  const page = await b.next("history");
  assert.deepEqual(page.messages.map((m: { seq: number }) => m.seq), [3,5,7,9,11,13,15,17,19]);
  assert.deepEqual([page.hasMore, page.throughSeq, page.nextAfterSeq], [true, 21, 19]);
  a.send(ask("new"));
  await a.next("stored");
  b.send({ type: "read", to: "B", afterSeq: page.nextAfterSeq, throughSeq: page.throughSeq });
  const last = await b.next("history");
  assert.equal(last.hasMore, false);
  assert.equal(last.messages.length, 1);
  assert.equal(last.messages[0].id, "m21");
  b.send({ type: "read", to: "B", afterSeq: last.nextAfterSeq });
  assert.equal((await b.next("history")).messages[0].id, "new");
  for (const filter of [{}, { to: 2 }, { from: null }, { id: [] }, { to: "B", limit: 0 },
    { to: "B", limit: 101 }, { to: "B", throughSeq: 2, afterSeq: 3 }, { to: "B", afterSeq: -1 }]) {
    b.send({ type: "read", ...filter });
    assert.equal((await b.next("error")).code, "invalid_request");
  }
});

test("大消息按字节分页，续读不丢失尾部", options, async t => {
  const { url } = await serve(t);
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  for (let i = 1; i <= 6; i++) {
    a.send({ ...ask("big" + i), content: "x".repeat(900 * 1024) });
    await a.next("stored");
  }
  b.send({ type: "read", to: "B" });
  const first = await b.next("history");
  assert.deepEqual([first.messages.length, first.hasMore, first.throughSeq], [4, true, 6]);
  b.send({ type: "read", to: "B", afterSeq: first.nextAfterSeq, throughSeq: first.throughSeq });
  const last = await b.next("history");
  assert.deepEqual([last.messages[0].seq, last.nextAfterSeq, last.hasMore], [5, 6, false]);
});

test("订阅补收标记覆盖空地址、边界并发写入和已追平的游标", options, async t => {
  const { url } = await serve(t);
  const a = await peer(t, url, "alpha");
  a.send({ type: "subscribe", to: "A", sync: true });
  await a.next("subscribed");
  assert.deepEqual(await a.next(), { type: "synced", to: "A", throughSeq: 0 });
  a.send({ type: "subscribe", to: "A", live: true, afterSeq: null, sync: true });
  assert.equal((await a.next("error")).code, "invalid_request");
  for (let n = 1; n <= 80; n++) a.send(ask("m" + n, "X"));
  a.send(ask("other"));
  for (let n = 1; n <= 81; n++) await a.next("stored");
  a.send({ type: "subscribe", to: "X", sync: true, requestId: "sub" });
  a.send(ask("during", "X"));
  await a.next("subscribed");
  let through = 0, marked = false, concurrent = false;
  for (let n = 0; n < 83; n++) {
    const event = await a.next();
    if (event.type === "stored") {
      concurrent = through < 80;
    } else if (event.type === "synced") {
      assert.equal(marked, false);
      assert.equal(through, 80);
      assert.deepEqual(event, { type: "synced", to: "X", throughSeq: 80, requestId: "sub" });
      marked = true;
    } else {
      assert.equal(event.type, "message");
      assert.equal(event.message.seq, marked ? 82 : through + 1);
      through = event.message.seq;
    }
  }
  assert.ok(marked && concurrent && through === 82);
  a.send({ type: "subscribe", to: "X", afterSeq: 82, sync: true });
  await a.next("subscribed");
  assert.equal((await a.next("synced")).throughSeq, 82);
  t.diagnostic("80 historical messages, 1 synced marker at 80, live seq 82");
});

test("观察回调抛错、异步拒绝或不返回，都不阻断持久化与广播", options, async t => {
  const events: Observation[] = [];
  const { url, database, close } = await serve(t, authenticate, event => {
    events.push(event);
    if (event.operation === "send") return Promise.reject(new Error("observer unavailable"));
    if (event.operation === "subscribe") return new Promise<void>(() => {});
    throw new Error("observer unavailable");
  });
  const a = await peer(t, url, "alpha");
  const b = await peer(t, url, "beta");
  await b.subscribe("B");
  a.send(ask("ok"));
  assert.deepEqual((await a.next("stored")).message, (await b.next("message")).message);
  b.send({ type: "read", id: "ok" });
  assert.equal((await b.next("history")).messages[0].id, "ok");
  await close();
  assert.ok(events.some(e => e.operation === "send" && e.queued === 1));
  assert.ok(events.some(e => e.operation === "read" && e.count === 1));
  assert.equal(count(database), 1);
});

test("流式统计按连接隔离，4096 次及断开时汇总，错误单列", options, async t => {
  const events: Observation[] = [];
  const closed = Promise.withResolvers<number>();
  const { url } = await serve(t, authenticate, event => {
    if (event.operation === "publish") events.push(event);
    if (event.operation === "close") closed.resolve(event.connection);
  });
  const a = await peer(t, url, "alpha");
  const c = await peer(t, url, "gamma");
  await c.subscribe("X", null, true);
  a.send({ type: "publish", to: "X", data: "start" });
  await c.next("live");
  c.send({ type: "publish", to: "B", data: "other" });
  c.send(ask("boundary"));
  await c.next("stored");
  for (let i = 0; i < 4096; i++) a.send({ type: "publish", to: "B", data: i });
  a.send({ type: "publish", to: "B" });
  assert.equal((await a.next("error")).code, "invalid_request");
  assert.deepEqual(events.map(e => e.count ?? e.error), [1, 4096, "invalid_request"]);
  a.ws.close();
  const id = await closed.promise;
  assert.deepEqual(events.filter(e => e.connection === id).map(e => e.count ?? e.error),
                   [4096, "invalid_request", 1]);
});

test("日志插件接收其他来源的只读记录，只写入约定的运行字段", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-logs-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const plugin = runtimeLog(dir);
  const facts = { at: new Date().toISOString(), operation: "worker.done", sessionId: "s", runId: "r",
    status: "completed", count: 2, durationMs: 5 };
  const record = Object.freeze({ ...facts, input: "private", content: "message", token: "secret", meta: "hidden" });
  plugin.observe(record);
  await plugin.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), "utf8")), facts);
});

test("运行日志按大小分文件，保持原文件和消息库独立", options, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-logs-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const plugin = runtimeLog(dir, 200);
  const { url, close } = await serve(t, authenticate, plugin.observe);
  const a = await peer(t, url, "alpha");
  for (let i = 0; i < 6; i++) {
    a.send(ask("id" + i));
    await a.next("stored");
  }
  await close();
  await plugin.close();
  const names = readdirSync(dir);
  assert.ok(names.length > 1);
  assert.ok(names.every(name => /^hubdek-.*\.jsonl$/.test(name)));
  const rows = names.flatMap(name => readFileSync(join(dir, name), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Observation));
  assert.equal(rows.filter(row => row.operation === "send" && row.queued === 0).length, 6);
});

test("进程按需挂载日志，3000 个片段汇总，移除或写日志失败后历史仍可读取", options, async t => {
  const { database, clean } = disk();
  t.after(clean);
  const dir = join(database, "..", "logs");
  async function boot(logDir?: string) {
    const child = spawn(process.execPath, [join(import.meta.dirname, "gateway.ts")], {
      env: { HUBDEK_DB: database, HUBDEK_ACCESS: JSON.stringify(entries), HUBDEK_LOG_DIR: logDir },
    });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    let stderr = "";
    child.stderr.on("data", data => { stderr += data; });
    const [info] = await once(child.stdout, "data");
    return {
      url: JSON.parse(info.toString()).url as string,
      async stop() {
        child.kill("SIGTERM");
        assert.deepEqual(await once(child, "close"), [0, null]);
        return stderr;
      },
    };
  }
  const first = await boot(dir);
  await assert.rejects(once(dial(first.url, "secret_bearer"), "open"), /401/);
  const a = await peer(t, first.url, "alpha");
  const b = await peer(t, first.url, "beta");
  await b.subscribe("B");
  for (let i = 0; i < 3000; i++) a.send({ type: "publish", to: "B", data: "private_fragment" });
  a.send({ ...ask("ref1"), content: "private_body", meta: "private_meta", requestId: "request1" });
  await a.next("stored");
  await b.next("message");
  a.send(ask("ref1"));
  await a.next("error");
  await first.stop();
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  const raw = readFileSync(path, "utf8");
  assert.doesNotMatch(raw, /private_|secret_bearer|alpha|beta|你好/);
  const events: Observation[] = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.filter(e => e.operation === "publish").map(e => e.count), [3000]);
  assert.ok(events.some(e => e.operation === "handshake" && e.error === "401 Unauthorized"));
  assert.ok(events.some(e => e.operation === "send" && e.messageId === "ref1" &&
    e.requestId === "request1" && e.queued === 1 && e.seq === 1 && typeof e.durationMs === "number"));
  assert.ok(events.some(e => e.error === "id_conflict" && e.messageId === "ref1"));
  assert.equal(count(database), 1);
  for (const logDir of [undefined, database]) {
    const next = await boot(logDir);
    const reader = await peer(t, next.url, "beta");
    reader.send({ type: "read", to: "B" });
    assert.equal((await reader.next("history")).messages[0].content, "private_body");
    const diagnostics = await next.stop();
    assert.equal(diagnostics.includes("runtime_log_unavailable"), logDir === database);
  }
  assert.equal(readFileSync(path, "utf8"), raw);
  assert.deepEqual(readdirSync(dir), files);
  t.diagnostic("3000 previews -> 1 aggregate, 1 durable row, history readable with plugin off or failed");
});
