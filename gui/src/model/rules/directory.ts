// 通讯录的筛选规则：分类、名称搜索、连接状态和空列表说明。列表、卡片、树状等各种通讯录视图共用这一份。
import type { Contact, OrganizationNode } from "../../desktop/contract.ts";
import { categoryNode, starredContacts, subtree } from "./organization.ts";

export interface DirectoryQuery {
  /** 分类：全部、星标或某个部门，见 organization.ts。不认识的部门按全部处理，由调用方先用 knownCategory 核对。 */
  category: string;
  /** 组织部门。没有组织时为空。 */
  nodes: readonly OrganizationNode[];
  /** 名称搜索词，不区分大小写，前后空白不计。 */
  text: string;
  /** 只按真实连接筛选："running" 已连接，"stopped" 未连接，空串不筛。 */
  running: string;
  online: boolean;
  /** 后台未连接时的说明，与连接状态的文字一致。 */
  offline: string;
}

export interface DirectoryView {
  readonly matches: readonly Contact[];
  /** 没有可显示的联系人时的说明。有联系人时为 undefined。 */
  readonly empty: string | undefined;
}

export function directoryView(contacts: Iterable<Contact>, query: DirectoryQuery): DirectoryView {
  const text = query.text.trim().toLowerCase();
  const wanted = query.running;
  const starredOnly = query.category === starredContacts;
  const node = categoryNode(query.category);
  const within = node === null ? null : subtree(query.nodes, node);
  const matches = Array.from(contacts).filter(item =>
    (!starredOnly || item.starred) && (!within || (typeof item.node === "string" && within.has(item.node))) &&
    item.name.toLowerCase().includes(text) && (!wanted || item.connected === (wanted === "running")));
  const empty = !query.online ? query.offline : text || wanted ? "没有匹配的联系人" :
    starredOnly ? "暂无星标联系人" : within ? "这个部门暂无联系人" : "暂无联系人";
  return { matches, empty: matches.length ? undefined : empty };
}
