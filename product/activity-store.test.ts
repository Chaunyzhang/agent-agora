import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openActivity } from "./activity.ts";
import { observeTools } from "./tool-activity.ts";
import { ProductStore, type Turn } from "./store.ts";
import { migrateProduct } from "../tools/migrate-product.ts";

const turn: Turn = {
  request_id: "private-request-id", peer: "first", message_id: "root-message", run_id: "root-run",
  fingerprint: "private-input-digest", seq: 1, created_at: "2026-01-01T00:00:00.000Z", publisher: "agent",
  status: "running", notice: null, error: null, pending: "private-prompt", large_body: "private-output", reply_id: null,
};

function home(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "hdk-activity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  function open(owner = "user") {
    const db = openActivity(directory, owner);
    t.after(db.close);
    return db;
  }
  return { open, directory, file: join(directory, "activity.sqlite3") };
}

test("工具记录只扩展属主一致的活动库，旧请求不补造证据，坏记录不影响尝试", t => {
  const { open, file, directory:homePath } = home(t);
  const old = open();
  const scope = old.start(turn)!;
  scope.begin(null, "first", "second", "send");
  scope.finish();
  const prior = old.read(turn);
  old.close();
  const fixture = new DatabaseSync(file);
  fixture.exec("DROP TABLE tool_runs");
  fixture.close();
  assert.equal(open("other").read(turn).state, "unavailable");
  const check = new DatabaseSync(file, { readOnly:true });
  assert.equal(check.prepare("SELECT 1 FROM sqlite_schema WHERE name='tool_runs'").get(), undefined);
  check.close();
  const missing = open();
  assert.equal(missing.read(turn).state, "unavailable");
  missing.close();
  new ProductStore(join(homePath, "product.sqlite3"),"user").close();
  assert.deepEqual(migrateProduct(homePath,false),["tool_runs"]);
  migrateProduct(homePath,true);
  assert.deepEqual(migrateProduct(homePath,false),[]);
  const db = open();
  assert.deepEqual(db.read(turn), prior);
  assert.equal(db.start(turn), undefined);
  const next = { ...turn, run_id:"second-run", request_id:"new" };
  const writer = db.start(next)!;
  writer.begin(null, "first", "second", "reply");
  const record = observeTools({session_id:next.peer,run_id:next.run_id},writer.tools!);
  record.finish(true);
  writer.finish();
  const original = db.read(next);
  assert.equal(original.tools?.[0].output, true);
  db.close();
  const reopened = open();
  assert.deepEqual(reopened.read(next), original);
  reopened.close();
  const damaged = new DatabaseSync(file);
  damaged.exec("UPDATE tool_runs SET value='{}'");
  damaged.close();
  const after = open();
  assert.deepEqual(after.read(next), {...original,tools:null});
  assert.deepEqual(after.read(turn), prior);
});

test("工具写入失败不重试或关闭原活动记录", t => {
  const db = home(t).open();
  const writer = db.start(turn)!;
  const apply = StatementSync.prototype.run;
  let faults = 0;
  const injection = t.mock.method(StatementSync.prototype, "run", function (this: StatementSync, ...args: string[]) {
    if (this.sourceSQL.includes("INSERT INTO tool_runs")) {
      faults++;
      throw new Error("tool_recording_failed");
    }
    return Reflect.apply(apply,this,args);
  });
  try {
    const record = observeTools({session_id:turn.peer,run_id:turn.run_id},writer.tools!);
    record.invocation({session_id:turn.peer,invocation_id:"id",action:"reply",stage:"start",status:"started"});
    const id = writer.begin(null,"first","second","reply")!;
    writer.update(id,{delivery:"stored",message_id:"stored-once"});
    record.finish(true);
    writer.finish();
  } finally { injection.mock.restore(); }
  assert.equal(faults, 1);
  const activity = db.read(turn);
  assert.equal(activity.state,"closed");
  assert.equal(activity.tools,null);
  assert.deepEqual(activity.attempts.map(a=>a.message_id),["stored-once"]);
});

test("首次建库写入失败后正式位置仍为空缺，解除故障即可重开", t => {
  const { open, file } = home(t);
  const fault = t.mock.method(StatementSync.prototype, "run", () => { throw new Error("initialization_failed"); });
  try {
    assert.equal(open().read(turn).state, "unavailable");
    assert.equal(fault.mock.callCount(), 1);
  } finally { fault.mock.restore(); }
  assert.ok(!existsSync(file));
  assert.equal(open().read(turn).state, "untracked");
});

test("首次建库时抢先出现的其他文件或写入者不会被覆盖", t => {
  for (const competing of [false, true]) {
    const { open, file } = home(t);
    const exec = DatabaseSync.prototype.exec;
    let winner: ReturnType<typeof openActivity> | undefined;
    let entered = false;
    const fault = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (entered || !sql.includes("COMMIT")) return;
      entered = true;
      if (competing) (winner = open()).start(turn)!.finish();
      else writeFileSync(file, "existing-file", { mode: 0o600, flag: "wx" });
    });
    try { assert.equal(open().read(turn).state, "unavailable"); }
    finally { fault.mock.restore(); }
    assert.ok(entered);
    if (competing) {
      assert.equal(winner?.read(turn).state, "closed");
      assert.equal(open().read(turn).state, "unavailable");
      winner!.close();
      assert.equal(open().read(turn).state, "closed");
    }
    else assert.ok(readFileSync(file).equals(Buffer.from("existing-file")));
  }
});

test("临时库建表或发布时进程异常退出，下次打开不会把空库当成正式库", t => {
  for (const point of ["create", "publish"]) {
    const { open, directory, file } = home(t);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { DatabaseSync } from "node:sqlite";
      import { openActivity } from ${JSON.stringify(new URL("./activity.ts", import.meta.url))};
      const [, directory, file, at] = process.argv;
      const exec = DatabaseSync.prototype.exec, link = fs.linkSync;
      DatabaseSync.prototype.exec = function(sql) {
        exec.call(this, sql);
        if (at === "create" && sql.includes("CREATE TABLE")) process.kill(process.pid, "SIGKILL");
      };
      fs.linkSync = (src, target) => {
        link(src, target);
        if (at === "publish" && target === file) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();
      openActivity(directory, "user");
    `, directory, file, point], { encoding: "utf8" });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal(existsSync(file), point === "publish");
    const db = open();
    assert.equal(db.read(turn).state, "untracked");
    assert.equal(lstatSync(file).nlink, 1);
    db.start(turn)!.finish();
    db.close();
    assert.equal(open().read(turn).state, "closed");
  }
});

test("两端地址长度为 4096 时可记录，超过时跳过该项并保留其余尝试", t => {
  const { open } = home(t);
  const db = open(), scope = db.start(turn)!;
  const edge = "x".repeat(4096), over = edge + "x";
  assert.ok(scope.begin(null, edge, "second", "send"));
  assert.equal(scope.begin(null, over, "second", "send"), undefined);
  assert.equal(scope.begin(null, "first", over, "send"), undefined);
  assert.ok(scope.begin(null, "first", edge, "send"));
  scope.finish();
  db.close();
  const { state, attempts } = open().read(turn);
  assert.equal(state, "partial");
  assert.deepEqual(attempts.map(a => [a.from, a.to]), [[edge, "second"], ["first", edge]]);
});

test("根请求绑定不可变字段，不能用同号异文、副本或其他用户替换", t => {
  const { open, file } = home(t);
  const db = open();
  assert.equal(db.read(turn).state, "untracked");
  const scope = db.start(turn)!;
  const first = scope.begin(null, "first", "second", "send")!;
  const second = scope.begin(first, "second", "first", "reply")!;
  assert.notEqual(first, second);
  assert.equal(db.read(turn).state, "recording");
  scope.finish(true);
  scope.update(first, { delivery: "stored", message_id: "late", received: true, relay: "scheduled", run_id: "wrong" });
  assert.equal(scope.begin(null, "first", "other", "send"), undefined);
  db.close();
  const bytes = readFileSync(file);
  for (const value of [turn.request_id, turn.fingerprint, turn.pending!, turn.large_body!]) assert.ok(!bytes.includes(value));
  assert.equal(lstatSync(file).mode & 0o077, 0);
  const foreign = open("other");
  assert.deepEqual(foreign.read(turn), { state: "unavailable", attempts: [] });
  assert.equal(foreign.start(turn), undefined);
  foreign.close();
  const restored = open();
  for (const field of ["fingerprint", "message_id", "peer", "request_id", "seq", "created_at", "publisher"] as const) {
    assert.deepEqual(restored.read({ ...turn, [field]: "changed" }), { state: "unavailable", attempts: [] }, field);
  }
  assert.equal(restored.start(turn), undefined);
  const { attempts, state } = restored.read({ ...turn, status: "replied", reply_id: "answer" });
  assert.equal(state, "closed");
  assert.deepEqual(attempts.map(a => [a.id, a.parent_id, a.delivery, a.message_id, a.received, a.relay, a.run_id]),
    [[first, null, "stored", "late", null, "unconfirmed", null], [second, first, "pending", null, null, "unconfirmed", null]]);
});

test("收尾前中断只保留已有证据，明确无法核实根执行时不出示尝试", t => {
  const { open } = home(t);
  const db = open();
  const foreign = { ...turn, run_id: "other" };
  const interrupted = db.start(turn)!, unverified = db.start(foreign)!;
  const id = interrupted.begin(null, "first", "second", "send")!;
  unverified.begin(null, "first", "third", "send");
  unverified.update(id, { delivery: "stored", message_id: "wrong" });
  unverified.finish(false);
  db.close();
  interrupted.finish();
  const restored = open();
  assert.equal(restored.read(turn).state, "partial");
  assert.equal(Object.hasOwn(restored.read(turn), "unverified"), false);
  assert.equal(restored.read(turn).attempts[0].message_id, null);
  assert.deepEqual(restored.read(foreign), { state: "partial", attempts: [], unverified: true });
});

test("大量尝试截断后仍能补齐已有记录，重开明确标记不全", t => {
  const { open } = home(t);
  const db = open(), scope = db.start(turn)!;
  const ids = Array.from({ length: 4096 }, () => scope.begin(null, "first", "second", "send"));
  assert.equal(new Set(ids.filter(Boolean)).size, 128);
  assert.equal(ids[128], undefined);
  scope.update(ids[0]!, { delivery: "rejected", relay: "blocked", reason: "peer_busy" });
  scope.finish();
  db.close();
  const { state, attempts } = open().read(turn);
  assert.equal(state, "partial");
  assert.equal(attempts.length, 128);
  assert.equal(attempts[0].reason, "peer_busy");
});

test("活动写失败不抛给回调，不用收尾覆盖未确认状态", t => {
  const { open } = home(t);
  const db = open(), scope = db.start(turn)!;
  const id = scope.begin(null, "first", "second", "send")!;
  const fault = t.mock.method(StatementSync.prototype, "run", () => { throw new Error("write_failed"); });
  try {
    scope.update(id, { delivery: "stored", message_id: "missing" });
    scope.finish();
    assert.equal(fault.mock.callCount(), 1);
  } finally { fault.mock.restore(); }
  assert.deepEqual(db.read(turn), { state: "unavailable", attempts: [] });
  const { state, attempts } = open().read(turn);
  assert.equal(state, "partial");
  assert.equal(attempts[0].delivery, "pending");
});

test("私有目录、主文件与 SQLite 附件均不能经符号链接写出目录", t => {
  const { directory, file, open } = home(t);
  chmodSync(directory, 0o755);
  assert.equal(open().read(turn).state, "unavailable");
  assert.ok(!existsSync(file));
  chmodSync(directory, 0o700);
  const target = home(t).file;
  writeFileSync(target, "untouched", { mode: 0o600 });
  symlinkSync(target, file);
  assert.equal(open().read(turn).state, "unavailable");
  const separate = home(t);
  separate.open().close();
  symlinkSync(target, separate.file + "-wal");
  assert.equal(separate.open().read(turn).state, "unavailable");
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("外部硬链接及不属于当前用户的发布临时名保持原样", t => {
  for (const suffix of [".other", ".init-01234567-89ab-4def-b123-0123456789ab.tmp"]) {
    const { open, file } = home(t);
    open().close();
    linkSync(file, file + suffix);
    const db = suffix === ".other" ? open() : open("other");
    assert.equal(db.read(turn).state, "unavailable");
    assert.equal(lstatSync(file).nlink, 2);
    assert.equal(lstatSync(file + suffix).ino, lstatSync(file).ino);
  }
});

test("遇到损坏、外部数据库、记录错配或另一个写入者时保留原库", t => {
  for (const input of ["", "not an sqlite database"]) {
    const { file, open } = home(t);
    writeFileSync(file, input, { mode: 0o600 });
    assert.equal(open().read(turn).state, "unavailable");
    assert.equal(readFileSync(file, "utf8"), input);
  }
  const { file, open } = home(t);
  const db = open();
  db.start(turn)!.begin(null, "first", "second", "send");
  assert.equal(open().read(turn).state, "unavailable");
  db.close();
  const inspect = new DatabaseSync(file);
  inspect.exec("UPDATE attempts SET value='{}'");
  inspect.close();
  const restored = open();
  assert.deepEqual(restored.read(turn), { state: "unavailable", attempts: [] });
  restored.close();
  const other = new DatabaseSync(file);
  other.exec("CREATE TABLE unrelated(value TEXT)");
  other.close();
  assert.equal(open().start({ ...turn, run_id: "other" }), undefined);
});
