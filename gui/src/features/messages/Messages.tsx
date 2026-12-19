import { memo, useState } from "react";
import type { ReactElement } from "react";
import { presence } from "../../model/index.ts";
import type { Contact, createSessions, Message } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollList } from "../../ui/ScrollList.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { Status } from "../../ui/Status.tsx";
import { dormant } from "../../ui/dormant.ts";
import { timeLabel } from "../../ui/time.ts";

type Sessions = ReturnType<typeof createSessions>;

export interface MessagesProps {
  /** 个人最近对话和联系人目录。模型原地更新，由上层在变更后重新绘制。 */
  sessions: Pick<Sessions, "recent" | "contacts">;
  /** 当前入口不是消息时隐藏。隐藏期间保留搜索词和列表位置。 */
  hidden: boolean;
  online: boolean;
  /** 消息入口当前选中的联系人。 */
  selectedId: string | null;
  /** 后台未连接时列表里的说明，与侧栏底部的连接状态一致。 */
  offline: string;
  createBlocked: boolean;
  createTitle: string;
  /** 已连接且已有会话时，不再提示本机接入。 */
  localHidden: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onLocal: () => void;
}

interface RowProps {
  item: Contact;
  last: Message;
  current: boolean;
  online: boolean;
  onOpen: (id: string) => void;
}

// 一行对应一个联系人。按 contact_id 复用，收到新消息或状态变化时原按钮保留焦点和进行中的点击。
const ConversationRow = memo(function ConversationRow({ item, last, current, online, onOpen }: RowProps): ReactElement {
  const { label, running, title } = presence(item, online);
  return (
    <button type="button" className="conversation" data-id={item.contact_id}
      aria-current={current ? "true" : undefined} onClick={() => onOpen(item.contact_id)}>
      <span className="line">
        <strong>{item.name}</strong>
        <Status label={label} running={running} title={title} dotOnly />
        <time>{timeLabel(last.created_at)}</time>
      </span>
      <span className="preview">{(last.mine ? "我：" : "") + last.content}</span>
    </button>
  );
});

// 消息入口的侧栏：个人最近对话、按名称搜索、新建会话。只列出目录里仍然存在的联系人。
export const Messages = dormant(function Messages({
  sessions, hidden, online, selectedId, offline, createBlocked, createTitle, localHidden, onOpen, onCreate, onLocal,
}: MessagesProps): ReactElement {
  const [text, setText] = useState("");
  const query = text.trim().toLowerCase();
  const rows: { item: Contact; last: Message }[] = [];
  for (const last of Array.from(sessions.recent.values()).sort((a, b) => b.seq - a.seq)) {
    const item = sessions.contacts.get(last.contact_id);
    if (item?.name.toLowerCase().includes(query)) rows.push({ item, last });
  }
  const empty = online ? (query ? "没有匹配的对话" : "暂无对话") : offline;

  return (
    <section id="recent" className="panel recent" hidden={hidden}>
      <header>
        <h1>消息</h1>
        <button type="button" className="square create" aria-label="新建会话" title={createTitle}
          disabled={createBlocked} onClick={onCreate}>
          <Icon name="plus" />
        </button>
      </header>
      <SearchField id="find-chat" label="搜索对话" value={text} onValue={setText} />
      <ScrollList id="conversations" className="conversations" shown={!hidden} scope=""
        empty={rows.length ? undefined : empty}>
        {rows.map(({ item, last }) => (
          <ConversationRow key={item.contact_id} item={item} last={last} current={item.contact_id === selectedId}
            online={online} onOpen={onOpen} />
        ))}
      </ScrollList>
      <button type="button" id="local-compact" className="local-open local-compact" hidden={localHidden}
        onClick={onLocal}>
        本机接入与诊断
      </button>
    </section>
  );
});
