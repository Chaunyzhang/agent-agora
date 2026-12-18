import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionScheduler } from "./session-scheduler.ts";

test("旧操作延迟释放不会影响新预约，独立会话不互锁，通知发生在更新后", () => {
  const transitions: string[] = [];
  const scheduler = new SessionScheduler(id => transitions.push(id + (scheduler.has(id) ? "+" : "-")));
  const release = scheduler.reserve("A");
  assert.throws(() => scheduler.reserve("A"), /session_busy/);
  const other = scheduler.reserve("B");
  release();
  const next = scheduler.reserve("A");
  release();
  assert.equal(scheduler.has("A"),true);
  other();
  next();
  assert.deepEqual(transitions,["A+","B+","A-","A+","B-","A-"]);
});

test("预约通知异常不遗留占用", () => {
  const scheduler = new SessionScheduler(() => { throw new Error("unavailable"); });
  assert.throws(() => scheduler.reserve("A"), /unavailable/);
  assert.equal(scheduler.has("A"),false);
});
