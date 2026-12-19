import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createRelayPolicy, type RelayManagement } from "./relay-policy.ts";
import { ProductStore } from "./store.ts";

const pair = { session_id: "a", target_session_id: "b" };
const binding = "a".repeat(64);
type Setter = Parameters<RelayManagement["manage"]>[0];

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "relay-"));
  const path = join(directory, "product.sqlite3");
  let store = new ProductStore(path, "me", "startup");
  store.commitStartup();
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const events: (string | undefined)[] = [];
  const host = { visible: (id: string) => id !== "hidden", closing: () => false, limited: false,
    changed(id?: string) { events.push(id); } };
  function reopen() {
    store.close();
    store = new ProductStore(path, "me");
  }
  function managed(digest = binding) {
    let set!: Setter;
    const policy = createRelayPolicy(store, { relayManagement: { binding: digest, manage(fn) { set = fn; } } }, host);
    return { ...policy, set };
  }
  function inspect(sql: string) {
    store.close();
    const db = new DatabaseSync(path);
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  return { host, events, managed, inspect, reopen, get store() { return store; } };
}

test("未管理时只认显式方向和上限；范围、方向、额度分别变动，读取不会创建策略表", t => {
  const p = setup(t);
  const list = [{ from: "a", to: "b" }, { from: "a:b", to: "c" }];
  const configured = createRelayPolicy(p.store, { peerExecution: list }, p.host);
  list[0].from = "c";
  assert.equal(configured.direction("a", "b").allowed, true);
  for (const [a, b] of [["b", "a"], ["a", "c"], ["a", "b:c"], ["c", "b"]]) {
    assert.equal(configured.direction(a, b).allowed, false);
  }
  assert.equal(configured.budget().peer_turns, 0);
  assert.equal(createRelayPolicy(p.store, { peerTurns: 32 }, p.host).direction("a", "b").allowed, false);
  const all = createRelayPolicy(p.store, { peerExecution: "all" }, { ...p.host, limited: true });
  assert.equal(all.direction("b", "a").allowed, true);
  for (const [a, b] of [["a", "a"], ["hidden", "a"], ["a", "hidden"]]) assert.equal(all.direction(a, b).allowed, false);
  const local = p.managed();
  assert.equal(local.direction("a", "b").allowed, false);
  assert.equal(local.budget().peer_turns, 0);
  assert.deepEqual(p.events, []);
  assert.deepEqual(p.inspect("SELECT * FROM sqlite_schema WHERE name='relay_policy'"), []);
});

test("配置错误、受限宿主或混用两种管理来源均拒绝，不能交出写入能力", t => {
  const p = setup(t);
  for (const peerExecution of [null, true, "ALL", ["all"], {}, [{ from: "a", to: "a" }], [{ from: "", to: "a" }],
    [{ from: "a", to: "\0" }], [{ from: "\uD800", to: "a" }], [{ from: "a", to: "b", allow: false }]]) {
    assert.throws(() => createRelayPolicy(p.store, { peerExecution }, p.host), /invalid_peer_execution/);
  }
  for (const peerTurns of [-1, 0.1, 33, NaN, null, "1"]) {
    assert.throws(() => createRelayPolicy(p.store, { peerTurns: peerTurns as number }, p.host), /invalid_peer_turns/);
  }
  const relayManagement = { binding, manage() { assert.fail("unexpected authority"); } };
  for (const options of [{ relayManagement, peerTurns: 0 }, { relayManagement, peerExecution: [] },
    { relayManagement: { ...relayManagement, binding: binding.toUpperCase() } },
    { relayManagement: null as unknown as RelayManagement }]) {
    assert.throws(() => createRelayPolicy(p.store, options, p.host), /invalid_configuration/);
  }
  assert.throws(() => createRelayPolicy(p.store, { relayManagement }, { ...p.host, limited: true }), /invalid_configuration/);
});

test("每个方向和上限独立校验与持久化；旧窗口、跨方向、丢失确认重提、ABA 均不能改值", t => {
  const p = setup(t);
  const { set, direction, budget } = p.managed();
  const before = direction("a", "b"), reverse = direction("b", "a"), zero = budget();
  const grant = { ...pair, expected: before, allowed: true };
  const raise = { expected: zero, peer_turns: 32 };
  for (const change of [{ ...grant, action: "allow" }, { ...grant, target_session_id: "a" },
    { ...grant, allowed: 1 }, { ...raise, peer_turns: 33 }, { ...raise, expected: { ...zero, allowed: true } }]) {
    assert.throws(() => set(change), /invalid_request/);
  }
  assert.throws(() => set({ ...grant, target_session_id: "hidden" }), /not_found/);
  assert.throws(() => set({ ...grant, session_id: "b", target_session_id: "a" }), /version_conflict/);
  assert.throws(() => set({ ...grant, expected: { ...before, allowed: true } }), /version_conflict/);
  assert.throws(() => set({ ...raise, expected: { ...zero, peer_turns: 1 } }), /version_conflict/);
  assert.deepEqual(p.events, []);
  const granted = set(grant);
  const enabled = direction("a", "b");
  assert.deepEqual(granted, { ...pair, ...enabled });
  assert.equal(enabled.allowed, true);
  assert.deepEqual(set({ ...grant, expected: enabled }), granted);
  assert.deepEqual(direction("b", "a"), reverse);
  assert.deepEqual(budget(), zero);
  p.store.setRestriction("a", "b", true);
  const restricted = p.store.restriction("a", "b");
  assert.deepEqual(set(raise), budget());
  assert.equal(budget().peer_turns, 32);
  assert.deepEqual(direction("a", "b"), enabled);
  assert.throws(() => set(grant), /version_conflict/);
  set({ ...pair, expected: enabled, allowed: false });
  set({ expected: budget(), peer_turns: 0 });
  assert.throws(() => set(grant), /version_conflict/);
  assert.throws(() => set(raise), /version_conflict/);
  assert.deepEqual(p.events, ["a", undefined, "a", undefined]);
  assert.deepEqual(p.store.restriction("a", "b"), restricted);
  p.host.closing = () => true;
  assert.throws(() => set({ ...grant, expected: direction("a", "b") }), /closing/);
});

test("重启更换版本；外部策略不继承或覆盖受管授权，切换绑定后换回也不能恢复旧正上限", t => {
  const p = setup(t);
  const local = p.managed();
  local.set({ ...pair, expected: local.direction("a", "b"), allowed: true });
  local.set({ expected: local.budget(), peer_turns: 2 });
  const old = local.direction("a", "b"), cap = local.budget();
  p.reopen();
  const external = createRelayPolicy(p.store, { peerExecution: [{ from: "b", to: "a" }] }, p.host);
  assert.equal(external.direction("a", "b").allowed, false);
  assert.equal(external.budget().peer_turns, 0);
  p.reopen();
  const same = p.managed();
  assert.equal(same.direction("a", "b").allowed, true);
  assert.equal(same.direction("b", "a").allowed, false);
  assert.equal(same.budget().peer_turns, 2);
  assert.throws(() => same.set({ ...pair, expected: old, allowed: false }), /version_conflict/);
  assert.throws(() => same.set({ expected: cap, peer_turns: 0 }), /version_conflict/);
  p.reopen();
  assert.equal(p.managed("b".repeat(64)).budget().peer_turns, 0);
  p.reopen();
  const again = p.managed();
  assert.equal(again.budget().peer_turns, 0);
  assert.equal(again.direction("a", "b").allowed, true);
  again.set({ expected: again.budget(), peer_turns: 1 });
  assert.equal(again.budget().peer_turns, 1);
});

test("拒绝被改写的授权记录与不匹配的策略表结构", t => {
  for (const sql of ["UPDATE relay_policy SET value=1-value", "ALTER TABLE relay_policy ADD COLUMN broken TEXT"]) {
    const p = setup(t);
    const local = p.managed();
    local.set({ ...pair, expected: local.direction("a", "b"), allowed: true });
    local.set({ ...pair, expected: local.direction("a", "b"), allowed: false });
    p.inspect(sql);
    assert.throws(() => p.reopen(), /invalid_relay_policy|unsupported_schema/);
  }
});

test("通知失败不会丢失已提交值，重复提交仍须携带新版本", t => {
  const p = setup(t);
  p.host.changed = () => { throw new Error("observer"); };
  const { set, budget } = p.managed();
  const request = { expected: budget(), peer_turns: 4 };
  assert.deepEqual(set(request), budget());
  assert.equal(budget().peer_turns, 4);
  assert.throws(() => set(request), /version_conflict/);
});

test("运行期间其他表的异常写入也不能扩大授权", t => {
  const p = setup(t);
  const local = p.managed();
  local.set({ expected: local.budget(), peer_turns: 1 });
  p.inspect("CREATE TRIGGER damage AFTER INSERT ON stars BEGIN UPDATE relay_policy SET value=32; END");
  p.reopen();
  const live = p.managed();
  p.store.star("a", true);
  assert.throws(() => live.budget(), /invalid_relay_policy/);
});

test("热更换启动程序，查询有效额度为零，后续执行使旧确认失效", t => {
  const p = setup(t);
  let valid = true;
  let set!: Setter;
  const m = { binding, checkBinding:() => valid, manage(fn:Setter){ set=fn; } };
  const policy = createRelayPolicy(p.store, {relayManagement:m}, p.host);
  set({expected:policy.budget(),peer_turns:2});
  valid = false;
  assert.equal(policy.budget().peer_turns,0);
  assert.equal(p.store.relaySetting("peer_turns")?.value,2);
  assert.throws(()=>set({expected:policy.budget(),peer_turns:3}),/installation_changed/);
  assert.equal(policy.verify(),false);
  assert.equal(p.store.relaySetting("peer_turns")?.value,0);
  valid = true;
  assert.equal(policy.budget().peer_turns,0);
});
