import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MessageLog } from "../message-log.ts";
import type { Adapter, Context, Execute, RunEvent } from "./contract.ts";
import { AgentRuntime } from "./runtime.ts";

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-runtime-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, "runtime.sqlite3");
}

function instances(execute: Execute) {
  const driver: Adapter = {
    agent: "example", adapter: "test", capabilities: { cancel: true, permission: true }, execute,
  };
  return new Map([["one", driver], ["two", driver]]);
}

const request = { run_id: "r", session_id: "s", input: "private_input_135" };

test("运行库拒绝消息库，运行期间独占，绑定不可换人或串用外部会话", async t => {
  const path = workspace(t);
  const drivers = instances(async ctx => { ctx.bind("outside"); return { status: "completed" }; });
  assert.throws(() => new AgentRuntime(":memory:", drivers), /disk_database_required/);
  const log = new MessageLog(path + ".messages");
  log.close();
  assert.throws(() => new AgentRuntime(path + ".messages", drivers), /wrong_database/);
  const rt = new AgentRuntime(path, drivers);
  try {
    assert.throws(() => new AgentRuntime(path, drivers), /locked/);
    const first = rt.open("s", "one", tmpdir());
    assert.equal(first.external_ref, null);
    assert.throws(() => rt.open("s", "two", tmpdir()), /session_conflict/);
    assert.throws(() => rt.open("s", "one", import.meta.dirname), /session_conflict/);
    assert.equal((await rt.run(request)).status, "completed");
    assert.equal(rt.open("s", "one", tmpdir()).external_ref, "outside");
    rt.open("other", "one", tmpdir());
    assert.equal((await rt.run({ ...request, session_id: "other", run_id: "other" })).status, "unknown");
    assert.equal(rt.session("other").external_ref, null);
  } finally { rt.close(); }
});

test("重复调用返回原状态，冲突拒绝，重开后再调用也不重跑，正文不进入运行库", async t => {
  const path = workspace(t);
  let calls = 0;
  const drivers = instances(async ctx => {
    calls++;
    ctx.bind("external");
    ctx.emit({ type: "output", mode: "append", text: "private_output_987" });
    return { status: "completed" };
  });
  const first = new AgentRuntime(path, drivers);
  first.open("s", "one", tmpdir());
  const result = await first.run(request);
  assert.equal(result.type, "finished");
  assert.equal(result.text, "private_output_987");
  first.close();
  const data = readFileSync(path);
  assert.equal(data.includes(request.input), false);
  assert.equal(data.includes(result.text), false);
  const rt = new AgentRuntime(path, drivers);
  try {
    assert.equal(rt.session("s").external_ref, "external");
    const receipt = await rt.run(request);
    assert.equal(receipt.type, "duplicate");
    assert.equal(receipt.status, "completed");
    await assert.rejects(rt.run({ ...request, input: "changed" }), /run_conflict/);
    await assert.rejects(rt.run({ ...request, source_id: "other" }), /run_conflict/);
    await assert.rejects(rt.run({ ...request, attachments: [{ name: "x", uri: "urn:x" }] }), /unsupported/);
    assert.equal(calls, 1);
  } finally { rt.close(); }
});

test("同会话互斥，跨会话并行，取消后隔离迟到片段，观察异常不改变结果", async t => {
  const done = Promise.withResolvers<void>();
  const events: RunEvent[] = [];
  let late: Context | undefined;
  const rt = new AgentRuntime(workspace(t), instances(async ctx => {
    if (ctx.run.session_id === "other") return { status: "completed" };
    ctx.emit({ type: "output", mode: "append", text: "A" });
    late = ctx;
    await done.promise;
    ctx.emit({ type: "output", mode: "append", text: "B" });
    return { status: "cancelled" };
  }));
  rt.open("s", "one", tmpdir());
  rt.open("other", "one", tmpdir());
  const task = rt.run(request, { onEvent(e) { events.push(e); throw new Error("sink"); } });
  assert.equal((await rt.run(request)).status, "running");
  await assert.rejects(rt.run({ ...request, run_id: "next" }), /session_busy/);
  await assert.rejects(rt.run({ ...request, session_id: "other" }), /run_conflict/);
  assert.equal((await rt.run({ ...request, run_id: "r2", session_id: "other" })).status, "completed");
  assert.throws(() => rt.close(), /runtime_busy/);
  assert.equal(rt.cancel("r"), true);
  assert.equal(rt.cancel("r"), false);
  done.resolve();
  const result = await task;
  assert.equal(result.type, "finished");
  assert.equal(result.status, "cancelled");
  assert.equal(result.text, "A");
  late!.emit({ type: "output", mode: "append", text: "late" });
  assert.throws(() => late!.bind("late"), /run_closed/);
  assert.deepEqual(events.map(e => e.type), ["output", "finished"]);
  assert.equal(rt.cancel("r"), false);
  rt.close();
});

test("审批默认拒绝，异常与取消期间的异步同意均不能放行", async t => {
  const decisions: boolean[] = [];
  const rt = new AgentRuntime(workspace(t), instances(async ctx => {
    decisions.push(await ctx.approve({ tool: "example", input: {} }));
    return { status: ctx.cancel.aborted ? "cancelled" : "completed" };
  }));
  rt.open("s", "one", tmpdir());
  await rt.run(request);
  await rt.run({ ...request, run_id: "b" }, { approve: async () => { throw new Error("offline"); } });
  await rt.run({ ...request, run_id: "c" }, { approve: async () => true });
  const pending = rt.run({ ...request, run_id: "d" }, { approve: async () => true });
  rt.cancel("d");
  await pending;
  assert.deepEqual(decisions, [false, false, true, false]);
  rt.close();
});

test("未确认停止和无响应均为未知，释放本地资源，禁止沿用不确定会话", async t => {
  let disposed = 0;
  const rt = new AgentRuntime(workspace(t), instances(ctx => new Promise(resolve => {
    ctx.dispose.addEventListener("abort", () => { disposed++; resolve({ status: "completed" }); });
  })), { stopMs: 10, timeoutMs: 60 });
  for (const id of ["stop", "timeout"]) {
    rt.open(id, "one", tmpdir());
    const task = rt.run({ ...request, run_id: id, session_id: id });
    if (id === "stop") rt.cancel(id);
    assert.equal((await task).status, "unknown");
    assert.equal(rt.inspect(id)?.error_code, id === "stop" ? "cancel_unconfirmed" : "timeout");
    await assert.rejects(rt.run({ ...request, session_id: id }), /session_uncertain/);
  }
  assert.equal(disposed, 2);
  rt.close();
});

test("独立进程在外部调用中退出，重启只恢复已知事实", async t => {
  const path = workspace(t);
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { AgentRuntime } from "./runtime.ts";
    const driver = { agent:"example", adapter:"test", capabilities:{},
      async execute(ctx) { ctx.bind("original"); process.exit(23); } };
    const rt = new AgentRuntime(process.argv[1], new Map([["one", driver]]));
    rt.open("s", "one", process.cwd());
    await rt.run(${JSON.stringify(request)});
  `, path], { cwd: import.meta.dirname, timeout: 3000, env: {} });
  assert.ifError(crash.error);
  assert.equal(crash.status, 23);
  const rt = new AgentRuntime(path, instances(async () => ({ status: "completed" })));
  assert.equal(rt.session("s").external_ref, "original");
  assert.equal(rt.inspect("r")?.error_code, "interrupted");
  assert.equal(rt.inspect("r")?.released_at, null);
  await assert.rejects(rt.run({ ...request, run_id: "new" }), /session_uncertain/);
  assert.equal((await rt.run(request)).status, "unknown");
  assert.throws(() => rt.confirmStopped("s", "r", "proof-1"), /forbidden/);
  rt.close();
  const verified = new AgentRuntime(path, driversForRecovery(), {
    verifyStop: (id, run, ref) => id === "s" && run === "r" && ref === "proof-1",
  });
  try {
    assert.throws(() => verified.confirmStopped("s", "r", "other"), /forbidden/);
    assert.throws(() => verified.confirmStopped("other", "r", "proof-1"), /recovery_conflict/);
    const receipt = verified.confirmStopped("s", "r", "proof-1");
    assert.ok(receipt.released_at);
    assert.equal(receipt.status, "unknown");
    assert.equal(receipt.error_code, "interrupted");
    assert.equal((await verified.run(request)).type, "duplicate");
    assert.equal((await verified.run({ ...request, run_id: "next" })).status, "completed");
    assert.throws(() => verified.confirmStopped("s", "r", "proof-1"), /recovery_conflict/);
  } finally { await verified.close(); }
  const reopened = new AgentRuntime(path, driversForRecovery());
  try {
    assert.equal(reopened.inspect("r")?.release_ref, "proof-1");
    assert.equal(reopened.inspect("r")?.status, "unknown");
    assert.equal(reopened.latest("s")?.run_id, "next");
  } finally { await reopened.close(); }
  function driversForRecovery() {
    return instances(async ctx => { assert.equal(ctx.run.run_id, "next"); return { status: "completed" }; });
  }
});

test("超时收到本轮停止回执，旧任务结果不变，重开仍能沿用原会话", async t => {
  const path = workspace(t);
  let calls = 0;
  const drivers = instances(async ctx => {
    calls++;
    if (ctx.run.run_id !== request.run_id) return { status: "completed" };
    ctx.bind("original");
    await new Promise(resolve => ctx.cancel.addEventListener("abort", resolve, { once: true }));
    return { status: "cancelled" };
  });
  const first = new AgentRuntime(path, drivers, { timeoutMs: 30 });
  first.open("s", "one", tmpdir());
  assert.equal((await first.run(request)).status, "unknown");
  const before = first.inspect("r")!;
  assert.equal(before.error_code, "timeout");
  assert.ok(before.released_at);
  await first.close();
  const rt = new AgentRuntime(path, drivers);
  try {
    assert.equal(rt.session("s").external_ref, "original");
    assert.deepEqual({ ...await rt.run(request) }, { type: "duplicate", ...before });
    await assert.rejects(rt.run({ ...request, input: "changed" }), /run_conflict/);
    assert.equal(calls, 1);
    assert.equal((await rt.run({ ...request, run_id: "next" })).status, "completed");
    assert.equal(calls, 2);
    assert.deepEqual(rt.inspect("r"), before);
  } finally { await rt.close(); }
});

test("断线和停止证明分开，清理失败或仅关闭连接均不能解除占用", async t => {
  for (const proof of ["none", "error", "stopped"] as const) {
    const driver: Adapter = {
      adapter: "test", agent: "example", capabilities: {},
      connect: () => ({
        ended: new AbortController().signal, resume: true, actions: [], async start() { return "same"; },
        async execute() { return { status: "unknown", code: "disconnected" }; },
        async close() {
          if (proof === "error") throw new Error("cleanup_unconfirmed");
          if (proof === "stopped") return proof;
        },
      }),
    };
    const rt = new AgentRuntime(workspace(t), new Map([["one", driver]]));
    rt.open("s", "one", tmpdir());
    assert.equal((await rt.run(request)).status, "unknown");
    assert.equal(!!rt.inspect("r")?.released_at, proof === "stopped");
    if (proof === "stopped") await rt.start("s");
    else await assert.rejects(rt.start("s"), /session_uncertain/);
    if (proof === "error") await assert.rejects(rt.close(), /cleanup_unconfirmed/);
    else await rt.close();
  }
});

test("旧运行库原地升级，只释放有终态的记录，历史未知和进程中断仍受保护", async t => {
  const path = workspace(t);
  const drivers = instances(async () => ({ status: "completed" }));
  const first = new AgentRuntime(path, drivers);
  const states = ["completed", "cancelled", "failed", "unknown", "running"];
  for (const id of states) first.open(id, "one", tmpdir());
  await first.close();
  const old = new DatabaseSync(path);
  try {
    old.exec("DROP INDEX occupied_session; ALTER TABLE runs DROP COLUMN released_at");
    for (const id of states) old.prepare("INSERT INTO runs(run_id,session_id,input_hash,status) VALUES (?,?,'hash',?)").run(id, id, id);
  } finally { old.close(); }
  const rt = new AgentRuntime(path, drivers);
  try {
    for (const id of states) {
      const held = id === "unknown" || id === "running";
      assert.equal(rt.inspect(id)?.released_at === null, held);
      const task = rt.run({ ...request, run_id: "new-" + id, session_id: id });
      if (held) await assert.rejects(task, /session_uncertain/);
      else assert.equal((await task).status, "completed");
    }
  } finally { await rt.close(); }
});
