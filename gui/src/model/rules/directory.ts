// 通讯录的筛选规则：分类、名称搜索、连接状态和空列表说明。列表视图、卡片视图等各种通讯录视图共用这一份。
import type { Contact } from "../../desktop/contract.ts";

export interface DirectoryQuery {
  /** 只看星标联系人。 */
  starredOnly: boolean;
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
  const matches = Array.from(contacts).filter(item =>
    (!query.starredOnly || item.starred) && item.name.toLowerCase().includes(text) &&
    (!wanted || item.connected === (wanted === "running")));
  const empty = !query.online ? query.offline : text || wanted ? "没有匹配的联系人" :
    query.starredOnly ? "暂无星标联系人" : "暂无联系人";
  return { matches, empty: matches.length ? undefined : empty };
}
