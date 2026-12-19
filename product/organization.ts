// 组织：成员、关系、通信与执行规则。由宿主在启动时提供，启动时翻译成现有的通信规则、协作许可和接力上限，
// 底层不改。翻译结果与同内容的手写配置完全相同，切换组织需重启后台，不写入数据库。
// 动作授权不在这里翻译，仍由宿主单独配置，两者独立。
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
  peer_turns: z.int().min(0).max(32).optional(),
});

export type OrganizationInput = z.input<typeof schema>;

export interface OrganizationNode {
  readonly id: string;
  readonly name: string;
  readonly parent: string | null;
  readonly order: number;
}

export interface Organization {
  readonly template: "flat" | "hierarchy";
  /** 按上级、顺序、编号排好。平铺时为空。 */
  readonly nodes: readonly OrganizationNode[];
  /** 会话编号到所在部门和是否负责人。 */
  readonly members: ReadonlyMap<string, { readonly node: string | null; readonly lead: boolean }>;
  readonly peerTurns: number;
}

// 格式、编号重复、上级不存在、上级成环、成员与模板不符，都拒绝启动，不退回默认互通。
export function parseOrganization(input: unknown): Organization {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("invalid_organization");
  const { template, nodes = [], members, peer_turns = 0 } = parsed.data;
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
  const sorted = nodes.map(({ id, name, parent, order }) => ({ id, name, parent: parent ?? null, order: order ?? 0 }))
    .sort((a, b) => (a.parent ?? "").localeCompare(b.parent ?? "") || a.order - b.order || a.id.localeCompare(b.id));
  return { template, nodes: sorted, members: table, peerTurns: peer_turns };
}

// 成员之间可以互通的无向关系，按会话编号排序，结果稳定。
function links(org: Organization): Map<string, Set<string>> {
  const ids = Array.from(org.members.keys()).sort();
  const result = new Map(ids.map(id => [id, new Set<string>()]));
  const link = (a: string, b: string) => {
    if (a === b) return;
    result.get(a)?.add(b);
    result.get(b)?.add(a);
  };
  if (org.template === "flat") {
    for (const a of ids) for (const b of ids) link(a, b);
    return result;
  }
  const parentOf = new Map(org.nodes.map(node => [node.id, node.parent]));
  for (const a of ids) for (const b of ids) {
    const x = org.members.get(a)!, y = org.members.get(b)!;
    if (x.node === y.node) link(a, b);
    else if (x.lead && y.lead && x.node !== null && parentOf.get(x.node) === y.node) link(a, b);
  }
  return result;
}

/** 协作许可：能互通的方向都允许触发对方处理，次数受接力上限约束。上限为 0 时只投信。 */
export function organizationRelay(org: Organization) {
  const peerExecution: { from: string; to: string }[] = [];
  for (const [from, targets] of links(org)) for (const to of Array.from(targets).sort()) peerExecution.push({ from, to });
  return { peerExecution, peerTurns: org.peerTurns };
}

/** 通信规则：用户与每位成员双向可见、可发；成员之间按模板关系可见、可发。组织之外的会话不在规则里，不能收发。 */
export function organizationRules(org: Organization, owner: string) {
  const all = Array.from(org.members.keys()).sort();
  const rules = [{ from: owner, discover: all, send: all }];
  for (const [from, targets] of links(org)) {
    const reach = [owner, ...Array.from(targets).sort()];
    rules.push({ from, discover: reach, send: [...reach] });
  }
  return rules;
}

/** 联系人上显示的位置。不在组织里的会话没有这两项。 */
export function placement(org: Organization | undefined, session: string) {
  const member = org?.members.get(session);
  if (!member) return {};
  return { node: member.node, lead: member.lead };
}
