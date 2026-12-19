import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MessageLog } from "../message-log.ts";
import type { Adapter, Context, Execute, RunEvent, SubmitInput } from "./contract.ts";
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

test("本轮输入逐次核验授权，不开启新执行，旧回调不能转交给后续执行", async t => {
  const seen: string[] = [], ready: unknown[] = [];
  let allowed = true, submit: SubmitInput | undefined, late: Context | undefined;
  let done = Promise.withResolvers<void>();
  const rt = new AgentRuntime(workspace(t), instances(async ctx => {
    late = ctx;
    ctx.offerInput?.(async text => {
      seen.push(ctx.run.run_id + ":" + text);
      if (text === "lost") throw new Error("missing receipt");
      return text === "busy" ? "unavailable" : "accepted";
    });
    await done.promise;
    return { status: "completed" };
  }), { validation: { requiredOnOpen: () => true, validate: () => allowed } });
  rt.open("s", "one", tmpdir());
  const hooks = { onInputReady(target: unknown, send: SubmitInput) {
    ready.push(target);
    submit = send;
    throw new Error("observer");
  } };
  let task = rt.run(request, hooks);
  try {
    assert.ok(submit);
    const first = submit;
    assert.equal(await first("one"), "accepted");
    allowed = false;
    assert.equal(await first("revoked"), "unavailable");
    assert.equal((await rt.run(request, hooks)).type, "duplicate");
    allowed = true;
    assert.equal(await first("\0"), "unavailable");
    assert.equal(await first("busy"), "unavailable");
    assert.equal(await first("lost"), "unknown");
    assert.equal(rt.latest("s")?.run_id, "r");
    done.resolve();
    assert.equal((await task).status, "completed");
    const old = late!;
    done = Promise.withResolvers<void>();
    task = rt.run({ ...request, run_id: "next" }, hooks);
    old.offerInput?.(async () => "accepted");
    assert.equal(await first("stale"), "unavailable");
    assert.equal(await submit("two"), "accepted");
    assert.deepEqual(ready, [{ session_id: "s", run_id: "r" }, { session_id: "s", run_id: "next" }]);
    assert.deepEqual(seen, ["r:one", "r:busy", "r:lost", "next:two"]);
  } finally { done.resolve(); await task; await rt.close(); }
});

test("已派发的输入失去回执返回未知，断线、取消、超时和结束后不得再派发", async t => {
  for (const stop of ["disconnect", "cancel", "timeout", "finish"]) {
    const ended = new AbortController(), entered = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<"accepted">();
    let submit: SubmitInput | undefined, sent = 0;
    const driver: Adapter = {
      adapter: "test", agent: "example", capabilities: { cancel: true },
      connect: () => ({
        ended: ended.signal, resume: true, actions: [], async start() { return null; }, async close() {},
        async execute(ctx) {
          ctx.offerInput?.(() => { sent++; return ack.promise; });
          entered.resolve();
          await done.promise;
          return { status: ctx.cancel.aborted ? "cancelled" : "completed" };
        },
      }),
    };
    const rt = new AgentRuntime(workspace(t), new Map([["one", driver]]), { stopMs: 10 });
    rt.open("s", "one", tmpdir());
    const task = rt.run(request, { timeoutMs: stop === "timeout" ? 50 : undefined,
      onInputReady(_, send) { submit = send; } });
    try {
      await entered.promise;
      assert.ok(submit);
      const pending = submit("in flight");
      if (stop === "disconnect") ended.abort();
      else if (stop === "cancel") assert.equal(rt.cancel("r"), true);
      else if (stop === "finish") { done.resolve(); await task; }
      else assert.equal((await task).status, "unknown");
      // A lost provider receipt must not leave the caller blocked after the turn closes.
      assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]), "unknown", stop);
      ack.resolve("accepted");
      assert.equal(await submit("late"), "unavailable", stop);
      assert.equal(sent, 1);
    } finally { ack.resolve("accepted"); done.resolve(); await task; await rt.close(); }
  }
});

test("旧适配器不提供本轮输入时仍可正常执行", async t => {
  const rt = new AgentRuntime(workspace(t), instances(async () => ({ status: "completed" })));
  rt.open("s", "one", tmpdir());
  let offered = false;
  try {
    assert.equal((await rt.run(request, { onInputReady() { offered = true; } })).status, "completed");
    assert.equal(offered, false);
  } finally { await rt.close(); }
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

test("运行库缺失必要字段时拒绝恢复，不改写执行状态", async t => {
  const path = workspace(t);
  const drivers = instances(async () => ({ status: "completed" }));
  const rt = new AgentRuntime(path, drivers);
  rt.open("s", "one", tmpdir());
  await rt.close();
  const db = new DatabaseSync(path);
  try {
    db.exec("ALTER TABLE runs DROP COLUMN release_ref");
    db.exec("INSERT INTO runs(run_id,session_id,input_hash,status) VALUES ('r','s','hash','running')");
  } finally { db.close(); }
  assert.throws(() => new AgentRuntime(path, drivers), /unsupported_schema/);
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT status FROM runs").get()?.status, "running");
    assert.throws(() => check.prepare("SELECT release_ref FROM runs"), /no such column/);
  } finally { check.close(); }
});
