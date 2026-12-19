// 组织：成员、部门关系和通信路径。由宿主在启动时提供，启动时翻译成现有的通信规则，底层不改。
// 发现和发送分开生成，可以逐个方向撤下其中一项。执行许可和接力上限不由组织产生，
// 仍由宿主的定向执行清单和接力上限单独配置；动作授权也单独配置。每项授权只有一个来源。
// 翻译结果与同内容的手写通信规则相同，切换组织需重启后台，不写入数据库。
import { z } from "zod";

const text = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const nodeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

const schema = z.strictObject({
  // flat：成员两两互通。hierarchy：同一部门内互通，上下级部门之间只由负责人相连。
  template: z.enum(["flat", "hierarchy"]),
  nodes: z.array(z.strictObject({
    id: nodeId,
    name: text.trim().min(1).max(64),
    parent: nodeId.nullable().optional(),
    order: z.int().min(0).max(65535).optional(),
  })).max(256).optional(),
  members: z.array(z.strictObject({
    session_id: text,
    node: nodeId.optional(),
    lead: z.boolean().optional(),
  })).min(1).max(256),
  // 撤下模板给出的某一个方向的发现或发送。只能撤下，不能增加；方向必须是模板本来给出的。
  withhold: z.array(z.strictObject({
    from: text,
    to: text,
    action: z.enum(["discover", "send"]),
  })).max(4096).optional(),
});

export type OrganizationInput = z.input<typeof schema>;

export interface OrganizationNode {
  readonly id: string;
  readonly name: string;
  readonly parent: string | null;
  readonly order: number;
}

type Action = "discover" | "send";

export interface Organization {
  readonly template: "flat" | "hierarchy";
  /** 按上级、顺序、编号排好。平铺时为空。 */
  readonly nodes: readonly OrganizationNode[];
  /** 会话编号到所在部门和是否负责人。 */
  readonly members: ReadonlyMap<string, { readonly node: string | null; readonly lead: boolean }>;
  /** 每个成员按动作分开的可达对象。 */
  readonly paths: ReadonlyMap<string, Readonly<Record<Action, ReadonlySet<string>>>>;
}

// 成员之间按模板可以互通的无向关系。
function links(template: "flat" | "hierarchy", members: Organization["members"], parentOf: ReadonlyMap<string, string | null>) {
  const ids = Array.from(members.keys());
  const result = new Map(ids.map(id => [id, new Set<string>()]));
  for (const a of ids) for (const b of ids) {
    if (a === b) continue;
    const x = members.get(a)!, y = members.get(b)!;
    const linked = template === "flat" || x.node === y.node ||
      (x.lead && y.lead && x.node !== null && y.node !== null &&
        (parentOf.get(x.node) === y.node || parentOf.get(y.node) === x.node));
    if (linked) result.get(a)!.add(b);
  }
  return result;
}

// 格式、编号重复、上级不存在、上级成环、成员与模板不符、撤下的方向不存在或重复，都拒绝启动，不退回默认互通。
export function parseOrganization(input: unknown): Organization {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("invalid_organization");
  const { template, nodes = [], members, withhold = [] } = parsed.data;
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length) throw new Error("invalid_organization");
  if (template === "flat" && (nodes.length || members.some(m => m.node !== undefined || m.lead !== undefined))) {
    throw new Error("invalid_organization");
  }
  if (template === "hierarchy" && (!nodes.length || members.some(m => m.node === undefined || !byId.has(m.node)))) {
    throw new Error("invalid_organization");
  }
  for (const node of nodes) {
    const seen = new Set<string>();
    for (let at: string | null | undefined = node.id; at; at = byId.get(at)?.parent) {
      if (seen.has(at) || !byId.has(at)) throw new Error("invalid_organization");
      seen.add(at);
    }
  }
  const table = new Map(members.map(m => [m.session_id, { node: m.node ?? null, lead: m.lead === true }]));
  if (table.size !== members.length) throw new Error("invalid_organization");
  const parentOf = new Map(nodes.map(node => [node.id, node.parent ?? null]));
  const reach = links(template, table, parentOf);
  const paths = new Map(Array.from(reach, ([id, targets]) =>
    [id, { discover: new Set(targets), send: new Set(targets) }]));
  const withheld = new Set<string>();
  for (const { from, to, action } of withhold) {
    const key = JSON.stringify([from, to, action]);
    if (withheld.has(key) || !paths.get(from)?.[action].delete(to)) throw new Error("invalid_organization");
    withheld.add(key);
  }
  const sorted = nodes.map(({ id, name, parent, order }) => ({ id, name, parent: parent ?? null, order: order ?? 0 }))
    .sort((a, b) => (a.parent ?? "").localeCompare(b.parent ?? "") || a.order - b.order || a.id.localeCompare(b.id));
  return { template, nodes: sorted, members: table, paths };
}

/** 通信规则：用户与每位成员双向可见、可发；成员之间按模板关系可见、可发，撤下的方向除外。组织之外的会话不在规则里，不能收发。 */
export function organizationRules(org: Organization, owner: string) {
  const all = Array.from(org.members.keys()).sort();
  const rules = [{ from: owner, discover: all, send: all }];
  for (const from of all) {
    const { discover, send } = org.paths.get(from)!;
    rules.push({ from, discover: [owner, ...Array.from(discover).sort()], send: [owner, ...Array.from(send).sort()] });
  }
  return rules;
}

/**
 * 交给某个客户端的部门树。不限范围时返回全部部门；限定范围时只返回可见成员所在的部门及其上级，保持原顺序。
 * 范围内没有成员时为空。
 */
export function visibleNodes(org: Organization, limited: boolean, visible: (session: string) => boolean) {
  if (!limited) return org.nodes;
  const parentOf = new Map(org.nodes.map(node => [node.id, node.parent]));
  const keep = new Set<string>();
  for (const [session, { node }] of org.members) {
    if (!visible(session)) continue;
    for (let at = node; at !== null && !keep.has(at); at = parentOf.get(at) ?? null) keep.add(at);
  }
  return org.nodes.filter(node => keep.has(node.id));
}

/** 联系人上显示的位置。不在组织里的会话没有这两项。 */
export function placement(org: Organization | undefined, session: string) {
  const member = org?.members.get(session);
  if (!member) return {};
  return { node: member.node, lead: member.lead };
}
