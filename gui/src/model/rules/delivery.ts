import type { Contact } from "../../desktop/contract.ts";
import { deliveryHint, hint, queueHint } from "../labels.ts";
import type { Draft } from "../sessions.ts";

/** 输入区此刻显示的内容，也是按钮和回车提交时采用的保存方式。 */
export interface SendPlan {
  draftDisabled: boolean;
  placeholder: string;
  /** 原稿的发送结果未确认。提交改为核对原请求，不再发送。 */
  uncertain: boolean;
  /** 本次提交只保存、不执行。与按钮上的“仅保存”同时成立。 */
  deliveryOnly: boolean;
  status: string;
  /** 状态行是提醒而不是错误。 */
  warning: boolean;
  label: string;
  submitDisabled: boolean;
}

const present = (part: string | null | undefined): part is string => !!part;

// 发送判断只读联系人的实时字段和这位联系人的草稿。后台仍负责检查权限和执行条件，回执以后台为准。
// 仅保存跟随 deliveryHint；只有 queueHint 非空（允许排队且默认排队）时才预告“发送后排队”。
// 能否提交看 can_send，待机准备由后台在收到普通发送后处理。
export function sendPlan(item: Contact, draft: Draft | undefined, online: boolean): SendPlan {
  const blank = !(draft?.content ?? "").trim();
  const sending = !!draft?.sending;
  // 忙碌时仍可写下一条草稿，运行状态由标题提供。
  const draftDisabled = !online || (!item.can_send && item.blocked !== "session_busy" && !item.preparing);
  const placeholder = !online ? "后台未连接" : draftDisabled ? hint(item.blocked) ?? "" : "输入消息，Shift + Enter 换行";

  const saveOnly = online ? deliveryHint(item, draft?.deliveryOnly) : "";
  const uncertain = !!draft?.request && !!draft.unconfirmed;
  const queued = online ? queueHint(item) : "";
  const conflict = !!saveOnly && draft?.deliveryOnly === false;
  const note = conflict ? "当前只能保存，原请求需等可执行时再重试" : saveOnly || queued;

  return {
    draftDisabled,
    placeholder,
    uncertain,
    deliveryOnly: !!saveOnly && !conflict,
    status: [hint(draft?.error), uncertain ? "先核对原请求，修改正文将视为新消息" : note].filter(present).join(" · "),
    warning: !!note && !draft?.error,
    label: uncertain ? "核对原请求" : saveOnly && !conflict ? "仅保存" : draft?.request && !sending ? "重试" : "发送",
    submitDisabled: uncertain ? !online || sending : draftDisabled || blank || !item.can_send || sending || conflict,
  };
}
