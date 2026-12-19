import { memo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { categoryNode, categoryTitle, directoryView, presence, treeGroups } from "../../model/index.ts";
import type { Contact, createSessions } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollList } from "../../ui/ScrollList.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { Status } from "../../ui/Status.tsx";
import { dormant } from "../../ui/dormant.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";

type Sessions = ReturnType<typeof createSessions>;

export interface ContactDirectoryProps {
  /** 联系人目录、正在处理的管理操作和星标。模型原地更新，由上层在变更后重新绘制。 */
  sessions: Pick<Sessions, "contacts" | "nodes" | "busy" | "manage">;
  /** 不在通讯录入口或已打开对话时隐藏。隐藏期间保留筛选条件和列表位置。 */
  hidden: boolean;
  online: boolean;
  /** 当前分类：全部、星标或某个部门，已按当前组织核对过。 */
  category: string;
  /** 每次选择分类递增一次。变化后清空搜索和筛选并回到顶部。 */
  epoch: number;
  /** 后台未连接时列表里的说明，与侧栏底部的连接状态一致。 */
  offline: string;
  createBlocked: boolean;
  createTitle: string;
  /** 已连接且已有会话时，不再提示本机接入。 */
  localHidden: boolean;
  /**
   * 联系人的排法：list 逐行列出，cards 排成卡片，tree 按部门树分组。其他值按列表显示。
   * 换视图不清空搜索和筛选。没有部门时树状视图与列表相同。
   */
  view: string;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onLocal: () => void;
}

interface Filters {
  epoch: number;
  text: string;
  /** 只按真实连接筛选，待机和未加入通信分别显示。 */
  running: string;
}

interface RowProps {
  item: Contact;
  online: boolean;
  /** 这位联系人有管理操作在途。期间星标不可再点。 */
  busy: boolean;
  onOpen: (id: string) => void;
  onManage: Sessions["manage"];
  /** 树状视图里标出部门负责人。 */
  role?: string | undefined;
}

// 一行对应一个联系人。按 contact_id 复用，状态推送到达时原按钮保留焦点和进行中的点击。
// 星标和打开聊天互不联动。
const PersonRow = memo(function PersonRow({ item, online, busy, onOpen, onManage, role }: RowProps): ReactElement {
  const { label, running, title } = presence(item, online);
  const star = item.starred ? "取消星标" : "添加星标";
  return (
    <div className="person" data-id={item.contact_id}>
      <button type="button" className="star square" aria-pressed={item.starred === true} title={star}
        aria-label={`${star} ${item.name}`} disabled={!online || busy}
        onClick={() => { void onManage("star", item); }}>
        <Icon name="star" />
      </button>
      <button type="button" className="open" onClick={() => onOpen(item.contact_id)}>
        <strong>{item.name}</strong>
        {role ? <small className="role">{role}</small> : null}
        <Status label={label} running={running} title={title} />
      </button>
    </div>
  );
});

// 卡片视图里的一位联系人。状态文字、连接色和星标与列表视图取自同一份规则，
// 另外把状态原因直接写在卡片上，不必悬停查看。元素类名与列表视图相同，窗口测试和读屏按同样的方式定位。
const PersonCard = memo(function PersonCard({ item, online, busy, onOpen, onManage }: RowProps): ReactElement {
  const { label, running, title, cause } = presence(item, online);
  const star = item.starred ? "取消星标" : "添加星标";
  return (
    <div className="person card" data-id={item.contact_id}>
      <button type="button" className="open" onClick={() => onOpen(item.contact_id)}>
        <span className="avatar" aria-hidden="true">{Array.from(item.name.trim())[0] ?? "?"}</span>
        <strong>{item.name}</strong>
        <Status label={label} running={running} title={title} />
        {cause ? <small className="cause">{cause}</small> : null}
      </button>
      <button type="button" className="star square" aria-pressed={item.starred === true} title={star}
        aria-label={`${star} ${item.name}`} disabled={!online || busy}
        onClick={() => { void onManage("star", item); }}>
        <Icon name="star" />
      </button>
    </div>
  );
});

// 通讯录入口的内容区：当前分类下的联系人，可按名称搜索、按运行状态筛选。
export const ContactDirectory = dormant(function ContactDirectory({
  sessions, hidden, online, category, epoch, offline, createBlocked, createTitle, localHidden, view,
  onOpen, onCreate, onLocal,
}: ContactDirectoryProps): ReactElement {
  const [stored, setStored] = useState<Filters>({ epoch, text: "", running: "" });
  // 换分类后先清空条件再绘制，避免用上一分类的搜索词筛一遍新列表。
  let filters = stored;
  if (stored.epoch !== epoch) {
    filters = { epoch, text: "", running: "" };
    setStored(filters);
  }
  const wanted = filters.running;
  const { nodes } = sessions;
  const { matches, empty } = directoryView(sessions.contacts.values(),
    { category, nodes, text: filters.text, running: wanted, online, offline });
  // 筛选值从元素上读。真实选择和脚本改值后派发的 change（无论是否冒泡）都走同一条路。
  const select = useRef<HTMLSelectElement>(null);
  const pick = (): void => {
    const running = select.current?.value;
    if (running !== undefined) setStored(current => (current.running === running ? current : { ...current, running }));
  };
  useElementEvent(select, "change", pick);
  const layout = view === "cards" || view === "tree" ? view : "list";
  const Person = layout === "cards" ? PersonCard : PersonRow;
  const person = (item: Contact, role?: string): ReactElement => (
    <Person key={item.contact_id} item={item} online={online} busy={sessions.busy.has(item.contact_id)}
      onOpen={onOpen} onManage={sessions.manage} role={role} />
  );
  // 树状视图：部门标题之下列出本部门成员，负责人在前。只有一组且不属于任何部门时不加标题，与列表相同。
  let rows: ReactElement[];
  if (layout === "tree") {
    const groups = treeGroups(matches, nodes, categoryNode(category));
    rows = groups.map(({ branch, members }) => (
      <div key={branch?.node.id ?? ""} className="branch-group" data-node={branch?.node.id}
        data-depth={branch?.depth ?? 0}>
        {branch || groups.length > 1 ? <h3>{branch?.node.name ?? "未分组"}</h3> : null}
        {members.map(item => person(item, item.lead ? "负责人" : undefined))}
      </div>
    ));
  } else rows = matches.map(item => person(item));

  return (
    <section id="directory" className="panel directory" data-view={layout} hidden={hidden}>
      <header>
        <h2 id="category">{categoryTitle(category, nodes)}</h2>
        <button type="button" className="primary create" title={createTitle} disabled={createBlocked}
          onClick={onCreate}>
          <Icon name="plus" />
          新建会话
        </button>
      </header>
      <div className="filters">
        <SearchField id="find-contact" label="搜索联系人" value={filters.text}
          onValue={text => setStored(current => (current.text === text ? current : { ...current, text }))} />
        <label className="filter">
          <Icon name="filter" />
          <select ref={select} id="status" aria-label="按连接状态筛选" value={wanted} onChange={pick}>
            <option value="">全部状态</option>
            <option value="running">已连接</option>
            <option value="stopped">未连接</option>
          </select>
        </label>
      </div>
      <button type="button" className="local-open" hidden={localHidden} onClick={onLocal}>
        本机接入与诊断
      </button>
      <ScrollList id="people" className="people" shown={!hidden}
        scope={[epoch, category, filters.text.trim().toLowerCase(), wanted].join("\n")} empty={empty}>
        {rows}
      </ScrollList>
    </section>
  );
});
