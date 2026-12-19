import type { ActivityAttempt, Contact, Message, RequestActivity, RunRecord, Turn } from "../desktop/contract.ts";

type Code = string | null | undefined;
type Part = string | false | null | undefined;

// 原因码来自后台。只取表内自有的键，constructor 之类的原型成员不能变成文案。
const lookup = (table: Readonly<Record<string, string>>, code: Code): string | undefined =>
  typeof code === "string" && Object.hasOwn(table, code) ? table[code] : undefined;
const present = (part: Part): part is string => !!part;
const join = (parts: readonly Part[]): string => parts.filter(present).join(" · ");

export const workspaceBlocks = {
  workspace_unavailable: "工作区不可用", workspace_pending: "工作区待确认", workspace_revoked: "工作区授权已撤销",
  workspace_changed: "工作区已变化", workspace_reconnect_required: "工作区需重连，请在详情中释放资源后重新预热",
};
const hints = {
  runtime_mismatch: "窗口与后台版本不一致，已暂停连接。请更新并重启后台和窗口。",
  ...workspaceBlocks,
  not_joined: "请先加入通信", offline: "会话未连接", not_receiving: "会话未在收件",
  session_busy: "会话忙碌中", session_uncertain: "会话状态需要核实", forbidden: "没有操作权限",
  permission_denied: "权限不足", authentication_required: "需要登录",
  join_unavailable: "会话已创建，尚未加入通信，请在详情中核实状态",
  not_found: "找不到该记录", disconnected: "后台未连接，正在重连", invalid_request: "请检查输入内容",
  id_conflict: "同一请求的内容有冲突", frame_too_large: "消息过长", history_mismatch: "历史记录不一致",
  unconfirmed: "发送结果待确认", unknown: "执行结果待核实", failed: "执行失败",
  resume_unavailable: "当前会话无法恢复连接", reply_missing: "未能确认回复",
  delivery_unsupported: "未确认原请求的仅保存权限，未重发",
  interrupt_pending: "已有一条消息在等待打断，请稍候",
  request_changed: "当前执行的请求已变化，本次未打断",
  not_queued: "这条消息已不在队列中",
  interrupt_unavailable: "当前请求暂时无法打断",
  interrupt_unconfirmed: "连接中断，打断结果待确认",
  cancel_unconfirmed: "取消结果待核实",
  cancel_rejected: "取消未受理",
  action_denied: "操作被拒绝", cancelled: "已取消", not_started: "执行未启动",
  stored_only: "已保存，未执行", completed: "执行已结束，尚未确认关联回复",
  queued: "排队中", running: "正在回复…", sending: "正在发送…", stored: "已发送", reply_pending: "代答发布待确认",
};
// 没有对应文案时原样返回，空值也原样返回，调用方可以直接过滤。
export function hint<T extends Code>(code: T): string | T {
  return lookup(hints, code) ?? code;
}

// 执行回执描述当时的事实，与联系人的当前状态分开。
const reasons = {
  offline: "对方离线", not_receiving: "对方未在收件", session_busy: "对方忙碌中",
  session_uncertain: "对方状态待核实", delivery_only: "仅保存", cancelled: "已请求取消",
  peer_offline: "同伴离线", peer_busy: "同伴忙碌中", peer_turn_limit: "自动接力执行已达上限，仍可保存消息",
  peer_execution_denied: "此方向没有触发权限",
  peer_incomplete: "同伴执行未完成", delivery_unconfirmed: "投递待确认",
};
const reason = <T extends Code>(code: T): string | T => lookup(reasons, code) ?? hint(code);
const notTriggered = new Set(["peer_execution_denied", "peer_turn_limit", "peer_offline", "peer_busy"]);
const untriggered = (code: Code): boolean => typeof code === "string" && notTriggered.has(code);

/** 发送判断只读取联系人的这几项实时字段。 */
export type DeliveryTarget =
  Pick<Contact, "publisher" | "can_send" | "can_queue" | "queue_by_default" | "execution_blocked">;

// 返回非空即本次只保存。按钮文案和 send(id, deliveryOnly) 的第二个参数都取自这里。
export function deliveryHint(item: DeliveryTarget | null | undefined, originalChoice?: boolean): string {
  if (!item?.can_send) return "";
  if (originalChoice) return "本次重试仅保存，不会执行";
  if (item.publisher !== "agent") return "";
  if (queueHint(item)) return "";
  const code = item.execution_blocked;
  if (code === undefined) return "执行条件未知，当前仅保存，不会执行";
  if (!code) return "";
  return (code === "delivery_only" ? "" : reason(code) + "，") + "当前仅保存，不会执行";
}

// 只有普通提交默认会进入队列时才预告排队。deliveryHint 非空时以仅保存为准，不显示这一条。
export function queueHint(item: DeliveryTarget | null | undefined): string {
  return item?.can_send && item.can_queue === true && item.queue_by_default === true ? "发送后排队" : "";
}

/** 回执文案只读取执行回执的这几项。 */
export type TurnReceipt = Pick<Turn, "status" | "error" | "notice" | "reply_id" | "publisher">;

export function turnLabel(turn: TurnReceipt | null | undefined): string {
  if (!turn) return "";
  const { status, error, notice, reply_id } = turn;
  // 同伴消息的执行受阻不改变本人原消息的执行结果和正式回复。
  const extra = untriggered(notice) ? "同伴消息已保存，未触发执行 · " + reason(notice) : reason(notice);
  if (status === "failed" && error === "cancelled" && !reply_id) return "已取消";
  if (turn.publisher !== "agent") {
    if (status === "unknown" && error === "cancelled") return "已请求取消，结果待核实";
    if (status === "unknown") return join(["结果待核实", lookup(reasons, error) ?? lookup(hints, error)]);
    if (status !== "replied") return hint(error || status);
    return notice === "delivery_unconfirmed" ? "同伴消息投递待确认" : extra || "";
  }
  const label = status === "running" ? "执行中…" : status === "replied" ? "" : hint(status);
  const linked = !!reply_id && (status === "failed" || status === "unknown");
  const parts: Part[] = [label, linked && "已有关联回复", reason(error), extra];
  return Array.from(new Set(parts.filter(present))).join(" · ");
}

const coverage = {
  untracked: "这条请求没有可核验的协作记录", recording: "正在记录", closed: "记录已收尾",
  partial: "记录不完整，仅显示可核实的部分", unavailable: "处理记录暂不可用",
};
const delivery = { stored: "已保存", rejected: "发送被拒绝", pending: "等待保存回执", unconfirmed: "保存未确认" };
const relay = { scheduled: "已安排接力", blocked: "接力受阻", not_requested: "无需接力",
  duplicate: "重复投递", unconfirmed: "接力未确认" };
const execution = { running: "执行中", completed: "执行完成", failed: "执行失败", cancelled: "执行已取消", unknown: "执行结果待核实" };
const causes = {
  peer_offline: "对方离线或未在收件", peer_busy: "对方忙碌中", peer_turn_limit: "本次额度已达上限",
  peer_execution_denied: reasons.peer_execution_denied,
  peer_incomplete: reasons.peer_incomplete, delivery_unconfirmed: reasons.delivery_unconfirmed,
  session_uncertain: reasons.session_uncertain, action_denied: "操作未获准", run_conflict: "执行冲突",
  timeout: "执行超时", disconnected: "连接中断", authentication_required: "需要登录", permission_denied: "权限不足",
  provider_error: "服务出错", process_exited: "进程已退出", cancel_unconfirmed: "取消未确认",
};

export function occupancy(run: Pick<RunRecord, "released_at" | "status">): string {
  if (run.released_at) return "占用已解除";
  if (run.released_at !== null) return "占用情况未知";
  return run.status === "running" ? "仍在占用" : "占用待核实";
}
export const runResult = (run: RunRecord): string => join([lookup(execution, run.status) ?? "执行结果待核实",
  lookup(causes, run.error_code), occupancy(run), !!run.run_id && "执行编号 " + run.run_id]);

/** 一次读取的结果。读取中两项都为空。 */
export interface ActivityReading {
  value?: RequestActivity | undefined;
  error?: string | undefined;
}
export interface ActivityStep {
  title: string;
  detail: string;
}
/** 没有读到记录时只有 state。 */
export interface ActivityLabels {
  state: string;
  first?: string;
  steps?: ActivityStep[];
}

// 动作按尝试编号关联。消息引用和接力来源是两件事，不用其中一项推断另一项。
export function activityLabels(entry: ActivityReading, original: Pick<Message, "id">,
    names: ReadonlyMap<string, string>): ActivityLabels {
  const { value, error } = entry;
  if (!value) {
    return { state: !error ? "正在读取…" : error === "not_found" || error === "forbidden"
      ? "记录不存在或已不可见" : coverage.unavailable };
  }
  const state = lookup(coverage, value.state) ?? coverage.unavailable;
  const name = (id: Code): string => {
    const known = typeof id === "string" ? names.get(id) : undefined;
    return known && known !== id ? known : "未命名联系人";
  };
  const root = value.root_run;
  const first = root ? join(["首次执行", name(root.session_id), runResult(root)]) : "";
  const attempts = new Map(value.attempts.map((item): [string, ActivityAttempt] => [item.id, item]));
  const numbers = new Map(Array.from(attempts.keys(), (id, index): [string, number] => [id, index + 1]));
  const steps = Array.from(attempts.values(), (item): ActivityStep => {
    const parent = typeof item.parent_id === "string" ? numbers.get(item.parent_id) : undefined;
    // 产品只返回可见会话或本人。本人地址可自定义，不按地址前缀识别。
    const me = !names.has(item.to) && !item.run && !item.received && item.relay !== "scheduled";
    const target = me ? "我" : name(item.to);
    let action = item.action === "reply" ? "回复" : "发送";
    if (me && item.action === "send") action = "独立消息";
    if (me && item.reply_to) action = item.reply_to === original.id ? "回复原消息" : "回复其他消息";
    const title = join([name(item.from) + " → " + target, action,
      parent ? "接第 " + parent + " 步" : item.parent_id == null ? "首次执行" : "来源待核实"]);
    const received = item.received === true ? "应用已收件" :
      !me && item.delivery === "stored" ? "应用收件未核实" : "";
    const outcome = item.run ? runResult(item.run) : item.relay === "scheduled" ? "执行待核实" : "";
    const unstarted = item.delivery === "stored" && item.relay === "blocked" && !item.run && untriggered(item.reason);
    const detail = join([lookup(delivery, item.delivery), received, lookup(relay, item.relay),
      unstarted && "未触发执行", lookup(causes, item.reason), outcome]);
    return { title, detail };
  });
  return { state, first, steps };
}

/** 联系人一行的状态。最近对话的圆点和通讯录的状态文字用同一份。 */
export interface Presence {
  label: string;
  /** 圆点是否用运行色。后台未连接时一律不算运行。 */
  running: boolean;
  /** 悬停说明。会话报告了错误时显示错误，否则与状态相同。 */
  title: string;
  /** 状态之外的原因，例如工作区未确认或会话报告的错误。没有时为空串。 */
  cause: string;
}

// 准备前的预占和管理操作也会产生 session_busy，不能据此认定已执行。
export function hasExecution(item: Contact): boolean {
  return !item.preparing && item.state !== "unknown" &&
    (item.execution_blocked ?? item.blocked) !== "session_uncertain" &&
    (item.state === "running" || !!item.running_request_id);
}

// 连接、成员和执行是不同的事实。只有后台确认可以按需准备时才显示待机。
function contactLabel(item: Contact): string {
  const blocked = item.execution_blocked ?? item.blocked;
  if (item.state === "unknown" || blocked === "session_uncertain") return "需要核实";
  if (item.preparing) return "正在准备";
  if (item.joined === false || blocked === "not_joined") return "未加入通信";
  if (blocked?.startsWith("workspace_")) return "工作区异常";
  if (blocked === "forbidden" || blocked === "permission_denied") return "无发送权限";
  if (blocked === "authentication_required") return "需要登录";
  if (hasExecution(item)) return "正在处理";
  if (blocked === "session_busy" || item.state === "busy") return "占用中";
  if (item.can_wake && item.can_send && !blocked) return "待机";
  if (!item.connected) return "未连接";
  if (item.receiving === false || blocked === "not_receiving") return "收件暂停";
  return "空闲";
}

export function presence(item: Contact, online: boolean): Presence {
  if (!online) return { label: "后台未连接", title: "后台未连接", running: false, cause: "" };
  const label = contactLabel(item);
  const cause = lookup(workspaceBlocks, item.execution_blocked ?? item.blocked) || lookup(hints, item.error) || "";
  return { label, running: item.connected === true, title: join([label, cause]), cause };
}
