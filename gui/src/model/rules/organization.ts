// 通讯录分类和组织树。分类有三种：全部、星标，以及组织里的某个部门（含下级部门）。
// 侧栏、列表、卡片和树状视图都按这里的结果显示。没有组织或组织是平铺时只有全部和星标。
import type { Contact, OrganizationNode } from "../../desktop/contract.ts";

/** 全部联系人。 */
export const allContacts = "all";
/** 星标联系人。星标是固定分类，与组织无关。 */
export const starredContacts = "starred";

/** 部门分类的编号。 */
export function nodeCategory(node: string): string {
  return `node:${node}`;
}

/** 分类指向的部门编号。不是部门分类时为 null。 */
export function categoryNode(category: string): string | null {
  return category.startsWith("node:") ? category.slice(5) : null;
}

export interface Branch {
  readonly node: OrganizationNode;
  /** 根部门为 0。 */
  readonly depth: number;
}

/** 部门树按深度优先排开，同一上级下按顺序。上级缺失的部门当作根部门。 */
export function branches(nodes: readonly OrganizationNode[]): Branch[] {
  const ids = new Set(nodes.map(node => node.id));
  const children = new Map<string | null, OrganizationNode[]>();
  for (const node of nodes) {
    const parent = node.parent !== null && ids.has(node.parent) ? node.parent : null;
    const list = children.get(parent) ?? [];
    list.push(node);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const result: Branch[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null, depth: number): void => {
    for (const node of children.get(parent) ?? []) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      result.push({ node, depth });
      visit(node.id, depth + 1);
    }
  };
  visit(null, 0);
  return result;
}

/** 一个部门及其全部下级部门的编号。 */
export function subtree(nodes: readonly OrganizationNode[], root: string): Set<string> {
  const result = new Set<string>();
  const tree = branches(nodes);
  const start = tree.findIndex(branch => branch.node.id === root);
  if (start < 0) return result;
  const base = tree[start]!.depth;
  result.add(root);
  for (const branch of tree.slice(start + 1)) {
    if (branch.depth <= base) break;
    result.add(branch.node.id);
  }
  return result;
}

/** 当前组织里仍然存在的分类。部门已不在组织里时回到全部联系人。 */
export function knownCategory(category: string, nodes: readonly OrganizationNode[]): string {
  if (category === allContacts || category === starredContacts) return category;
  const node = categoryNode(category);
  return node !== null && nodes.some(item => item.id === node) ? category : allContacts;
}

/** 分类标题。 */
export function categoryTitle(category: string, nodes: readonly OrganizationNode[]): string {
  if (category === starredContacts) return "星标联系人";
  const node = categoryNode(category);
  return nodes.find(item => item.id === node)?.name ?? "全部联系人";
}

export interface GroupCounts {
  /** 部门树，按深度优先排开。 */
  readonly tree: readonly Branch[];
  /** 每个分类的人数，键为 allContacts、starredContacts 或 nodeCategory(部门编号)。部门人数含下级部门。 */
  readonly counts: ReadonlyMap<string, number>;
}

/**
 * 侧栏的分类和人数。部门树只排一次：先数每个部门的直属成员，再自下而上累加到上级。
 * 不在部门树里的联系人只计入全部；星标与部门无关，单独计数。
 */
export function contactGroups(contacts: Iterable<Pick<Contact, "starred" | "node">>,
    nodes: readonly OrganizationNode[]): GroupCounts {
  const tree = branches(nodes);
  const index = new Map(tree.map((branch, at) => [branch.node.id, at]));
  const total = tree.map(() => 0);
  let all = 0;
  let starred = 0;
  for (const item of contacts) {
    all += 1;
    if (item.starred === true) starred += 1;
    const at = typeof item.node === "string" ? index.get(item.node) : undefined;
    if (at !== undefined) total[at]! += 1;
  }
  // 深度优先顺序里，部门的上级是它前面最近一个深度小一的部门。倒序累加时下级总先于上级算完。
  const parent: number[] = [];
  const path: number[] = [];
  tree.forEach((branch, at) => {
    path.length = branch.depth;
    parent.push(branch.depth > 0 ? path[branch.depth - 1]! : -1);
    path.push(at);
  });
  for (let at = tree.length - 1; at >= 0; at -= 1) {
    if (parent[at]! >= 0) total[parent[at]!]! += total[at]!;
  }
  const counts = new Map<string, number>([[allContacts, all], [starredContacts, starred]]);
  tree.forEach((branch, at) => counts.set(nodeCategory(branch.node.id), total[at]!));
  return { tree, counts };
}

export interface TreeGroup {
  /** 不属于任何部门的联系人放在 null 一组。 */
  readonly branch: Branch | null;
  readonly members: readonly Contact[];
}

/**
 * 树状视图的分组：按部门树顺序列出，部门内负责人在前。没有匹配成员的部门，只有下级有成员时才保留，作为层级提示。
 * 不在任何部门的联系人排在最后。没有部门时只有一组。root 为当前部门分类时，树从这个部门开始，层级从 0 算起。
 */
export function treeGroups(matches: readonly Contact[], nodes: readonly OrganizationNode[],
    root: string | null = null): TreeGroup[] {
  let tree = branches(nodes);
  if (root !== null) {
    const within = subtree(nodes, root);
    const base = tree.find(branch => branch.node.id === root)?.depth ?? 0;
    tree = tree.filter(branch => within.has(branch.node.id)).map(({ node, depth }) => ({ node, depth: depth - base }));
  }
  const byNode = new Map<string, Contact[]>();
  const loose: Contact[] = [];
  const known = new Set(tree.map(branch => branch.node.id));
  for (const item of matches) {
    if (typeof item.node === "string" && known.has(item.node)) {
      const list = byNode.get(item.node) ?? [];
      list.push(item);
      byNode.set(item.node, list);
    } else loose.push(item);
  }
  const groups: TreeGroup[] = [];
  tree.forEach((branch, index) => {
    const members = (byNode.get(branch.node.id) ?? []).slice().sort((a, b) => Number(b.lead === true) - Number(a.lead === true));
    let below = false;
    for (const next of tree.slice(index + 1)) {
      if (next.depth <= branch.depth) break;
      if (byNode.has(next.node.id)) below = true;
    }
    if (members.length || below) groups.push({ branch, members });
  });
  if (loose.length || !groups.length) groups.push({ branch: null, members: loose });
  return groups;
}
