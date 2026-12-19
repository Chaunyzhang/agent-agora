import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Contact, OrganizationNode } from "../src/desktop/contract.ts";
import { directoryView } from "../src/model/rules/directory.ts";
import {
  allContacts, branches, categoryTitle, contactGroups, knownCategory, nodeCategory, starredContacts, subtree, treeGroups,
} from "../src/model/rules/organization.ts";

const nodes: OrganizationNode[] = [
  { id: "ops", name: "运营部", parent: "hq", order: 2 },
  { id: "qa", name: "测试组", parent: "eng", order: 0 },
  { id: "eng", name: "研发部", parent: "hq", order: 1 },
  { id: "hq", name: "总部", parent: null, order: 0 },
];
const person = (name: string, extra: Partial<Contact> = {}): Contact => ({
  contact_id: "c-" + name, session_id: "s-" + name, conversation_id: "v-" + name, name, connected: true, ...extra,
});
const contacts = [
  person("甲", { node: "hq", lead: true, starred: true }),
  person("乙", { node: "eng", lead: true }),
  person("丙", { node: "eng" }),
  person("丁", { node: "qa", lead: true, connected: false }),
  person("戊", { node: "ops", lead: true }),
  person("己", { starred: true }),
];
const query = { nodes, text: "", running: "", online: true, offline: "后台未连接" };
const names = (list: readonly Contact[]) => list.map(item => item.name);

test("部门树按上级和顺序深度优先排开，下级部门归入上级的分类", () => {
  assert.deepEqual(branches(nodes).map(({ node, depth }) => [node.id, depth]),
    [["hq", 0], ["eng", 1], ["qa", 2], ["ops", 1]]);
  assert.deepEqual(Array.from(subtree(nodes, "eng")).sort(), ["eng", "qa"]);
  assert.deepEqual(Array.from(subtree(nodes, "hq")).sort(), ["eng", "hq", "ops", "qa"]);
  assert.deepEqual(Array.from(subtree(nodes, "missing")), []);
  // 上级缺失的部门当作根，不丢失。
  assert.deepEqual(branches([{ id: "x", name: "孤", parent: "gone", order: 0 }]).map(b => [b.node.id, b.depth]), [["x", 0]]);
});

test("分类：全部、星标固定存在，部门分类含下级成员，组织里已没有的部门回到全部", () => {
  const pick = (category: string) => names(directoryView(contacts, { ...query, category }).matches);
  assert.deepEqual(pick(allContacts), ["甲", "乙", "丙", "丁", "戊", "己"]);
  assert.deepEqual(pick(starredContacts), ["甲", "己"]);
  assert.deepEqual(pick(nodeCategory("eng")), ["乙", "丙", "丁"]);
  assert.deepEqual(pick(nodeCategory("qa")), ["丁"]);
  assert.deepEqual(pick(nodeCategory("hq")), ["甲", "乙", "丙", "丁", "戊"]);
  // 原断言用逐人判断的 inCategory 核对组织之外的联系人不属于任何部门；该函数已随复审 03 移除，改由人数核对同一保护。
  assert.equal(contactGroups([contacts[5]!], nodes).counts.get(nodeCategory("hq")), 0, "组织之外的联系人不属于任何部门");
  assert.equal(knownCategory(nodeCategory("eng"), nodes), nodeCategory("eng"));
  assert.equal(knownCategory(nodeCategory("gone"), nodes), allContacts);
  assert.equal(knownCategory(starredContacts, []), starredContacts);
  assert.equal(categoryTitle(nodeCategory("eng"), nodes), "研发部");
  assert.equal(categoryTitle(starredContacts, nodes), "星标联系人");
  assert.equal(categoryTitle(allContacts, nodes), "全部联系人");
  // 部门分类和搜索、连接状态一起生效，空列表说明分得清。
  assert.deepEqual(names(directoryView(contacts, { ...query, category: nodeCategory("eng"), running: "stopped" }).matches), ["丁"]);
  assert.equal(directoryView([], { ...query, category: nodeCategory("ops") }).empty, "这个部门暂无联系人");
  assert.equal(directoryView(contacts, { ...query, category: nodeCategory("ops"), text: "甲" }).empty, "没有匹配的联系人");
  assert.equal(directoryView([], { ...query, category: nodeCategory("ops"), online: false }).empty, "后台未连接");
});

test("树状分组：按部门树顺序，负责人在前，只有下级有成员的部门保留标题，组织之外的排在最后", () => {
  const groups = (list: readonly Contact[], tree = nodes) =>
    treeGroups(list, tree).map(({ branch, members }) => [branch?.node.id ?? null, names(members)]);
  assert.deepEqual(groups(contacts), [
    ["hq", ["甲"]], ["eng", ["乙", "丙"]], ["qa", ["丁"]], ["ops", ["戊"]], [null, ["己"]],
  ]);
  const lead = [person("丙", { node: "eng" }), person("乙", { node: "eng", lead: true })];
  assert.deepEqual(groups(lead), [["hq", []], ["eng", ["乙", "丙"]]]);
  assert.deepEqual(groups([person("丁", { node: "qa" })]), [["hq", []], ["eng", []], ["qa", ["丁"]]]);
  // 从当前部门开始，上级部门不出现，层级从 0 算起。
  assert.deepEqual(treeGroups([person("丁", { node: "qa" })], nodes, "eng").map(g => [g.branch?.node.id, g.branch?.depth]),
    [["eng", 0], ["qa", 1]]);
  // 没有部门时只有一组，等同列表。
  assert.deepEqual(groups(contacts, []), [[null, ["甲", "乙", "丙", "丁", "戊", "己"]]]);
  assert.deepEqual(groups([], []), [[null, []]]);
});

test("分类人数：部门含下级成员，不重复计数；空部门为 0，未分组只计入全部，星标单独计", () => {
  // 手写样本：总部下有研发部和空的法务部；研发部下有测试组，测试组下还有自动化组（跨两级）。
  const tree: OrganizationNode[] = [
    { id: "auto", name: "自动化组", parent: "qa", order: 0 },
    { id: "legal", name: "法务部", parent: "hq", order: 3 },
    { id: "qa", name: "测试组", parent: "eng", order: 0 },
    { id: "eng", name: "研发部", parent: "hq", order: 1 },
    { id: "hq", name: "总部", parent: null, order: 0 },
    { id: "idle", name: "空的根部门", parent: null, order: 1 },
  ];
  const people = [
    person("甲", { node: "hq", starred: true }),
    person("乙", { node: "eng" }),
    person("丙", { node: "qa", starred: true }),
    person("丁", { node: "auto" }),
    person("戊", { node: "auto", lead: true }),
    person("己"),
    person("庚", { starred: true }),
    person("辛", { node: "gone" }),
  ];
  const { tree: order, counts } = contactGroups(people, tree);
  assert.deepEqual(order.map(({ node, depth }) => [node.id, depth]),
    [["hq", 0], ["eng", 1], ["qa", 2], ["auto", 3], ["legal", 1], ["idle", 0]]);
  assert.deepEqual(Object.fromEntries(counts), {
    [allContacts]: 8, [starredContacts]: 3,
    [nodeCategory("hq")]: 5, [nodeCategory("eng")]: 4, [nodeCategory("qa")]: 3, [nodeCategory("auto")]: 2,
    [nodeCategory("legal")]: 0, [nodeCategory("idle")]: 0,
  });
  // 与列表筛选结果一致：侧栏数字就是点进去看到的人数。
  for (const [category, total] of counts) {
    if (category === allContacts) continue;
    assert.equal(directoryView(people, { ...query, nodes: tree, category }).matches.length, total, category);
  }
  // 没有部门时只有两个固定分类。
  assert.deepEqual(Object.fromEntries(contactGroups(people, []).counts), { [allContacts]: 8, [starredContacts]: 3 });
});

// 生成一棵三叉树和一批成员，部分不在组织里、部分星标。
function sample(departments: number, members: number) {
  let walks = 0;
  const raw: OrganizationNode[] = Array.from({ length: departments }, (_, i) => ({
    id: "n" + i, name: "部门" + i, parent: i === 0 ? null : "n" + Math.floor((i - 1) / 3), order: i,
  }));
  // 每次对整个部门数组做整体遍历都记一次。
  const tree = new Proxy(raw, { get(target, key, receiver) {
    if (key === Symbol.iterator || ["map", "forEach", "filter", "some", "find", "findIndex", "slice", "reduce",
      "every", "flatMap", "indexOf", "includes"].includes(key as string)) walks += 1;
    return Reflect.get(target, key, receiver);
  } });
  const people = Array.from({ length: members }, (_, i) =>
    person("人" + i, { starred: i % 7 === 0, ...(i % 11 === 0 ? {} : { node: "n" + (i * 5 % departments) }) }));
  return { raw, tree, people, walks: () => walks };
}

test("分类人数与逐人沿上级链核对的结果一致", () => {
  for (const [departments, members] of [[1, 5], [13, 40], [64, 300]] as const) {
    const { raw, people } = sample(departments, members);
    const parent = new Map(raw.map(node => [node.id, node.parent]));
    // 独立写法：每个成员沿上级链往上，给经过的每个部门加一。
    const expected = new Map<string, number>(raw.map(node => [nodeCategory(node.id), 0]));
    for (const one of people) {
      for (let at = one.node ?? null; at !== null && at !== undefined; at = parent.get(at) ?? null) {
        expected.set(nodeCategory(at), expected.get(nodeCategory(at))! + 1);
      }
    }
    expected.set(allContacts, members);
    expected.set(starredContacts, people.filter(one => one.starred).length);
    assert.deepEqual(new Map([...contactGroups(people, raw).counts].sort()), new Map([...expected].sort()));
  }
});

test("部门树整体遍历次数不随部门数乘成员数增长", () => {
  const walks = [[8, 8], [64, 64], [256, 256], [256, 1024]].map(([departments, members]) => {
    const data = sample(departments!, members!);
    contactGroups(data.people, data.tree);
    return data.walks();
  });
  // 样本规模从 64 到 262144 个部门成员对，整体遍历次数保持同一个常数。
  assert.equal(new Set(walks).size, 1, JSON.stringify(walks));
  assert.ok(walks[0]! <= 4, JSON.stringify(walks));
  // 侧栏组件只调用这一个入口，不再逐个分类、逐个成员重排部门树。
  const source = readFileSync(new URL("../src/features/contacts/Groups.tsx", import.meta.url), "utf8");
  assert.equal(source.match(/contactGroups\(/g)?.length, 1);
  assert.doesNotMatch(source, /\b(branches|subtree|inCategory)\(/);
});
