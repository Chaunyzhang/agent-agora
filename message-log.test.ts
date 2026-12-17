import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MessageIdConflict, MessageLog } from "./message-log.ts";

function diskLog(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "message-log-"));
  const path = join(dir, "messages.sqlite3");
  const logs: MessageLog[] = [];
  t.after(() => {
    for (const log of logs) log.close();
    rmSync(dir, { recursive: true });
    assert.ok(!existsSync(dir));
  });
  function open() {
    const log = new MessageLog(path);
    logs.push(log);
    assert.equal(readFileSync(path).subarray(0, 16).toString(), "SQLite format 3\0");
    return log;
  }
  return { path, open };
}

const batch = 100;

// Each writer waits for its peers before opening the file and before each batch.
async function barrier() {
  const go = once(process, "message");
  process.send!("ready");
  await go;
}

if (process.argv[2] === "writer") {
  const from = String(process.pid);
  await barrier();
  const log = new MessageLog(process.argv[3]);
  try {
    await barrier();
    log.send({ id: "shared", from: "A", to: "X", content: "same payload", meta: Uint8Array.of(0, 255) });
    for (let n = 0; n < batch; n++) {
      if (n % 25 === 0) await barrier();
      log.send({ id: from + "/" + n, from, to: "X", content: String(n) });
    }
  } finally {
    log.close();
  }
  process.exit(0);
}

test("1 按原始地址读写，分页不串台", t => {
  const log = diskLog(t).open();
  const to = "  B / 雪? ' @#  ";
  const meta = " {opaque, not JSON}\0 ";
  const first = log.send({ id: "m1", from: "A", to, content: "你好", meta });
  log.send({ id: "m2", from: "A", to: to.trim(), content: "elsewhere" });
  const last = log.send({ id: "m3", from: "A", to, content: "再见" });
  assert.equal(first.from, "A");
  assert.equal(first.to, to);
  assert.equal(first.content, "你好");
  assert.equal(first.meta, meta);
  assert.deepEqual(log.read(to, 0, 1), [first]);
  assert.deepEqual(log.read(to, first.seq), [last]);
  assert.deepEqual(log.read(to), [first, last]);
  assert.deepEqual(log.read("no messages"), []);
});

test("2 逆序回复仍能对应原消息", t => {
  const log = diskLog(t).open();
  log.send({ id: "q1", from: "A", to: "B", content: "first?" });
  log.send({ id: "q2", from: "A", to: "B", content: "second?" });
  log.send({ id: "r2", from: "B", to: "A", content: "two", reply_to: "q2" });
  log.send({ id: "r1", from: "B", to: "A", content: "one", reply_to: "q1" });
  assert.deepEqual(log.read("A").map(m => [m.from, m.reply_to, m.content]),
    [["B", "q2", "two"], ["B", "q1", "one"]]);
});

test("3 三个独立进程同时建库、并发写入", async t => {
  const { path, open } = diskLog(t);
  assert.ok(!existsSync(path));
  const writers = Array.from({ length: 3 }, () => fork(import.meta.filename, ["writer", path], {
    execArgv: [], env: {}, timeout: 10_000,
  }));
  let ready = 0;
  for (const writer of writers) {
    writer.on("message", () => {
      if (++ready === writers.length) {
        ready = 0;
        for (const peer of writers) peer.send("go");
      }
    });
  }
  const exits = await Promise.all(writers.map(writer => once(writer, "exit")));
  assert.deepEqual(exits, [[0, null], [0, null], [0, null]]);
  const pids = writers.map(writer => writer.pid);
  assert.equal(new Set(pids).size, 3);
  assert.ok(!pids.includes(process.pid));
  const total = 1 + 3 * batch;
  const rows = open().read("X", 0, total + 1);
  assert.deepEqual(rows.map(m => m.seq), Array.from({ length: total }, (_, i) => i + 1));
  assert.equal(rows[0].id, "shared");
  assert.deepEqual(rows[0].meta, Uint8Array.of(0, 255));
  for (const pid of pids) {
    const actual = rows.filter(m => m.from === String(pid)).map(m => [m.id, m.content]);
    assert.deepEqual(actual, Array.from({ length: batch }, (_, n) => [pid + "/" + n, String(n)]));
  }
  t.diagnostic(`PIDs [${pids.join(", ")}], 3 x ${batch} unique + 1 shared, seq 1..${total}`);
});

test("4 同 ID 原样重投返回原记录，任一字段不同则拒绝", t => {
  const log = diskLog(t).open();
  const fields = { id: "same", from: "A", to: "B", content: "hello", reply_to: null, meta: " x " };
  const original = log.send(fields);
  assert.deepEqual(log.send(fields), original);
  for (const change of [{ from: "a" }, { to: "B " }, { content: "hello " },
                        { reply_to: "" }, { meta: "x" }, { meta: Buffer.from(" x ") }]) {
    assert.throws(() => log.send({ ...fields, ...change }), MessageIdConflict);
  }
  assert.deepEqual(log.read("B"), [original]);
  assert.deepEqual(log.read("B "), []);
  const missing = { id: "null", from: "A", to: "B", content: "hello" };
  log.send(missing);
  assert.throws(() => log.send({ ...missing, meta: "" }), MessageIdConflict);
  assert.deepEqual(log.send(fields), original);
});

test("5 关闭连接、独立只读核对磁盘、重开续写", t => {
  const { path, open } = diskLog(t);
  const log = open();
  const input = { id: "saved", from: "A", to: "B", content: "你好", meta: Uint8Array.of(0, 255) };
  const original = log.send(input);
  log.close();
  assert.throws(() => log.read("B"), { code: "ERR_INVALID_STATE" });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const stored = { ...db.prepare("SELECT * FROM messages").get() };
    assert.deepEqual(Object.keys(stored), ["seq", "id", "from", "to", "content", "reply_to", "created_at", "meta"]);
    assert.deepEqual(stored, original);
    assert.match(original.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  } finally {
    db.close();
  }
  const reopened = open();
  assert.deepEqual(reopened.read("B"), [original]);
  assert.deepEqual(reopened.send({ ...input, meta: input.meta.slice() }), original);
  const next = reopened.send({ id: "next", from: "A", to: "B", content: "next" });
  assert.equal(next.seq, original.seq + 1);
  t.diagnostic(`closed, checked on disk, reopened, continued at seq ${next.seq}`);
});

test("6 不允许损坏的文本被替换后写入或匹配另一个地址", t => {
  const log = diskLog(t).open();
  const valid = { id: "m", from: "A", to: "\ufffd", content: "🌙\0雪", reply_to: "", meta: "" };
  for (const broken of ["\ud800", "\udcff"]) {
    for (const field of Object.keys(valid)) {
      assert.throws(() => log.send({ ...valid, [field]: broken }), TypeError);
    }
  }
  const original = log.send(valid);
  assert.equal(original.seq, 1);
  assert.deepEqual(log.send(valid), original);
  assert.throws(() => log.read("\ud800"), TypeError);
  assert.throws(() => log.latest({ from: "\udcff" }), TypeError);
  assert.throws(() => log.read({ id: "\ud800" }), TypeError);
  assert.deepEqual(log.read(valid.to), [original]);
});

test("7 打开其他用途的数据库时拒绝建表，普通连接和独占连接均不改动原库", t => {
  const { path } = diskLog(t);
  const foreign = new DatabaseSync(path);
  foreign.exec("CREATE TABLE other (id TEXT); INSERT INTO other VALUES ('intact')");
  foreign.close();
  const before = readFileSync(path);
  for (const exclusive of [false, true]) {
    assert.throws(() => new MessageLog(path, { exclusive }), /wrong_database/);
    assert.deepEqual(readFileSync(path), before);
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("SELECT id FROM other").get()?.id, "intact");
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='messages'").get(), undefined);
  } finally { db.close(); }
});

test("8 同名但结构不相符的表不能冒充消息库", t => {
  const { path, open } = diskLog(t);
  open().close();
  const source = new DatabaseSync(path, { readOnly: true });
  const schema = String(source.prepare("SELECT sql FROM sqlite_schema WHERE name='messages'").get()?.sql);
  source.close();
  const invalid = [
    'CREATE TABLE messages(seq INTEGER PRIMARY KEY, "from" TEXT, "to" TEXT, content TEXT)',
    schema.replace(" UNIQUE", ""),
    schema.replace(" UNIQUE", " COLLATE NOCASE UNIQUE"),
    schema.replace(/ DEFAULT .*?,\n/, ",\n"),
  ];
  for (const [i, sql] of invalid.entries()) {
    const file = path + "." + i;
    const db = new DatabaseSync(file);
    db.exec(sql);
    db.close();
    const before = readFileSync(file);
    assert.throws(() => new MessageLog(file, { exclusive: true }), /wrong_database/, sql);
    assert.deepEqual(readFileSync(file), before);
  }
});

test("9 消息内核锁止，源码与验收基线一致", () => {
  const source = readFileSync(new URL("./message-log.ts", import.meta.url));
  const digest = createHash("sha256").update(source).digest("hex");
  assert.equal(digest, "c10047f37b5c9aa783e43b8c86d992814ca82d3bd876b15008cfedc7be7905ad",
    "消息内核已锁止。请先核查变更并取得用户明确解锁授权，禁止直接刷新摘要。");
});
