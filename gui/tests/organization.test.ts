import assert from "node:assert/strict";
import test from "node:test";
import type { Contact, OrganizationNode } from "../src/desktop/contract.ts";
import { directoryView } from "../src/model/rules/directory.ts";
import {
  allContacts, branches, categoryTitle, inCategory, knownCategory, nodeCategory, starredContacts, subtree, treeGroups,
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
  assert.equal(inCategory(contacts[5]!, nodeCategory("hq"), nodes), false, "组织之外的联系人不属于任何部门");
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
