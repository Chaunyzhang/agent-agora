import type { Contact, DesktopApi, Message, ProductFrame, RequestActivity } from "../desktop/contract.ts";
import { failureCode } from "./failure.ts";

// 只有本人原消息能作为查询入口。不能用同伴消息、回复或执行编号代查。
export function originalRequest(message: Message | null | undefined): string | undefined {
  if (!message) return undefined;
  const { turn } = message;
  if (message.mine === true && !message.peer && turn && turn.message_id === message.id &&
      turn.contact_id === message.contact_id && turn.conversation_id === message.conversation_id &&
      typeof turn.request_id === "string" && turn.request_id) return turn.request_id;
  return undefined;
}

/** 一条已展开原消息的读取状态。读取中 value 和 error 都为空。 */
export interface ActivityEntry {
  readonly id: string;
  readonly conversation: string;
  loading?: boolean;
  again?: boolean;
  value?: RequestActivity | undefined;
  error?: string | undefined;
}

/** 处理经过只读取会话模型的这几项，不反向依赖会话模块。 */
export interface ActivityScope {
  readonly chat: {
    readonly id: string;
    readonly conversation: string | undefined;
    readonly messages: ReadonlyMap<string, Message>;
  } | null;
  readonly connection: string;
  readonly contacts: ReadonlyMap<string, Contact>;
}

export interface Activity {
  /** 这条原消息在当前视图已展开时返回读取状态。须传入当前消息表里的同一个对象。 */
  get(message: Message | undefined): ActivityEntry | undefined;
  toggle(message: Message): void;
  /** 只读查询，不会触发重新执行。 */
  refresh(message: Message | undefined): Promise<void>;
  invalidate(): void;
  restore(): void;
  receive(frame: ProductFrame): void;
  dispose(): void;
  pause(): void;
  resume(): void;
}

export function createActivity(api: Pick<DesktopApi, "requestActivity">, data: ActivityScope,
    changed: () => void): Activity {
  // 跨会话仅记住哪些原消息展开过。读取结果和在途查询只属于本次打开的视图。
  const expanded = new Map<string, ActivityEntry>();
  let paused = false;

  function current(message: Message | undefined): string | undefined {
    const chat = data.chat;
    if (message && chat && chat.messages.get(message.id) === message && message.contact_id === chat.id &&
        message.conversation_id === chat.conversation) return originalRequest(message);
    return undefined;
  }

  function get(message: Message | undefined): ActivityEntry | undefined {
    const request = current(message);
    const entry = request ? expanded.get(request) : undefined;
    if (message && entry && entry.id === message.id && entry.conversation === message.conversation_id) return entry;
    return undefined;
  }

  async function refresh(message: Message | undefined): Promise<void> {
    const entry = get(message);
    const request = originalRequest(message);
    if (!message || !entry || !request || paused || data.connection !== "online") return;
    if (entry.loading) {
      entry.again = true;
      return;
    }
    entry.loading = true;
    changed();
    let value: RequestActivity | undefined;
    let error: string | undefined;
    try {
      const result = await api.requestActivity(request);
      const session = data.contacts.get(message.contact_id)?.session_id;
      if (result?.request_id !== request || !Array.isArray(result.attempts) ||
          (result.root_run && result.root_run.session_id !== session)) throw new Error("unavailable");
      value = result;
    } catch (cause) {
      error = failureCode(cause);
    }
    // 同一条原消息可能已更新回执。收起、切换、重置则连同旧读取一起作废。
    const latest = data.chat?.messages.get(entry.id);
    if (get(latest) !== entry) return;
    entry.loading = false;
    if (entry.again && value) {
      entry.again = false;
      return refresh(latest);
    }
    entry.again = false;
    entry.value = value;
    entry.error = error;
    changed();
  }

  function toggle(message: Message): void {
    const request = current(message);
    if (!request) return;
    if (get(message)) expanded.delete(request);
    else {
      expanded.set(request, { id: message.id, conversation: message.conversation_id });
      void refresh(message);
    }
    changed();
  }

  function invalidate(): void {
    for (const [request, { id, conversation }] of expanded) expanded.set(request, { id, conversation });
  }

  function restore(): void {
    for (const entry of expanded.values()) {
      const chat = data.chat;
      if (chat && entry.conversation === chat.conversation && !entry.loading && !entry.value && !entry.error) {
        void refresh(chat.messages.get(entry.id));
      }
    }
  }

  function receive(frame: ProductFrame): void {
    if (!expanded.size || (frame.type !== "turn" && frame.type !== "message" && frame.type !== "peer_message")) return;
    for (const [request, entry] of expanded) {
      const chat = data.chat;
      if (!chat) return;
      if (entry.conversation !== chat.conversation) continue;
      if (frame.type === "turn") {
        const { turn } = frame;
        if (turn.request_id !== request || turn.message_id !== entry.id ||
            turn.conversation_id !== entry.conversation) continue;
      } else {
        const { message } = frame;
        if (message.mine) {
          if (message.id !== entry.id) continue;
        } else if (message.conversation_id !== entry.conversation) {
          // 后续接力也可能发生在两个其他联系人之间。
          const peer = data.contacts.get(message.contact_id)?.session_id;
          if (!peer || !entry.value?.attempts.some(a => a.to === peer || a.from === peer)) continue;
        }
      }
      void refresh(chat.messages.get(entry.id));
    }
  }

  return {
    get, toggle, refresh, invalidate, restore, receive,
    dispose() { expanded.clear(); },
    pause() { paused = true; invalidate(); changed(); },
    resume() {
      paused = false;
      const visible = new Set(Array.from(data.contacts.values(), c => c.conversation_id));
      for (const [key, item] of expanded) if (!visible.has(item.conversation)) expanded.delete(key);
      restore();
    },
  };
}
