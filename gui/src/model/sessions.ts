import type { Contact, Cursor, DesktopApi, Message, OrganizationNode, ProductFrame, Profile, Turn } from "../desktop/contract.ts";
import { createActivity, originalRequest } from "./activity.ts";
import type { Activity } from "./activity.ts";
import { failureCode } from "./failure.ts";

// 窗口只缓存列表和当前打开的一段历史。正式消息、权限、执行进度都来自产品服务。
const terminal: readonly string[] = ["stored_only", "completed", "unknown", "failed", "replied"];
const steps: readonly string[] = ["sending", "unconfirmed", "stored", "queued", "running", "reply_pending", ...terminal];
const finished = (turn: Turn | undefined): boolean => !!turn && terminal.includes(turn.status);
const noPreview = (turn: Turn | undefined): boolean => !!turn && (turn.publisher === "agent" ||
  turn.status === "queued" || turn.status === "reply_pending" || finished(turn));

// 补收的事件可能早于历史快照。同一原消息只采用更靠后的进度。
export function later(previous: Turn | undefined, next: Turn): Turn;
export function later(previous: Turn, next: Turn | undefined): Turn;
export function later(previous: Turn | undefined, next: Turn | undefined): Turn | undefined;
export function later(previous: Turn | undefined, next: Turn | undefined): Turn | undefined {
  if (!previous || !next) return next ?? previous;
  if (previous.status === next.status && previous.reply_id && !next.reply_id) return previous;
  return steps.indexOf(next.status) < steps.indexOf(previous.status) ? previous : next;
}

export type Connection = "connecting" | "online" | "offline";
export type ManageAction = "star" | "join" | "start" | "stop";

/** 每个联系人一份草稿。request 生成后，未确认的重试沿用原号和原保存方式。改正文须换新草稿对象。 */
export interface Draft {
  content: string;
  request?: string;
  sending?: boolean;
  error?: string;
  unconfirmed?: boolean;
  deliveryOnly?: boolean;
}

/** 一次立即发送。固定点击时的排队请求号和被打断请求号。 */
export interface Interrupt {
  readonly request: string;
  readonly running: string;
  accepted?: boolean;
  observed?: boolean;
  error?: string;
}

/** 一次取消。受理不等于已停止，结果以原请求的回执为准。 */
export interface Cancellation {
  readonly message: string;
  readonly conversation: string;
  accepted?: boolean;
  error?: string | undefined;
}

/** 当前打开的一段历史。每次打开都重新建表，旧对象上的迟到结果一律丢弃。 */
export interface Chat {
  readonly id: string;
  readonly conversation: string | undefined;
  readonly messages: Map<string, Message>;
  /** 流式预览按原消息编号存放，不是正式消息。 */
  readonly previews: Map<string, string>;
  /** 历史页返回前先到的回执。 */
  readonly progress: Map<string, Turn>;
  loading?: boolean;
  error?: string;
  /** 翻页游标，和事件游标分开。 */
  before?: Cursor | null | undefined;
}

export interface SessionsData {
  readonly contacts: Map<string, Contact>;
  /** 个人最近对话，不含其他会话之间的往来。 */
  readonly recent: Map<string, Message>;
  readonly drafts: Map<string, Draft>;
  readonly busy: Set<string>;
  readonly interrupts: Map<string, Interrupt>;
  profiles: Profile[];
  /** 后台配置的组织部门。没有组织或平铺时为空。随联系人一起重新读取。 */
  nodes: OrganizationNode[];
  chat: Chat | null;
  connection: Connection;
  error: string;
}

export interface Sessions extends SessionsData {
  readonly activity: Activity;
  readonly cancellations: Map<string, Cancellation>;
  /** 每个窗口只调用一次。断线后由模型自行按已处理的游标重连。 */
  connect(): void;
  manage(action: ManageAction, item: Contact): Promise<string | undefined>;
  send(id: string, deliveryOnly?: boolean): Promise<void>;
  /** 可立即发送时返回将被打断的请求号。须传入当前消息表里的同一个对象。 */
  interruptTarget(message: Message): string | null;
  sendNow(message: Message, running: string | null): Promise<void>;
  cancel(message: Message): Promise<void>;
  checkContact(id: string, valid?: () => boolean): Promise<boolean>;
  select(id: string | null): Promise<void> | undefined;
  earlier(): Promise<void>;
  create(instance: string, title: string, request: string, workspace?: string, join?: boolean): Promise<string>;
  acceptRecovery(turn: Turn): void;
  dispose(): void;
}

type Located = Pick<Turn, "contact_id" | "conversation_id">;
type SendArguments = Parameters<DesktopApi["send"]>;

export function createSessions(api: DesktopApi, changed: () => void,
    observeTurn: (turn: Turn) => void = () => {}): Sessions {
  const contacts = new Map<string, Contact>();
  const recent = new Map<string, Message>();
  const drafts = new Map<string, Draft>();
  const busy = new Set<string>();
  const interrupts = new Map<string, Interrupt>();
  const cancellations = new Map<string, Cancellation>();
  const data: SessionsData = {
    contacts, recent, drafts, busy, interrupts, profiles: [], nodes: [], chat: null, connection: "connecting", error: "",
  };
  const activity = createActivity(api, data, changed);
  let sessionCursor: Cursor | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function contact(item: Contact): void {
    contacts.set(item.contact_id, item);
    settleInterrupt(item.contact_id);
  }

  function confirmed(turn: Turn): void {
    const cancel = cancellations.get(turn.request_id);
    if (cancel && cancel.message === turn.message_id && cancel.conversation === turn.conversation_id &&
        (finished(turn) || turn.status === "reply_pending")) cancellations.delete(turn.request_id);
    settleInterrupt(turn.contact_id, turn);
    const draft = drafts.get(turn.contact_id);
    if (!draft || draft.request !== turn.request_id) return;
    if (turn.stored) drafts.delete(turn.contact_id);
    else if (turn.status === "unconfirmed" || turn.status === "failed") {
      draft.error = turn.error || turn.status;
      draft.unconfirmed = turn.status === "unconfirmed";
    }
  }

  // 属于当前打开的对话时返回它。联系人和对话编号都要一致。
  function viewing(item: Located): Chat | null {
    const chat = data.chat;
    return chat && chat.id === item.contact_id && chat.conversation === item.conversation_id ? chat : null;
  }
  const current = (item: Located): boolean => !!viewing(item);

  // 每次打开会话都重新建表。历史、推送在同一 conversation_id 内按 id 合并。
  function merge(chat: Chat, message: Message): void {
    const { id, peer, reply_to } = message;
    if (peer) {
      chat.messages.set(id, message);
      return;
    }
    const turn = later(later(chat.messages.get(id)?.turn, message.turn), chat.progress.get(id));
    chat.messages.set(id, turn ? { ...message, turn } : message);
    if (turn) confirmed(turn);
    if (noPreview(turn)) chat.previews.delete(id);
    if (reply_to) chat.previews.delete(reply_to);
  }

  function updateTurn(turn: Turn): void {
    confirmed(turn);
    const chat = viewing(turn);
    if (!chat) return;
    const id = turn.message_id;
    const original = chat.messages.get(id);
    let latest = turn;
    if (original?.mine) {
      latest = later(original.turn, turn);
      if (latest !== original.turn) chat.messages.set(id, { ...original, turn: latest });
    } else if (!original && chat.loading) {
      chat.progress.set(id, later(chat.progress.get(id), turn));
    }
    if (noPreview(latest)) chat.previews.delete(id);
  }

  function receive(frame: ProductFrame): void {
    if (frame.type === "contact") contact(frame.contact);
    if (frame.type === "message" || frame.type === "peer_message") {
      const m = frame.message;
      if (frame.type === "message" && !m.peer) {
        if (m.turn && !current(m)) confirmed(m.turn);
        if ((recent.get(m.contact_id)?.seq ?? -1) < m.seq) recent.set(m.contact_id, m);
      }
      const chat = viewing(m);
      if (chat) merge(chat, m);
    }
    if (frame.type === "turn") {
      updateTurn(frame.turn);
      observeTurn(frame.turn);
    }
    if (frame.type === "message" && frame.message.turn && originalRequest(frame.message)) {
      observeTurn(frame.message.turn);
    }
    activity.receive(frame);
    if (frame.type !== "preview") return;
    const chat = viewing(frame);
    if (!chat) return;
    const { messages, progress, previews } = chat;
    const original = messages.get(frame.message_id);
    if (original?.peer || contacts.get(frame.contact_id)?.publisher === "agent" ||
        noPreview(original?.turn ?? progress.get(frame.message_id))) return;
    const prior = frame.mode === "append" ? previews.get(frame.message_id) ?? "" : "";
    previews.set(frame.message_id, prior + frame.text);
  }

  async function load(chat: Chat | null): Promise<void> {
    if (!chat || chat.loading) return;
    chat.loading = true;
    chat.error = "";
    changed();
    try {
      const page = await api.history(chat.id, chat.before);
      if (closed || data.chat !== chat) return;
      if (!current(page) || !page.messages.every(current)) throw new Error("history_mismatch");
      for (const m of page.messages) merge(chat, m);
      chat.before = page.next_cursor;
      activity.restore();
    } catch (error) {
      chat.error = failureCode(error);
      if (chat.error === "history_mismatch") {
        chat.messages.clear();
        if (data.chat === chat) activity.invalidate();
      }
    } finally {
      chat.loading = false;
      chat.progress.clear();
      if (data.chat === chat) changed();
    }
  }

  function open(id: string | null): Promise<void> {
    activity.invalidate();
    data.chat = id ? {
      id, conversation: contacts.get(id)?.conversation_id,
      messages: new Map(), previews: new Map(), progress: new Map(),
    } : null;
    return load(data.chat);
  }

  async function snapshot(): Promise<void> {
    const index = new Map<string, Message>();
    let cursor: Cursor | null | undefined;
    do {
      const page = await api.recent(cursor);
      for (const { contact_id, last } of page.conversations) if (!last.peer) index.set(contact_id, last);
      cursor = page.next_cursor;
    } while (cursor);
    const directory = await api.contacts();
    contacts.clear();
    for (const item of directory.contacts) contact(item);
    data.profiles = directory.profiles;
    data.nodes = directory.organization?.nodes ?? [];
    recent.clear();
    index.forEach((last, id) => recent.set(id, last));
    if (data.chat) await open(contacts.has(data.chat.id) ? data.chat.id : null);
  }

  // 只读核对在途请求。断线恢复不重提、不重跑，结果仍走原来的去重和进度合并。
  async function checkPending(): Promise<void> {
    const pending = new Set(cancellations.keys());
    for (const draft of drafts.values()) if (draft.request) pending.add(draft.request);
    for (const op of interrupts.values()) if (!op.error || op.error === "interrupt_unconfirmed") pending.add(op.request);
    for (const m of data.chat?.messages.values() ?? []) {
      const request = originalRequest(m);
      if (request && !finished(m.turn)) pending.add(request);
    }
    for (const request of pending) {
      try { updateTurn(await api.turn(request)); }
      catch (error) {
        const code = failureCode(error);
        if (code !== "not_found") {
          for (const draft of drafts.values()) if (draft.request === request) draft.error = code;
        }
      }
    }
  }

  function offline(error: string): void {
    data.connection = "offline";
    activity.invalidate();
    data.error = error;
    data.chat?.previews.clear();
    changed();
    reconnect = setTimeout(connect, 1500);
  }

  function connect(): void {
    // 先订阅再读快照。串行消费，游标只越过已合入的事件，和翻页游标分开。
    let queue: Promise<void> = Promise.resolve();
    let ended = false;
    api.watch(sessionCursor, frame => {
      queue = queue.then(async () => {
        if (closed || ended) return;
        if (frame.type === "disconnected") {
          ended = true;
          offline(frame.error ?? "disconnected");
          return;
        }
        if (frame.type === "reset" || frame.type === "session_reset") {
          activity.pause();
          await snapshot();
          activity.resume();
          // 在线重置（例如大消息）后不会再发 ready。
          if (data.connection === "online") await checkPending();
        } else if (frame.type === "ready") {
          await checkPending();
          data.connection = "online";
          data.error = "";
          if (data.chat?.error && !data.chat.loading) await load(data.chat);
          activity.restore();
        } else receive(frame);
        if (frame.cursor) sessionCursor = frame.cursor;
        changed();
      }).catch((error: unknown) => {
        ended = true;
        sessionCursor = undefined;
        if (!closed) offline(failureCode(error));
      });
    });
  }

  async function manage(action: ManageAction, item: Contact): Promise<string | undefined> {
    const id = item.contact_id;
    if (closed || data.connection !== "online") return "disconnected";
    if (busy.has(id)) return "session_busy";
    const before = contacts.get(id);
    if (!before || before.session_id !== item.session_id) return "not_found";
    const stale = interrupts.get(id)?.error;
    if (stale && stale !== "interrupt_unconfirmed") interrupts.delete(id);
    busy.add(id);
    data.error = "";
    changed();
    try {
      if (action === "star") await api.star(id, !item.starred);
      else {
        const updated = await api[action](item.session_id);
        // 推送可能先于操作回执，不能把新状态回退到旧的连接或成员快照。
        if (contacts.get(id) === before && updated.contact_id === id && updated.session_id === item.session_id) {
          contact(updated);
        }
      }
    } catch (error) {
      const code = failureCode(error);
      if (action === "star" || action === "join") data.error = code;
      return code;
    } finally {
      busy.delete(id);
      changed();
    }
  }

  // 只保存按钮操作。受理和联系人事件可以先后到达，队列和优先项始终由后台决定。
  function settleInterrupt(id: string, turn?: Turn): void {
    const op = interrupts.get(id);
    if (!op) return;
    const item = contacts.get(id);
    // 目标可能在受理回执返回前被取消。原执行继续占用时也要让其他等待项可选。
    if (item?.interrupting_for === op.request || (turn && turn.request_id === op.request &&
        steps.indexOf(turn.status) > steps.indexOf("queued"))) op.observed = true;
    if (op.accepted && (op.observed || !item || item.running_request_id !== op.running || !item.can_queue) ||
        op.observed && op.error === "interrupt_unconfirmed") interrupts.delete(id);
  }

  function interruptTarget(message: Message): string | null {
    const { turn, contact_id: id } = message;
    const chat = viewing(message);
    if (!originalRequest(message) || !turn || turn.status !== "queued" || turn.stored !== true || !chat ||
        chat.messages.get(message.id) !== message) return null;
    const item = contacts.get(id);
    const op = interrupts.get(id);
    const cancel = cancellations.get(turn.request_id);
    if (cancel && !cancel.error) return null;
    if (closed || data.connection !== "online" || !api.sendNow || (op && !op.error && !op.observed) ||
        !item || item.can_queue !== true || item.conversation_id !== message.conversation_id ||
        item.interrupting_for !== null) return null;
    const running = item.running_request_id;
    return typeof running === "string" && running && running !== turn.request_id ? running : null;
  }

  async function refreshContact(id: string, valid: () => boolean = () => true): Promise<boolean> {
    const before = contacts.get(id);
    const directory = await api.contacts();
    if (!valid() || contacts.get(id) !== before) return false; // 查询期间已经收到更新
    const item = directory.contacts.find(c => c.contact_id === id);
    if (item && before && (item.session_id !== before.session_id || item.conversation_id !== before.conversation_id)) return false;
    if (item) contact(item);
    else contacts.delete(id);
    return !!item;
  }

  async function checkContact(id: string, valid?: () => boolean): Promise<boolean> {
    const chat = data.chat;
    const still = (): boolean => chat?.id === id && data.chat === chat && data.connection === "online" &&
      !closed && (!valid || valid());
    if (!still()) return false;
    const applied = await refreshContact(id, still);
    if (still()) changed();
    return applied && still();
  }

  async function sendNow(message: Message, running: string | null): Promise<void> {
    const request = originalRequest(message);
    if (!running || !request || interruptTarget(message) !== running) return;
    const id = message.contact_id;
    const op: Interrupt = { request, running };
    interrupts.set(id, op);
    data.error = "";
    changed();
    try {
      const result = await api.sendNow(op.request, running);
      if (interrupts.get(id) !== op) return;
      if (result?.requested !== true) throw new Error("interrupt_unavailable");
      op.accepted = true;
    } catch (error) {
      if (interrupts.get(id) !== op) return;
      // 只读核对，不以新请求号补打断。回执仍走原来的去重和进度合并。
      const check = async (target: string): Promise<void> => updateTurn(await api.turn(target));
      await Promise.allSettled([refreshContact(id), check(op.request), check(running)]);
      const code = failureCode(error);
      op.error = code === "disconnected" ? "interrupt_unconfirmed" : code;
    } finally {
      if (interrupts.get(id) === op) {
        settleInterrupt(id);
        changed();
      }
    }
  }

  // 取消的对象始终是原请求。受理和执行结束分开记录，重连只复核原回执。
  async function cancel(message: Message): Promise<void> {
    const request = originalRequest(message);
    const chat = viewing(message);
    const { turn } = message;
    if (!request || !turn || closed || data.connection !== "online" || !chat ||
        chat.messages.get(message.id) !== message || turn.stored !== true ||
        (turn.status !== "queued" && turn.status !== "running")) return;
    const prior = cancellations.get(request);
    if (prior && !prior.error) return;
    const op: Cancellation = { message: message.id, conversation: message.conversation_id };
    cancellations.set(request, op);
    changed();
    let failure: string | undefined;
    try {
      op.accepted = (await api.cancel(request))?.requested === true;
      if (!op.accepted) failure = "cancel_rejected";
    } catch (error) {
      const code = failureCode(error);
      failure = code === "disconnected" ? "cancel_unconfirmed" : code;
    }
    if (closed) return;
    changed();
    const check = async (): Promise<void> => {
      const reply = await api.turn(request);
      if (closed || reply.request_id !== request || reply.message_id !== message.id ||
          reply.contact_id !== message.contact_id || reply.conversation_id !== message.conversation_id) return;
      updateTurn(reply);
      activity.receive({ type: "turn", turn: reply });
    };
    await Promise.allSettled([check(), refreshContact(message.contact_id)]);
    if (cancellations.get(request) === op) op.error = failure;
    changed();
  }

  async function send(id: string, deliveryOnly = false): Promise<void> {
    const draft = drafts.get(id);
    const item = contacts.get(id);
    if (data.connection !== "online" || item?.can_send !== true || !draft?.content.trim() || draft.sending) return;
    // 后台负责按需准备。重试不能把普通发送降为仅保存，也不能把仅保存升级为执行。
    if (draft.deliveryOnly === false && deliveryOnly) return;
    draft.deliveryOnly ??= deliveryOnly;
    // 自主发布的 can_send 已含去程权限。代答方式的仅保存须有独立投递依据。
    if (draft.deliveryOnly && !(item.user_delivery_allowed ?? (item.publisher === "agent"))) {
      draft.error = "delivery_unsupported";
      changed();
      return;
    }
    const request = draft.request ??= crypto.randomUUID();
    draft.sending = true;
    draft.error = "";
    changed();
    try {
      const args: SendArguments = [id, request, draft.content];
      if (draft.deliveryOnly) args.push(true);
      updateTurn(await api.send(...args));
    } catch (error) {
      const code = failureCode(error);
      draft.error = code;
      draft.unconfirmed = code === "disconnected" || code === "unconfirmed";
    } finally {
      draft.sending = false;
      changed();
    }
  }

  return Object.assign(data, {
    connect, manage, send, interruptTarget, sendNow, activity, cancel, cancellations,
    checkContact,
    select(id: string | null): Promise<void> | undefined {
      if (id === (data.chat?.id ?? null)) return undefined;
      const result = open(id);
      const item = id ? contacts.get(id) : undefined;
      if (id && item && ([item.blocked, item.execution_blocked].some(code => code?.startsWith("workspace_")) ||
          (!item.joined && item.can_join === false))) {
        checkContact(id).catch(() => {}); // 读取失败保留原阻断，详情可再次核验。
      }
      return result;
    },
    earlier(): Promise<void> { return load(data.chat); },
    async create(instance: string, title: string, request: string, workspace?: string, join = false): Promise<string> {
      const item = await api.create(instance, title, request, workspace);
      if (!contacts.has(item.contact_id)) contact(item);
      // 创建和加入分别确认，后者失败也要打开已创建的会话，不重提创建。
      if (join && !item.joined && !contacts.get(item.contact_id)?.joined) {
        data.error = item.can_join === true ? await manage("join", item) ?? "" : "join_unavailable";
      }
      return item.contact_id;
    },
    acceptRecovery(turn: Turn): void {
      if (!current(turn) || closed || data.connection !== "online") return;
      updateTurn(turn);
      activity.receive({ type: "turn", turn });
      changed();
    },
    dispose(): void {
      closed = true;
      clearTimeout(reconnect);
      activity.dispose();
    },
  });
}
