import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { productClient } from "./client.mjs";
import { organizationRelay, organizationRules, parseOrganization } from "./organization.ts";
import { serveProduct } from "./server.ts";

const peer = { adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, "fixtures/peer-acp.ts"), "permissions"] };
type Options = Parameters<typeof serveProduct>[0];
type Contact = { session_id: string; contact_id: string; name: string; node?: string | null; lead?: boolean };

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "org-"));
  const { call, events } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive: true, force: true }); });
  async function open(config: Partial<Options> = {}) {
    await stop?.();
    stop = undefined;
    stop = await serveProduct({ directory, instances: { peer }, owner: "me", ...config });
  }
  async function create(title: string): Promise<Contact> {
    const contact = await call({ action: "create", instance_id: "peer", title, request_id: title });
    await call({ action: "join", session_id: contact.session_id });
    return contact;
  }
  async function invoke(a: Contact, action: string, args: object) {
    const request_id = randomUUID();
    const content = JSON.stringify({ action, args });
    for await (const e of events({ signal: AbortSignal.timeout(12000) })) {
      if (e.type === "ready") await call({ action: "send", target: { contact_id: a.contact_id }, request_id, content });
      if (e.type !== "turn" || e.turn.request_id !== request_id) continue;
      if (e.turn.status === "replied") {
        return (await call({ action: "history", target: { contact_id: a.contact_id } })).messages.at(-1).content as string;
      }
      if (e.turn.error) return e.turn.error as string;
    }
    assert.fail("disconnected");
  }
  return { call, open, create, invoke };
}

// 版本号按每次启动的随机纪元生成，比较效果时去掉。
function withoutVersions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutVersions);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "version")
    .map(([key, item]) => [key, withoutVersions(item)]));
}

const hierarchy = {
  template: "hierarchy",
  nodes: [
    { id: "hq", name: "总部" },
    { id: "eng", name: "研发部", parent: "hq", order: 1 },
    { id: "ops", name: "运营部", parent: "hq", order: 2 },
  ],
  members: [
    { session_id: "A", node: "hq", lead: true },
    { session_id: "B", node: "eng", lead: true },
    { session_id: "C", node: "eng" },
    { session_id: "D", node: "ops", lead: true },
  ],
  peer_turns: 1,
};

test("组织格式：编号重复、上级缺失或成环、成员与模板不符、多余字段和越界上限都拒绝", () => {
  const bad = [
    { ...hierarchy, extra: true },
    { ...hierarchy, peer_turns: 33 },
    { ...hierarchy, nodes: [...hierarchy.nodes, { id: "hq", name: "重复" }] },
    { ...hierarchy, nodes: [{ id: "x", name: "甲", parent: "y" }, { id: "y", name: "乙", parent: "x" }],
      members: [{ session_id: "A", node: "x" }] },
    { ...hierarchy, nodes: [{ id: "x", name: "甲", parent: "missing" }], members: [{ session_id: "A", node: "x" }] },
    { ...hierarchy, members: [{ session_id: "A" }] },
    { ...hierarchy, members: [{ session_id: "A", node: "nowhere" }] },
    { ...hierarchy, members: [{ session_id: "A", node: "hq" }, { session_id: "A", node: "eng" }] },
    { ...hierarchy, nodes: [] },
    { template: "flat", nodes: [{ id: "x", name: "甲" }], members: [{ session_id: "A" }] },
    { template: "flat", members: [{ session_id: "A", lead: true }] },
    { template: "flat", members: [] },
    { template: "ring", members: [{ session_id: "A" }] },
    null, [], "flat",
  ];
  for (const input of bad) assert.throws(() => parseOrganization(input), /invalid_organization/, JSON.stringify(input));
});

test("层级模板：同部门互通，上下级部门只由负责人相连，用户与每位成员双向可达", () => {
  const org = parseOrganization(hierarchy);
  assert.deepEqual(org.nodes.map(node => [node.id, node.parent, node.order]),
    [["hq", null, 0], ["eng", "hq", 1], ["ops", "hq", 2]]);
  assert.deepEqual(organizationRules(org, "me"), [
    { from: "me", discover: ["A", "B", "C", "D"], send: ["A", "B", "C", "D"] },
    { from: "A", discover: ["me", "B", "D"], send: ["me", "B", "D"] },
    { from: "B", discover: ["me", "A", "C"], send: ["me", "A", "C"] },
    { from: "C", discover: ["me", "B"], send: ["me", "B"] },
    { from: "D", discover: ["me", "A"], send: ["me", "A"] },
  ]);
  assert.deepEqual(organizationRelay(org), { peerTurns: 1, peerExecution: [
    { from: "A", to: "B" }, { from: "A", to: "D" }, { from: "B", to: "A" }, { from: "B", to: "C" },
    { from: "C", to: "B" }, { from: "D", to: "A" },
  ] });
  // 平铺：两两互通，上限省略时为 0，只投信不触发处理。
  const flat = parseOrganization({ template: "flat", members: [{ session_id: "B" }, { session_id: "A" }] });
  assert.deepEqual(organizationRules(flat, "me"), [
    { from: "me", discover: ["A", "B"], send: ["A", "B"] },
    { from: "A", discover: ["me", "B"], send: ["me", "B"] },
    { from: "B", discover: ["me", "A"], send: ["me", "A"] },
  ]);
  assert.deepEqual(organizationRelay(flat), { peerTurns: 0,
    peerExecution: [{ from: "A", to: "B" }, { from: "B", to: "A" }] });
});

test("组织与手写的通信规则、协作许可或接力上限同时提供时拒绝启动，不合并", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A");
  const organization = { template: "flat", members: [{ session_id: a.session_id }] };
  for (const extra of [{ peerTurns: 0 }, { peerExecution: [] }, { communication: { rules: [] } },
    { relayManagement: { binding: "b", manage() {} } }] as Partial<Options>[]) {
    await assert.rejects(p.open({ organization, ...extra }), /invalid_configuration/);
  }
  await assert.rejects(p.open({ organization: { template: "flat", members: [] } }), /invalid_organization/);
  // 只给读者或独立地址的通信配置可以和组织一起使用。
  await p.open({ organization, communication: { clients: [{ token: "reader-token", read: [a.session_id] }] } });
});

test("层级模板翻译出的配置与同内容手写配置效果一致：各方向权限、联系人和实际收发相同", async t => {
  const p = setup(t);
  await p.open();
  const [a, b, c, d, e] = [await p.create("A"), await p.create("B"), await p.create("C"), await p.create("D"),
    await p.create("E")];
  const all = [a, b, c, d, e];
  const id = (x: Contact) => x.session_id;
  // 上限设为 0：比较各方向的协作许可，实际收发时不触发对方处理。
  const organization = JSON.parse(JSON.stringify({ ...hierarchy, peer_turns: 0 }).replace(/"session_id":"([A-D])"/g,
    (_, name: string) => `"session_id":"${id({ A: a, B: b, C: c, D: d }[name as "A"]!)}"`));
  // 不看模板、按同一张组织图手写的配置。E 不在组织里。
  const handwritten: Partial<Options> = {
    communication: { rules: [
      { from: "me", discover: [id(d), id(c), id(b), id(a)], send: [id(a), id(b), id(c), id(d)] },
      { from: id(a), discover: ["me", id(b), id(d)], send: [id(d), id(b), "me"] },
      { from: id(b), discover: [id(c), "me", id(a)], send: ["me", id(a), id(c)] },
      { from: id(c), discover: ["me", id(b)], send: ["me", id(b)] },
      { from: id(d), discover: ["me", id(a)], send: [id(a), "me"] },
    ] },
    peerExecution: [[a, b], [b, a], [a, d], [d, a], [b, c], [c, b]].map(([x, y]) => ({ from: id(x!), to: id(y!) })),
    peerTurns: 0,
  };
  const common = { acpIsolationVerified: true };

  async function observe(config: Partial<Options>) {
    await p.open({ ...common, ...config });
    const directory = await p.call({ action: "contacts" });
    const pairs: Record<string, unknown> = {};
    for (const x of all) for (const y of all) {
      if (x === y) continue;
      pairs[`${x.name}->${y.name}`] = withoutVersions(await p.call({ action: "permissions",
        session_id: x.session_id, target_session_id: y.session_id }));
    }
    for (const x of [b, c]) await p.call({ action: "start", session_id: x.session_id });
    // 同部门 B 可以发给 C；C 不能越过负责人直接找总部的 A。
    const allowed = JSON.parse(await p.invoke(b, "send", { to: c.session_id, content: "交给你" }));
    const denied = await p.invoke(c, "send", { to: a.session_id, content: "越级" });
    const found = JSON.parse(await p.invoke(c, "discover", {}));
    for (const x of [b, c]) await p.call({ action: "stop", session_id: x.session_id });
    return {
      contacts: withoutVersions(directory.contacts.map(({ node: _n, lead: _l, ...rest }: Contact) => rest)),
      policy: withoutVersions(directory.policy),
      pairs,
      allowed: [allowed.from, allowed.to],
      denied,
      found: found.sessions.map((one: { address: string }) => one.address).sort(),
      directory,
    };
  }

  const viaTemplate = await observe({ organization });
  const viaHand = await observe(handwritten);
  assert.deepEqual(viaTemplate.pairs, viaHand.pairs);
  assert.deepEqual(viaTemplate.contacts, viaHand.contacts);
  assert.deepEqual(viaTemplate.policy, viaHand.policy);
  assert.deepEqual(viaTemplate.allowed, [b.session_id, c.session_id]);
  assert.deepEqual(viaHand.allowed, viaTemplate.allowed);
  assert.equal(viaTemplate.denied, "action_denied", "越级发送应被拒绝");
  assert.equal(viaHand.denied, viaTemplate.denied);
  assert.deepEqual(viaTemplate.found, viaHand.found);
  // 后台代答模式下独立通知关闭，发现结果不列出用户地址。
  assert.deepEqual(viaTemplate.found, [b.session_id]);

  // 比对确实覆盖了不同结果：同部门、上下级负责人、越级和组织之外四类方向。
  const send = (x: Contact, y: Contact) =>
    (viaTemplate.pairs[`${x.name}->${y.name}`] as { actions: { send: { path: boolean } } }).actions.send.path;
  assert.deepEqual([send(b, c), send(a, b), send(c, a), send(c, d), send(a, e), send(e, a)],
    [true, true, false, false, false, false]);

  // 组织数据随联系人返回：部门树和每位成员的位置。组织之外的 E 没有位置。
  const { directory } = viaTemplate;
  assert.deepEqual(directory.organization, { template: "hierarchy", nodes: [
    { id: "hq", name: "总部", parent: null, order: 0 },
    { id: "eng", name: "研发部", parent: "hq", order: 1 },
    { id: "ops", name: "运营部", parent: "hq", order: 2 },
  ] });
  const place = Object.fromEntries(directory.contacts.map((one: Contact) => [one.name, [one.node, one.lead]]));
  assert.deepEqual(place, { A: ["hq", true], B: ["eng", true], C: ["eng", false], D: ["ops", true],
    E: [undefined, undefined] });
  assert.equal(viaHand.directory.organization, undefined, "手写配置不产生组织数据");
});
