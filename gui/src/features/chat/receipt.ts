import { hint, turnLabel } from "../../model/index.ts";
import type { Message } from "../../model/index.ts";
import { timeLabel } from "../../ui/time.ts";
import type { Sessions } from "./types.ts";

type ReceiptSource = Pick<Sessions, "cancellations" | "interrupts" | "contacts">;

// 一条消息时间行上的文字：回执、取消与打断的进度、时刻。
// request 是本人原消息的请求号，其他消息没有。取消和打断只说到“已受理”，结果以后续回执为准。
export function stampText(sessions: ReceiptSource, message: Message, request: string | undefined): string {
  const { turn, contact_id: id } = message;
  let label = turnLabel(turn);
  const cancellation = request === undefined ? undefined : sessions.cancellations.get(request);
  if (cancellation) {
    const action = turn?.status === "queued" ? "取消排队" : "停止处理";
    label = cancellation.error ? `${label} · ${hint(cancellation.error)}` :
      cancellation.accepted ? `${action}请求已受理，结果待核实` : `正在请求${action}…`;
  }
  if (request !== undefined && turn?.status === "queued") {
    const op = sessions.interrupts.get(id);
    if (sessions.contacts.get(id)?.interrupting_for === request) label += " · 打断已受理";
    else if (op?.request === request && !op.error && !op.observed) {
      label += op.accepted ? " · 打断已受理" : " · 正在请求打断…";
    }
  }
  return (label ? `${label}  ` : "") + timeLabel(message.created_at);
}

export interface CancelAction {
  label: string;
  disabled: boolean;
}

// 已保存且仍在排队或执行的原消息才有取消入口。排队时是取消排队，执行中是请求停止，两者文字不同。
// 上一次取消在途或已受理时不可再点，失败后可以重试。
export function cancelAction(sessions: Pick<Sessions, "cancellations">, message: Message, request: string,
    online: boolean): CancelAction | null {
  const { turn } = message;
  if (!turn || turn.stored !== true || (turn.status !== "queued" && turn.status !== "running")) return null;
  const pending = sessions.cancellations.get(request);
  return {
    label: turn.status === "queued" ? "取消排队" : "请求停止本次处理",
    disabled: !online || (!!pending && !pending.error),
  };
}

// 其他会话之间往来的时间行：序号、所回复的消息、时刻。被回复的消息不在已加载的历史里时只说“较早消息”。
export function peerStamp(message: Message, messages: ReadonlyMap<string, Message>): string {
  const { seq, reply_to: replyTo } = message;
  const original = replyTo ? messages.get(replyTo) : undefined;
  const reference = !replyTo ? "" : original ? ` · 回复 #${original.seq}` : " · 回复较早消息";
  return `#${seq}${reference} · ${timeLabel(message.created_at)}`;
}
