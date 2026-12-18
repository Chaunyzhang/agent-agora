import assert from "node:assert/strict";
import { test } from "node:test";
import type { Application } from "../application/host.ts";
import type { ActivityScope } from "./activity.ts";
import { collaboration } from "./collaboration.ts";
import { SessionScheduler } from "./session-scheduler.ts";
import { key } from "./store.ts";

// Simulate the two independent callbacks at the collaboration boundary. No model or gateway.
function fixture(limit = 3, autonomous = true, override?: Partial<ActivityScope>) {
  type Patch = Parameters<ActivityScope["update"]>[1];
  const attempts: (Patch & { parent: string | null; from: string; to: string; action: string })[] = [];
  const finished: boolean[] = [], runs: string[] = [], warnings: string[] = [];
  let notify: Parameters<Application["watch"]>[0];
  let cancel: () => void;
  const scheduler = new SessionScheduler(() => {});
  const peers = collaboration(limit, autonomous, (): ActivityScope => ({
    begin(parent, from, to, action) { return String(attempts.push({ parent, from, to, action })); },
    update(id, patch) { Object.assign(attempts[Number(id) - 1], patch); },
    finish(confirmed) { finished.push(confirmed === true); },
    ...override,
  }));
  function run(execute: (id: string) => void | "duplicate" | "unknown",
    start?: "created" | "existing" | "read_error" | "wrong_id" | "missing_event") {
    let submitted = false;
    const app = {
      inspect(session_id: string, run_id: string) {
        if (start === "read_error") throw new Error("unavailable");
        if (!submitted && start !== "existing") throw new Error("run_missing");
        return { session_id, run_id: start === "wrong_id" ? "other" : run_id, status: "running" };
      },
      watch(fn: typeof notify) { notify = fn; return () => {}; },
      cancel: () => ({ requested: true }),
      status: () => ({ joined: true, receiving: true, connected: true, state: "idle" }),
      read: async (to: string, id: string) => ({ id, seq: 2, from: "A", to, reply_to: null }),
      async run(session_id: string, run_id: string) {
        runs.push(session_id);
        if (session_id === "B" && start) {
          submitted = true;
          if (start !== "missing_event") notify({ type:"changed", session_id, reason:"execution_started" });
        }
        const result = execute(session_id);
        return { session_id, run_id, type: result === "duplicate" ? "duplicate" : "finished",
          status: result === "unknown" ? "unknown" : "completed" };
      },
    } as unknown as Application;
    const root = "r" + runs.length;
    cancel = () => { peers.cancel(app, root, "A"); };
    return peers.run(app, {
      scheduler, visible: () => true, canWrite: (_, to) => to !== "denied",
      owner: "me", userAddress: () => "me", warn: code => warnings.push(code),
    }, { session_id: "A", run_id: root },
    { id: root, seq: 1, from: "me", to: "A", content: "x", reply_to: null, created_at: "" }, {});
  }
  function send(target: string, session_id = "A", action = "send") {
    const request = Object.freeze({ session_id, action, target });
    assert.equal(peers.authorize(request), true);
    return (id?: string) => peers.onDelivery(request, id ? { status: "stored", id } : { status: "unconfirmed" });
  }
  function arrival(id: string, replay = false, seq = 2) {
    notify({ type: "received", session_id: "B", id, seq, replay });
  }
  return { attempts, finished, runs, warnings, scheduler, authorize: peers.authorize, run, send, arrival, cancel: () => cancel() };
}

test("执行中仅绑定本次从不存在变为运行中的同号执行，拒绝旧记录、其他编号和不完整通知", async () => {
  for (const start of ["existing", "read_error", "wrong_id", "missing_event", "created"] as const) {
    const f = fixture();
    const task = f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); return; }
      f.send("me", id)("out");
      throw new Error("simulated_error");
    }, start);
    await assert.rejects(task,/simulated_error/);
    const [attempt, child] = f.attempts;
    assert.equal(child.parent,"1");
    assert.equal(attempt.run_id, start === "created" ? key("peer","B","m") : undefined);
  }
});

test("同向并发按动作对象记回执，实时核对仅安排一次，子动作随触发尝试", async () => {
  const f = fixture();
  await f.run(id => {
    if (id === "B") { f.send("me", id, "reply")("m3"); return; }
    const first = f.send("B"), second = f.send("B");
    f.arrival("m2");
    second("m2");
    first("m2");
  });
  assert.deepEqual(f.runs, ["A", "B"]);
  assert.deepEqual(f.attempts.map(a => [a.parent, a.action, a.message_id, a.delivery, a.received, a.relay, a.run_id]), [
    [null, "send", "m2", "stored", undefined, "duplicate", undefined],
    [null, "send", "m2", "stored", true, "scheduled", key("peer", "B", "m2")],
    ["2", "reply", "m3", "stored", undefined, "not_requested", undefined],
  ]);
  assert.deepEqual(f.finished, [true]);
});

test("接力受阻保留核对时机，拒发、已存未收、核实后受阻与关闭接力分开", async () => {
  const denied = fixture(2, false);
  denied.scheduler.reserve("B");
  await assert.rejects(denied.run(() => {
    for (const target of ["denied", "B"]) {
      assert.equal(denied.authorize({ session_id: "A", action: "send", target }), false);
    }
  }), /peer_busy/);
  assert.deepEqual(denied.attempts.map(a => [a.delivery, a.reason]), [
    ["rejected", "action_denied"], ["rejected", "peer_busy"],
  ]);
  const f = fixture();
  await f.run(() => {
    f.send("B")("m1");
    f.arrival("m1");
    f.scheduler.reserve("B");
    f.send("B")("m2");
  });
  assert.deepEqual(f.runs, ["A"]);
  assert.deepEqual(f.warnings, ["peer_busy", "peer_busy"]);
  assert.deepEqual(f.attempts.map(a => [a.delivery, a.relay, a.reason, a.received]), [
    ["stored", "blocked", "peer_busy", true], ["stored", "blocked", "peer_busy", undefined],
  ]);
  const off = fixture(0);
  await off.run(() => off.send("B")("m"));
  assert.deepEqual([off.attempts[0].relay, off.attempts[0].reason], ["not_requested", undefined]);
});

test("重复、冲突和未确认停止不认领旧执行，新 finished 的 unknown 仍有明确归属", async () => {
  for (const mode of ["duplicate", "run_conflict", "session_uncertain", "unknown", "private-error"] as const) {
    const f = fixture();
    const task = f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); return; }
      if (mode === "duplicate" || mode === "unknown") return mode;
      throw new Error(mode);
    });
    if (mode === "duplicate" || mode === "unknown") await task;
    else await assert.rejects(task, new RegExp(mode));
    const [attempt] = f.attempts;
    assert.equal(attempt.run_id, mode === "unknown" ? key("peer", "B", "m") : undefined);
    assert.equal(attempt.relay, mode === "duplicate" ? "duplicate" : "scheduled");
    assert.equal(attempt.reason, mode === "run_conflict" || mode === "session_uncertain" ? mode : undefined);
  }
});

test("补收、序号不符、回复关系不符和核对中取消都不当作实时收件", async () => {
  const f = fixture();
  await f.run(() => {
    f.send("B")("replay"); f.arrival("replay", true);
    f.send("B")("wrong-seq"); f.arrival("wrong-seq", false, 3);
    f.send("B", "A", "reply")("wrong-reference"); f.arrival("wrong-reference");
    return "unknown";
  });
  await assert.rejects(f.run(() => {
    f.send("B")("cancelled"); f.arrival("cancelled"); f.cancel();
  }), /cancelled/);
  assert.deepEqual(f.runs, ["A", "A"]);
  assert.equal(f.attempts.length, 4);
  assert.ok(f.attempts.every(a => a.delivery === "stored" && !a.received && !a.relay && !a.run_id));
});

test("收尾后的回执只补原尝试，补收与新请求均不触发旧执行", async () => {
  const f = fixture();
  let late!: ReturnType<typeof f.send>;
  await f.run(() => { late = f.send("B"); f.arrival("m", true); return "unknown"; });
  await f.run(() => { late("m"); f.arrival("m"); f.send("B")(); });
  await f.run(() => "duplicate");
  assert.deepEqual(f.runs, ["A", "A", "A"]);
  assert.deepEqual(f.warnings, ["delivery_unconfirmed"]);
  assert.deepEqual(f.finished, [true, true, false]);
  assert.deepEqual(f.attempts.map(a => [a.delivery, a.message_id, a.received]), [
    ["stored", "m", undefined], ["unconfirmed", undefined, undefined],
  ]);
});

test("父记录达到上限不把子尝试改挂根，记录回调异常不干涉调度", async () => {
  let calls = 0;
  const fail = () => { throw new Error("observer_error"); };
  for (const override of [{ begin() { calls++; return undefined; } }, { update: fail, finish: fail }]) {
    const f = fixture(2, true, override);
    await f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); }
      else f.send("me", id, "reply")("reply");
    });
    assert.deepEqual(f.runs, ["A", "B"]);
    assert.equal(f.scheduler.has("B"), false);
  }
  assert.equal(calls, 1);
});
