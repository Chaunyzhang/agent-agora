import { useLayoutEffect, useReducer, useRef } from "react";
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import type { Contact } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { sendPlan } from "../../model/index.ts";
import type { Sessions } from "./types.ts";

export interface ComposerProps {
  /** 每位联系人一份草稿，连同请求号和保存方式都在模型里。这里只管输入交互。 */
  sessions: Pick<Sessions, "drafts" | "connection" | "send">;
  item: Contact;
  online: boolean;
  /** 原稿的发送结果未确认时，提交改为按原请求号核对。 */
  onRecovery: (request?: string) => void;
  /** 即将提交一条消息。历史据此恢复跟随。 */
  onSubmitting: () => void;
}

// 输入区：草稿、发送提示和统一提交入口。
//
// 文本框不受状态控制，正文以元素上的值为准，每次输入写回模型里这位联系人的草稿。
// 只有模型里的草稿与元素不一致时才改写元素（发送成功后清空、换回另一份草稿），
// 输入法组字、选区和光标在重绘、换外观、换入口时都留在原处。
// 输入、回车和提交直接监听元素：窗口检查会先写 value 再派发不冒泡的 input，页面根上的事件委托收不到。
export function Composer({ sessions, item, online, onRecovery, onSubmitting }: ComposerProps): ReactElement {
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [, redraw] = useReducer((count: number): number => count + 1, 0);
  const id = item.contact_id;
  const draft = sessions.drafts.get(id);
  const content = draft?.content ?? "";
  const plan = sendPlan(item, draft, online);

  // 点击与回车共用页面上当时显示的保存方式。这里记下的就是最近一次画到页面上的判断。
  const shown = useRef({ plan, draft });
  useLayoutEffect(() => {
    shown.current = { plan, draft };
    const node = field.current;
    if (node && node.value !== content) node.value = content;
  });

  // 改动正文即换一份新草稿：旧请求号、未确认标记和仅保存的选择都不带过来。
  // 按钮和提示随即按新草稿重画，紧接着的提交用的是这一次的判断。
  useElementEvent(field, "input", () => {
    const node = field.current;
    if (!node) return;
    if (node.value) sessions.drafts.set(id, { content: node.value });
    else sessions.drafts.delete(id);
    flushSync(redraw);
  });

  // 输入法组字期间的回车用于确认候选，不提交。Shift + Enter 换行。
  useElementEvent(field, "keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.current?.requestSubmit();
  });

  // 回车和按钮走同一条提交路径，准备、排队和执行都由后台处理。
  useElementEvent(form, "submit", event => {
    event.preventDefault();
    const { plan: current, draft: original } = shown.current;
    if (current.submitDisabled) return;
    if (current.uncertain) {
      // 先核对原请求。修改正文才算新消息，这里不重发。
      if (sessions.connection === "online" && original?.request && !original.sending) onRecovery(original.request);
      return;
    }
    onSubmitting();
    void sessions.send(id, current.deliveryOnly);
    field.current?.focus();
  });

  return (
    // onSubmit 只阻止页面跳转，提交逻辑在上面的元素监听里，两者不会重复发送。
    <form id="composer" className="composer" ref={form} onSubmit={event => event.preventDefault()}>
      <textarea ref={field} id="draft" className="draft" aria-label="消息内容" aria-describedby="presence send-status"
        rows={3} disabled={plan.draftDisabled} placeholder={plan.placeholder} />
      <small id="send-status" className="send-status" role="status" data-warning={plan.warning ? "" : undefined}>
        {plan.status}
      </small>
      <span className="send-actions">
        <button className="primary" type="submit" disabled={plan.submitDisabled}>
          <span id="send-label" className="send-label">{plan.label}</span>
          <Icon name="send" />
        </button>
      </span>
    </form>
  );
}
