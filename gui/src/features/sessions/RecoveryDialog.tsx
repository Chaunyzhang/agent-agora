import { useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { ReactNode, Ref } from "react";
import { failureCode, hint, later, runResult, turnLabel } from "../../model/index.ts";
import type {
  Chat, Contact, Cursor, PendingRequest, RecoveryOperation, SendIntent, Turn,
} from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { pick, selectedValue, settle, useBoard, useLatest, useSelection } from "./shared.ts";
import type { Choice, Operations, Sessions } from "./shared.ts";

const reasons = {
  intent_unavailable: "无法核实原发送意图，不能重交。", publisher_changed: "发布方式已变化，不能重交。",
  id_conflict: "原文不一致或请求编号冲突，未重交。", recovery_conflict: "执行证据冲突，请核实原请求。",
  history_mismatch: "原消息记录不一致，请重新核对。", delivery_unconfirmed: "回复投递待核实，请勿重复提交。",
  offline: "会话未连接", not_receiving: "会话未在收件", session_busy: "会话忙碌，稍后再核对。",
  workspace_revoked: "工作区权限已撤销", workspace_pending: "工作区待确认", workspace_changed: "工作区已变化",
  workspace_unavailable: "工作区不可用", workspace_reconnect_required: "工作区需重新连接",
  disconnected: "连接中断，操作结果待核实。请重新核对，不会自动重交。",
};
const reason = (code: string): string => pick(reasons, code) || hint(code);
const outcomes = { unconfirmed: "未确认", reply_pending: "代答发布未确认", replied: "已回复" };
const intentKeys = ["wake", "queue", "delivery_only", "read_workspace"] as const;

function hasIntent(intent: SendIntent | null | undefined): intent is SendIntent {
  if (!intent) return false;
  const known: SendIntent = intent;
  return intentKeys.every(key => typeof known[key] === "boolean");
}

function describeIntent({ intent, storage_only }: PendingRequest): string {
  if (!hasIntent(intent)) return "无法核实原发送意图";
  if (intent.delivery_only || storage_only === true) return "仅保存，不执行";
  return [intent.wake ? "允许按需准备" : "不主动准备", intent.queue ? "允许排队" : "不排队",
    intent.read_workspace ? "允许本次读取工作区" : "不额外授权读取工作区"].join(" · ");
}

function receipt(entry: PendingRequest): string {
  const { turn, blocked } = entry;
  const stored = turn.stored ? "已保存 #" + turn.seq : "保存未确认";
  const outcome = pick(outcomes, turn.status) || turnLabel(turn) || "待核实";
  return ["请求编号 " + turn.request_id, "原消息 " + stored + " · 请求结果 " + outcome,
    turn.status === "unconfirmed" && "原请求重交范围 " + describeIntent(entry),
    turn.error === "not_started" && "未启动执行。请先核实旧操作的影响，再决定是否另发新请求。",
    blocked && reason(blocked)].filter(Boolean).join("\n");
}

// 发送回执丢失时只知道请求号。联系人和消息编号留空，这份占位不会被当作正式回执合入。
const placeholder = (request: string): Turn =>
  ({ contact_id: "", conversation_id: "", message_id: "", request_id: request, status: "unconfirmed" });

export interface RecoveryHandle {
  /** 带请求号时直接按原号核对，不先读取列表。已打开或条件不符时不重开。 */
  open(request?: string): boolean;
  close(): void;
  /** 事件流里的回执进度。只更新本次核对中已有的请求。 */
  observe(turn: Turn): void;
}

interface Props {
  sessions: Pick<Sessions, "chat" | "connection" | "drafts" | "acceptRecovery">;
  ops: Pick<Operations, "inspect" | "pendingRequests" | "recoverRequest">;
  item: Contact | undefined;
  onClosed: () => void;
  ref?: Ref<RecoveryHandle>;
}

/** 用户已复核、等待二次确认的一次提交。 */
interface Approval {
  readonly request: string;
  readonly retry: "send" | "reply";
  readonly content: string | undefined;
}

/** 一次打开。只保留当前窗口此次核对的回执，关闭或换会话即丢弃。 */
interface Row {
  readonly id: string;
  owner: Contact;
  readonly chat: Chat;
  readonly entries: Map<string, PendingRequest>;
  busy: boolean;
  checked: boolean;
  approval: Approval | null;
  cursor: Cursor | null | undefined;
  inspection: object | null;
}

interface View {
  title: string;
  run: string;
  entries: readonly Choice[];
  selected: string;
  listDisabled: boolean;
  checkDisabled: boolean;
  moreHidden: boolean;
  moreDisabled: boolean;
  receipt: string;
  originalHidden: boolean;
  bodyDisabled: boolean;
  status: string;
  refreshDisabled: boolean;
  reviewLabel: string;
  reviewHidden: boolean;
  reviewDisabled: boolean;
  cancelHidden: boolean;
  confirmLabel: string;
  confirmHidden: boolean;
  confirmDisabled: boolean;
}

const none: readonly Choice[] = [];
const blank: View = {
  title: "待核实请求", run: "", entries: none, selected: "", listDisabled: false, checkDisabled: false,
  moreHidden: true, moreDisabled: false, receipt: "", originalHidden: true, bodyDisabled: true, status: "",
  refreshDisabled: false, reviewLabel: "重交原消息", reviewHidden: true, reviewDisabled: false,
  cancelHidden: true, confirmLabel: "确认重交", confirmHidden: true, confirmDisabled: true,
};

interface Work {
  view: Row | null;
  announced: boolean;
}

// 核对与提交分开。核对不发送消息、不启动执行，重交须先核对、再复核原文、再二次确认。
// 原文输入框不受状态控制，内容只存在于元素上。
export function RecoveryDialog({ sessions, ops, item, onClosed, ref }: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLSelectElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const live = useLatest({ sessions, ops, item, onClosed });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ view: null, announced: true }).current;

  const isOpen = (): boolean => dialog.current?.open === true;
  const visible = (row: Row | null): row is Row => {
    const { sessions: current, item: contact } = live.current;
    return !!row && row === work.view && isOpen() && current.chat === row.chat &&
      contact?.session_id === row.id && current.connection === "online";
  };
  const matches = (row: Row, turn: Turn | undefined): turn is Turn =>
    !!turn && turn.contact_id === row.chat.id && turn.conversation_id === row.chat.conversation &&
    typeof turn.request_id === "string" && !!turn.request_id && !!turn.message_id;

  function draw(note = ""): void {
    const row = work.view;
    if (!row) return;
    const { entries, busy, checked, approval, cursor } = row;
    const entry = entries.get(board.current.selected);
    const retry = checked && entry && entry.blocked === null ? entry.retry : null;
    const send = !!entry && retry === "send" && entry.turn.status === "unconfirmed" && !entry.turn.stored &&
      hasIntent(entry.intent);
    const reply = !!entry && retry === "reply" && entry.turn.status === "reply_pending" && !!entry.turn.stored;
    paint({
      listDisabled: busy || !entries.size || !!approval,
      refreshDisabled: busy,
      moreHidden: !cursor || !!approval,
      moreDisabled: busy,
      checkDisabled: busy || !entry || !!approval,
      receipt: entry ? receipt(entry) : "",
      originalHidden: !send,
      bodyDisabled: !send || busy || !!approval,
      reviewLabel: reply ? "补交原代答" : "重交原消息",
      reviewHidden: !!approval || !(send || reply),
      reviewDisabled: busy || (send && !body.current?.value.trim()),
      cancelHidden: !approval,
      confirmHidden: !approval,
      confirmDisabled: busy || !approval,
      status: note,
    });
  }

  function select(): void {
    const row = work.view;
    if (!row) return;
    row.checked = false;
    row.approval = null;
    const selected = board.current.selected;
    // 输入框里那份未确认的原稿就是原文，核对时带出，不要求用户重新粘贴。
    const draft = live.current.sessions.drafts.get(row.chat.id);
    if (body.current) body.current.value = draft && draft.request === selected ? draft.content : "";
    draw(selected ? "先核对原请求。核对不会发送消息或启动执行。" : "暂无待核实请求。");
  }

  async function refreshRun(row: Row): Promise<void> {
    const inspection = row.inspection = {};
    const info = await live.current.ops.inspect(row.id).catch(() => null);
    if (!visible(row) || row.inspection !== inspection) return;
    const run = info?.last_run;
    paint({ run: !info ? "无法核实执行占用。" : !run ? "暂无执行记录。" :
      run.session_id !== row.id ? "执行记录不一致。" : ["最近执行 · " + runResult(run),
        run.status === "unknown" && run.released_at === null &&
          "未确认停止，保留占用。另建会话不自动复制上下文。建议选择新专用目录，避免旧操作继续影响同一目录。"]
        .filter(Boolean).join("\n") });
  }

  async function load(more = false): Promise<void> {
    const row = work.view;
    if (!row) return;
    row.busy = true;
    row.checked = false;
    row.approval = null;
    if (!more) {
      row.entries.clear();
      row.cursor = null;
      if (body.current) body.current.value = "";
      paint({ entries: none, selected: "", run: "" });
    }
    draw("正在读取…");
    try {
      const [page] = await Promise.all([live.current.ops.pendingRequests(row.id, row.cursor || undefined),
        refreshRun(row)]);
      if (!visible(row)) return;
      if (!page.requests.every(entry => matches(row, entry.turn))) throw new Error("history_mismatch");
      const added: Choice[] = [];
      for (const entry of page.requests) {
        const { request_id: id, status } = entry.turn;
        if (row.entries.has(id)) continue;
        row.entries.set(id, entry);
        added.push({ value: id, label: (status === "reply_pending" ? "代答" : "原消息") + " · " + id });
      }
      if (added.length) {
        // 原先没有选中项时，第一条加入的请求成为选中项。已有的选择不随加载更多而变。
        const entries = [...board.current.entries, ...added];
        const selected = board.current.selected;
        paint({ entries, selected: entries.some(choice => choice.value === selected) ? selected : added[0]?.value ?? "" });
      }
      row.cursor = page.next_cursor;
      row.busy = false;
      if (more) draw("已读取更多请求，请选择并核对。");
      else select();
    } catch (error) {
      if (!visible(row)) return;
      row.busy = false;
      draw("读取失败，请重新读取。" + reason(failureCode(error)));
    }
  }

  // check 只核对。send 和 reply 沿用原请求号，由用户二次确认后发起，断线后不自动重交。
  async function recover(operation: RecoveryOperation, content?: string): Promise<void> {
    const row = work.view;
    const request = board.current.selected;
    const before = row?.entries.get(request);
    const owner = live.current.item;
    if (!visible(row) || row.busy || !before || !owner) return;
    row.inspection = null;
    row.owner = owner;
    row.busy = true;
    row.checked = false;
    row.approval = null;
    draw(operation === "check" ? "正在核对…" : "正在提交，结果待核实…");
    try {
      const entry = await live.current.ops.recoverRequest(row.id, request, operation, content);
      if (!visible(row)) return;
      const turn = entry.turn;
      if (!matches(row, turn) || turn.request_id !== request ||
          (before.turn.message_id && turn.message_id !== before.turn.message_id)) throw new Error("history_mismatch");
      // 核对期间事件流可能已送来更靠后的进度。迟到的回执不得盖过它，也不得据此放行重交。
      const current = row.entries.get(request)?.turn;
      const latest = later(later(current, row.chat.messages.get(turn.message_id)?.turn), turn);
      const fresh = latest === turn && current === before.turn && row.owner === live.current.item;
      row.entries.set(request, fresh ? entry : { turn: latest });
      row.checked = fresh && operation === "check";
      live.current.sessions.acceptRecovery(latest);
      row.busy = false;
      draw(!fresh ? "执行或授权状态已有更新，请重新核对。" :
        operation === "check" ? "已核对原请求，没有重交。" : "已收到回执。以原请求的最新结果为准。");
    } catch (error) {
      if (!visible(row)) return;
      row.busy = false;
      draw(reason(failureCode(error)) + " 请重新核对。");
    }
    if (visible(row)) void refreshRun(row);
  }

  function review(): boolean {
    const row = work.view;
    const state = board.current;
    if (!visible(row) || state.reviewHidden || state.reviewDisabled) return false;
    const entry = row.entries.get(state.selected);
    if (!entry) return false;
    const reply = entry.retry === "reply";
    row.approval = { request: state.selected, retry: reply ? "reply" : "send",
      content: reply ? undefined : body.current?.value };
    paint({ confirmLabel: reply ? "确认补交代答" : "确认重交原消息" });
    draw(reply ? "仅补交已经生成的原代答，不改正文，不重跑模型。" :
      "请确认这是完整原文。将沿用原编号与原意图，" + describeIntent(entry) + "。");
    return true;
  }

  function confirm(): void {
    const row = work.view;
    const approval = row?.approval;
    if (!approval || !visible(row) || approval.request !== board.current.selected ||
        row.owner !== live.current.item) return;
    void recover(approval.retry, approval.content);
  }

  function observe(turn: Turn): void {
    const row = work.view;
    if (!visible(row) || !matches(row, turn)) return;
    const prior = row.entries.get(turn.request_id)?.turn;
    if (!prior || (prior.message_id && prior.message_id !== turn.message_id) || later(prior, turn) !== turn) return;
    row.entries.set(turn.request_id, { turn });
    if (board.current.selected === turn.request_id && !row.busy) {
      row.checked = false;
      row.approval = null;
      draw("已收到新的请求进度，请重新核对。");
    }
  }

  function settled(): void {
    work.view = null;
    if (body.current) body.current.value = "";
    paint({ entries: none, selected: "", receipt: "", run: "" });
    if (work.announced) return;
    work.announced = true;
    live.current.onClosed();
  }

  function close(): void {
    dialog.current?.close();
    settled();
  }

  function open(request?: string): boolean {
    const node = dialog.current;
    const { item: owner, sessions: current } = live.current;
    if (!node) return false;
    if (node.open) return true;
    const chat = current.chat;
    if (!owner || !chat || current.connection !== "online") return false;
    const row: Row = work.view = { id: owner.session_id, owner, chat, entries: new Map(), busy: false,
      checked: false, approval: null, cursor: null, inspection: null };
    work.announced = false;
    paint({ title: owner.name + " · 待核实请求" });
    node.showModal();
    if (!request) {
      void load();
      return true;
    }
    // 发送回执丢失时，列表可能没有正式消息，仍可按原号核对。
    row.entries.set(request, { turn: placeholder(request) });
    paint({ entries: [{ value: request, label: request }], selected: request, run: "" });
    select();
    void recover("check");
    return true;
  }

  useImperativeHandle(ref, () => ({ open, close, observe }));

  // 每次渲染后核对。断线、换会话或重开了历史都使本次核对作废。
  // 同一会话的状态推送撤销已有的核对和待确认提交，须重新核对。
  useLayoutEffect(() => {
    if (!isOpen()) return;
    const row = work.view;
    if (!visible(row)) {
      close();
      return;
    }
    if (item && row.owner !== item && !row.busy) {
      row.owner = item;
      row.checked = false;
      row.approval = null;
      // 没有请求可以核对时，保留空列表或读取失败的提示。
      if (row.entries.size) draw("会话状态已变化，请重新核对。");
      void refreshRun(row);
    }
  });

  // 选中的请求和原文都从元素上读。真实操作和脚本改值后派发的事件（无论是否冒泡）都走同一条路。
  useElementEvent(list, "change", () => settle(() => {
    paint({ selected: selectedValue(list.current) ?? "" });
    select();
  }));
  useElementEvent(body, "input", () => settle(() => paint({ reviewDisabled: !body.current?.value.trim() })));
  useSelection(list, view.selected, view.entries);

  function withdraw(): void {
    const row = work.view;
    if (!row) return;
    row.approval = null;
    draw("已取消，没有提交。");
  }

  // 带 id 的元素同时带同名类，样式按类书写，窗口测试按 id 定位。
  return (
    <dialog id="recovery-dialog" className="recovery-dialog" aria-labelledby="recovery-title" ref={dialog}
        onClose={() => { if (!isOpen()) settled(); }}>
      <h2 id="recovery-title">{view.title}</h2>
      <section className="detail-summary recovery-run" id="recovery-run">{view.run}</section>
      <label>原请求
        <select id="recovery-list" ref={list} disabled={view.listDisabled}>
          {view.entries.map((choice, index) => <option key={index} value={choice.value}>{choice.label}</option>)}
        </select>
      </label>
      <div className="recovery-actions">
        <button type="button" id="recovery-check" disabled={view.checkDisabled}
            onClick={() => settle(() => { void recover("check"); })}>核对原请求</button>
        <button type="button" id="recovery-more" className="recovery-more" hidden={view.moreHidden}
            disabled={view.moreDisabled} onClick={() => settle(() => { void load(true); })}>加载更多</button>
      </div>
      <section id="recovery-receipt" className="recovery-receipt">{view.receipt}</section>
      <label id="recovery-original" hidden={view.originalHidden}>原消息全文
        <textarea id="recovery-content" className="recovery-content" ref={body} rows={3}
          disabled={view.bodyDisabled} placeholder="请粘贴原文，保留空格和换行。找不到原文时请勿重交。" />
      </label>
      <small id="recovery-status" className="recovery-status" role="status">{view.status}</small>
      <footer>
        <button type="button" id="recovery-refresh" className="recovery-refresh" disabled={view.refreshDisabled}
            onClick={() => settle(() => { void load(); })}>重新读取</button>
        <button type="button" id="recovery-close" onClick={close}>关闭</button>
        {/* 复核后焦点落在取消上，回车不会直接提交。取消按钮此前是隐藏的，须先落到页面再移焦点。 */}
        <button type="button" id="recovery-review" className="recovery-review" hidden={view.reviewHidden}
            disabled={view.reviewDisabled}
            onClick={() => { if (settle(review)) cancel.current?.focus(); }}>{view.reviewLabel}</button>
        <button type="button" id="recovery-cancel" ref={cancel} hidden={view.cancelHidden}
            onClick={() => settle(withdraw)}>取消</button>
        <button type="button" id="recovery-confirm" className="primary" hidden={view.confirmHidden}
            disabled={view.confirmDisabled} onClick={() => settle(confirm)}>{view.confirmLabel}</button>
      </footer>
    </dialog>
  );
}
