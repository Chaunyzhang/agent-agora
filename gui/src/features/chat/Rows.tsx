import { memo } from "react";
import type { ReactElement } from "react";
import type { ActivityEntry, Message, PeerLink } from "../../model/index.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import type { CancelAction } from "../../model/index.ts";

// 历史里的每一行都是 article[data-id]，按消息编号复用。
// 状态推送和流式预览到达时原有的行不重建，展开的折叠、选中的文字和焦点都留在原处。

const side = (message: Message): string | undefined => (message.mine ? "mine" : undefined);
const repliedTo = (message: Message): string | undefined => message.reply_to || undefined;

export interface PlainRowProps {
  message: Message;
  /** 时间行的文字，由调用方按当前回执算好。 */
  stamp: string;
}

// 对方的回复、对方主动发来的消息，以及不能作为查询入口的本人消息。
export const PlainRow = memo(function PlainRow({ message, stamp }: PlainRowProps): ReactElement {
  return (
    <article className={side(message)} data-id={message.id} data-reply-to={repliedTo(message)}>
      <time>{stamp}</time>
      <div>{message.content}</div>
    </article>
  );
});

export interface PeerRowProps {
  message: Message;
  peer: PeerLink;
  /** 往来另一方的联系人名称。 */
  name: string;
  stamp: string;
  /** 读者展开或收起了发件正文。须是稳定的函数，行才能在内容不变时跳过重绘。 */
  onFold: () => void;
}

// 其他会话之间的往来。收到的直接显示，发出的折叠在“发给某人”下。
// 折叠不受状态控制，展开与否只存在于元素上：同一对话里一直保留，换了对话或重新读取后回到收起。
export const PeerRow = memo(function PeerRow({ message, peer, name, stamp, onFold }: PeerRowProps): ReactElement {
  const outgoing = peer.direction === "outgoing";
  return (
    <article className={side(message)} data-id={message.id} data-reply-to={repliedTo(message)}
      data-direction={peer.direction}>
      {outgoing ? (
        <>
          <time>{stamp}</time>
          <details onToggle={onFold}>
            <summary>{`发给 ${name}`}</summary>
            <div>{message.content}</div>
          </details>
        </>
      ) : (
        <>
          <time>{`来自 ${name} · ${stamp}`}</time>
          <div>{message.content}</div>
        </>
      )}
    </article>
  );
});

// 取消和立即发送绑定的是按下时的那个消息对象和被打断的请求。
// 回执更新会换成新的消息对象，可打断的请求变化会换请求号，两者任一变化都换一个新按钮：
// 按住旧按钮期间目标变了，松开时旧按钮已不在页面里，点击不会落到新目标上。
// 只有流式预览在变时按钮保持原样，按下和松开仍是同一个按钮。
const issued = new WeakMap<Message, number>();
let count = 0;
function identity(message: Message): number {
  let value = issued.get(message);
  if (value === undefined) {
    count += 1;
    value = count;
    issued.set(message, value);
  }
  return value;
}

export interface OwnRowProps {
  /** 当前消息表里的对象。操作都以它为准，模型会拒绝过期的对象。 */
  message: Message;
  stamp: string;
  /** 可立即发送时，将被打断的请求号。 */
  running: string | null;
  cancel: CancelAction | null;
  /** 处理经过已展开时的读取状态。 */
  entry: ActivityEntry | undefined;
  online: boolean;
  names: ReadonlyMap<string, string>;
  onToggle: (message: Message) => void;
  onRefresh: (message: Message) => void;
  onCancel: (message: Message) => void;
  onSendNow: (message: Message, running: string) => void;
  /** 按下取消或立即发送时调用，按住期间历史不再跟随和挪动。 */
  onHold: () => void;
}

// 本人原消息：处理经过入口、回执、排队与执行中的操作、正文，以及展开后的处理经过。
export function OwnRow({
  message, stamp, running, cancel, entry, online, names, onToggle, onRefresh, onCancel, onSendNow, onHold,
}: OwnRowProps): ReactElement {
  const bound = identity(message);
  return (
    <article className={side(message)} data-id={message.id} data-reply-to={repliedTo(message)}>
      <span className="receipt">
        <button type="button" className="activity-toggle" aria-expanded={entry !== undefined}
          onClick={() => onToggle(message)}>
          处理经过
        </button>
        <time>{stamp}</time>
        {cancel ? (
          <button key={`cancel:${bound}`} type="button" className="cancel-turn" disabled={cancel.disabled}
            onPointerDown={onHold} onClick={() => onCancel(message)}>
            {cancel.label}
          </button>
        ) : null}
        {running !== null ? (
          <button key={`now:${bound}:${running}`} type="button" className="send-now"
            title="打断当前请求，优先执行这条消息" onPointerDown={onHold} onClick={() => onSendNow(message, running)}>
            立即发送
          </button>
        ) : null}
      </span>
      <div>{message.content}</div>
      {entry ? (
        <ActivityPanel entry={entry} message={message} names={names} online={online} onRefresh={onRefresh} />
      ) : null}
    </article>
  );
}
