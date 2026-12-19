import test from "node:test";
import assert from "node:assert/strict";
import { localAccess } from "./local-access.js";

const profiles = ["claude", "codex"].map(agent => ({ agent, instance_id: agent, enabled: false, available: true }));
const page = { valid: () => true };
function fixture(status, confirm = async () => true) {
  const calls = [];
  const launcher = {
    async inspect() { return structuredClone(status); },
    async apply(input) { calls.push(input); return { ...status, state: "running" }; },
    async start() { calls.push("start"); return { ...status, state: "running" }; },
  };
  return { local: localAccess(launcher, confirm), calls };
}
test("拒绝外部管理、未知程序、参数对象、重复或过期选择，全程不启动", async () => {
  const state = { state: "empty", profiles, version: "a" };
  const { local, calls } = fixture(state, () => assert.fail("不应出现确认"));
  for (const list of [[], Array(1), ["claude","claude"], ["x"], ["/bin/node"], { enabled:["codex"], args:[] }, ["codex", {}]]) {
    assert.ok((await local.apply("a", list, page)).error);
  }
  assert.ok((await local.apply("old", ["claude"], page)).error);
  for (const kind of ["external", "running", "unavailable"]) {
    state.state = kind;
    assert.ok((await local.apply("a", ["codex"], page)).error);
    assert.ok((await local.start("a", page)).error);
  }
  assert.deepEqual(calls, []);
});
test("原生确认可撤销，确认期间变更和连点均不启动", async () => {
  const state = { state: "empty", profiles, version: "a" };
  const gate = Promise.withResolvers();
  const { local, calls } = fixture(state, () => gate.promise);
  const request = local.apply("a", ["claude"], page);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok((await local.apply("a", ["codex"], page)).error);
  state.version = "b";
  gate.resolve(true);
  assert.equal((await request).error, "version_conflict");
  assert.deepEqual(calls, []);
  const deny = fixture(state, async () => false);
  assert.equal((await deny.local.apply("b", ["claude"], page)).error, "cancelled");
  assert.deepEqual(deny.calls, []);
});
test("选择只传版本与程序名，已有绑定不可静默撤销，重开也须单独确认", async () => {
  const state = { state:"configured", version:"v", profiles:[{ ...profiles[0], enabled:true },profiles[1]] };
  const prompts = [];
  const { local, calls } = fixture(state, async opts => { prompts.push(opts); return true; });
  await local.apply("v", ["codex"], page);
  await local.start("v", page);
  await local.apply("v", ["claude","codex"], page);
  assert.deepEqual(calls, [{ version:"v", enabled:["claude"] },{ version:"v",enabled:["claude","codex"] }]);
  assert.equal(prompts.length, 2);
  for (const p of prompts) {
    for (const word of ["Claude","Codex","发现","发送","回复","自动接力","常驻"]) assert.ok(p.detail.includes(word));
    assert.equal(p.defaultId, p.cancelId);
  }
});

test("重开时最后一次检查后即使另一窗口变更配置，仍只能提交用户确认的那组程序", async () => {
  const status = { state: "configured", version: "before", profiles: [{ ...profiles[0], enabled:true }, profiles[1]] };
  const calls = [];
  const local = localAccess({
    async inspect() { return structuredClone(status); },
    async start() { calls.push("reselected"); return { state: "running" }; },
    async apply(input) { calls.push(input); return { ...status, error: "version_conflict" }; },
  }, async () => true);
  assert.equal((await local.start("before", page)).error, "version_conflict");
  assert.deepEqual(calls, [{ version: "before", enabled:["claude"] }]);
});
