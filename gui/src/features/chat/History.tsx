import { useCallback, useRef } from "react";
import type { ReactElement, RefObject } from "react";
import { hint, originalRequest } from "../../model/index.ts";
import type { ActivityEntry, Contact, Message } from "../../model/index.ts";
import { cancelAction, peerLabel, stampLabel } from "../../model/index.ts";
import { timeLabel } from "../../ui/time.ts";
import { OwnRow, PeerRow, PlainRow } from "./Rows.tsx";
import { Scroller } from "./Scroller.tsx";
import type { Sessions } from "./types.ts";

export interface HistoryProps {
  /** 当前打开的历史、联系人目录和排队操作。模型原地更新，由上层在变更后重新绘制。 */
  sessions: Pick<Sessions, "chat" | "contacts" | "cancellations" | "interrupts" | "activity" | "interruptTarget" |
    "sendNow" | "cancel" | "earlier">;
  item: Contact;
  online: boolean;
  /** 版式名，交给滚动区域在切换时恢复阅读位置。 */
  layout: string;
  /** 读者最近一次展开的处理经过。它所在的原消息留在视口内期间，历史不跟到底。提交新消息时由输入区清空。 */
  reveal: RefObject<ActivityEntry | undefined>;
}

/** 模型还没有打开这位联系人的历史时的占位。 */
const idle = {};

// 完整会话视图的历史：本人与对方的往来、其他会话之间的收发、流式预览。
// 消息按 seq 排序、按消息编号成行，一条正式消息只显示一次。预览不是正式消息，没有 data-id。
export function History({ sessions, item, online, layout, reveal }: HistoryProps): ReactElement {
  const scroller = useRef<Scroller>(null);
  // 历史只取与所选联系人一致的那一段。模型尚未对齐时显示读取中，不显示别人的往来。
  const opened = sessions.chat;
  const chat = opened && opened.id === item.contact_id ? opened : null;
  const names = new Map(Array.from(sessions.contacts.values(), (one): [string, string] => [one.session_id, one.name]));

  const toggle = (message: Message): void => {
    sessions.activity.toggle(message);
    reveal.current = sessions.activity.get(message);
  };
  const refresh = (message: Message): void => {
    void sessions.activity.refresh(message);
  };
  // 取消和立即发送都交回按钮绑定的那个消息对象。模型只认当前消息表里的同一个对象，
  // 立即发送还要求被打断的请求号仍与按下时一致，否则不提交。
  const cancel = (message: Message): void => {
    void sessions.cancel(message);
  };
  const sendNow = (message: Message, running: string): void => {
    void sessions.sendNow(message, running);
  };
  const hold = (): void => scroller.current?.hold();
  const fold = useCallback((): void => scroller.current?.settle(), []);
  const earlier = (): void => {
    if (!chat) return;
    void sessions.earlier();
    // 读取确实开始了才记位置，读完后回到这里。
    if (chat.loading) scroller.current?.keep();
  };
  const revealed = (): string | undefined => {
    const target = reveal.current;
    if (!target || !chat) return undefined;
    return sessions.activity.get(chat.messages.get(target.id)) === target ? target.id : undefined;
  };
  const released = (): void => {
    reveal.current = undefined;
  };

  const rows: ReactElement[] = [];
  if (chat) {
    const { messages, previews } = chat;
    if (chat.before || chat.error) {
      rows.push(
        <button key="earlier" type="button" id="earlier" className="earlier" disabled={!!chat.loading || !online}
          onClick={earlier}>
          {chat.error ? `${hint(chat.error)} · 重新加载` : "查看更早消息"}
        </button>,
      );
    }
    for (const message of Array.from(messages.values()).sort((a, b) => a.seq - b.seq)) {
      const key = `m:${message.id}`;
      const { peer } = message;
      if (peer) {
        const name = names.get(peer.direction === "outgoing" ? peer.to : peer.from) ?? "未知联系人";
        rows.push(<PeerRow key={key} message={message} peer={peer} name={name} stamp={`${peerLabel(message, messages)} · ${timeLabel(message.created_at)}`}
          onFold={fold} />);
        continue;
      }
      // 只有本人原消息带请求号，才有处理经过和排队操作。
      const request = originalRequest(message);
      const label = stampLabel(sessions, message, request);
      const stamp = (label ? `${label}  ` : "") + timeLabel(message.created_at);
      if (request === undefined) rows.push(<PlainRow key={key} message={message} stamp={stamp} />);
      else {
        rows.push(<OwnRow key={key} message={message} stamp={stamp} running={sessions.interruptTarget(message)}
          cancel={cancelAction(sessions, message, request, online)} entry={sessions.activity.get(message)}
          online={online} names={names} onToggle={toggle} onRefresh={refresh} onCancel={cancel}
          onSendNow={sendNow} onHold={hold} />);
      }
      // 流式预览跟在它所回复的原消息之后，正式回复到达后由模型撤下。
      const preview = previews.get(message.id);
      if (preview !== undefined) {
        rows.push(
          <article key={`p:${message.id}`} className="progress">
            <small>正在回复…</small>
            <div>{preview}</div>
          </article>,
        );
      }
    }
  }
  if (!rows.length) rows.push(<p key="empty">{!chat || chat.loading ? "正在加载…" : "暂无消息"}</p>);

  return (
    <Scroller ref={scroller} id={item.contact_id} scope={chat ?? idle} loading={!!chat?.loading} layout={layout}
      revealed={revealed} onReleased={released}>
      {rows}
    </Scroller>
  );
}
