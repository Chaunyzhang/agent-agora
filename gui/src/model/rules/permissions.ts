import type { Contact, LocalHost, PeerPermissions } from "../../desktop/contract.ts";
import { lookup } from "./lookup.ts";

const reasons = {
  not_joined: "未加入通信", target_not_joined: "对方未加入通信", action_disabled: "动作未开放",
  forbidden: "没有权限", user_path_denied: "未授权用户向会话发送消息", return_path_denied: "未授权会话向用户回复",
  path_denied: "路径未放行", reply_scope_denied: "不在代答范围", host_reply_disabled: "自主发布不使用后台代答",
  action_denied: "当前动作受限", incoming_required: "需有来自对方的原消息", outside_turn: "仅在发起方执行期间可用",
  direction_restricted: "此方向已限制", peer_turn_limit: "本次没有可用的追加执行额度", peer_busy: "对方忙碌",
  peer_execution_denied: "此方向没有触发执行的权限",
  peer_offline: "对方离线或未在收件", session_busy: "会话忙碌", session_uncertain: "执行待核实",
  offline: "未连接", not_receiving: "未在收件", workspace_pending: "工作区待确认", workspace_revoked: "工作区授权已撤销",
  workspace_changed: "工作区已变化", workspace_unavailable: "工作区不可用", workspace_reconnect_required: "工作区需重连",
};
// null 才表示检查未拦截。缺省或不认识的原因都不能当作放行。
const result = (blocked: string | null | undefined, ok: string): string =>
  blocked === null ? ok : lookup(reasons, blocked) || "条件待核实";
export const flag = (value: boolean | null | undefined, yes: string, no: string): string =>
  value === true ? yes : value === false ? no : "未知";
const replies = { default: "默认规则", reply_action: "跟随回复动作", explicit: "明确指定", disabled: "已关闭" };
const approval = { eligible: "可批准", denied: "拒绝", not_applicable: "不适用" };
const tools = { offline: "未连接", not_joined: "未加入通信", unknown: "加载情况未知" };
const actions = [["discover", "发现"], ["send", "主动发送"], ["reply", "引用回复"]] as const;

/** 名称进入选项、方向标题和事实行之前，去掉方向控制符和控制字符。 */
export const display = (item: Pick<Contact, "name">): string =>
  item.name.replace(/[\p{Bidi_Control}\p{Cc}\u{2028}\u{2029}]/gu, " ");

/** 一行核对结果。标题是结论，detail 是各项依据。 */
export interface Fact {
  readonly title: string;
  readonly detail: string;
}

export function facts(data: PeerPermissions, from: string, to: string): Fact[] {
  const rows: Fact[] = [];
  const line = (title: string, detail: string): void => {
    rows.push({ title, detail });
  };
  for (const [key, label] of actions) {
    const a = data.actions[key];
    line(label + " · " + result(a.blocked, "方向检查未拦截") + (key === "reply" ? "（需有效原消息）" : ""),
      [flag(a.granted, "已授权", "未授权"), flag(a.registered, "工具已登记", "工具未登记"),
        flag(a.path, "路径放行", "路径未放行"), "ACP 显式审批 " + (lookup(approval, a.approval) || "未知")].join(" · "));
  }
  line("送达后接力 · " + result(data.relay?.blocked, "接力检查未拦截"),
    "还需匹配本次实时收件，送达不表示已执行。上限为 0 不限制发送和回复。");
  line("额外限制的范围", "只影响此后检查授权的 Hubdek 发送和回复。发现、触发权限、反向、代答与已授权的在途操作不变。解除后仍受原授权约束。外部工具另受各自权限约束。");
  for (const [name, endpoint] of [[from, data.source], [to, data.target]] as const) {
    const reply = endpoint.host_reply;
    const answer = flag(reply.allowed, "允许", result(reply.blocked, "受限"));
    line(name + " · 我发起执行 " + result(endpoint.execution_blocked, "当前未拦截"),
      [[flag(endpoint.joined, "已加入", "未加入"), flag(endpoint.connected, "已连接", "未连接"),
        flag(endpoint.receiving, "收件中", "未在收件"), "模型工具" + (lookup(tools, endpoint.model_tools) || "未知")].join(" · "),
        endpoint.workspace_blocked && result(endpoint.workspace_blocked, ""),
        "后台代答 " + answer + "（" + (lookup(replies, reply.source) || "来源待核实") + "）"].filter(Boolean).join("\n"));
  }
  return rows;
}

export function readOnlyReason(data: PeerPermissions, host: LocalHost | null): string {
  if (data.management_blocked === "forbidden") return "当前授权只读。";
  if (host?.state === "external" || host?.manage_error === "external_service") {
    return "服务由外部管理，当前窗口没有管理权限，只读。请由原管理方核对。";
  }
  if (host?.state === "running" && host.can_manage === false && host.manage_error === "missing_authority") {
    return "管理只读，普通连接不能接管后台。若原桌面主进程已退出，请由操作者确认无在途请求和排队任务后，停止受管后台，再从「本机接入」重启。";
  }
  return "当前窗口没有此项管理权限，只读。";
}

/** 改动须交回读取时的版本。没有版本的快照一律只读。 */
export function hasVersion<T extends { version?: string | undefined }>(
    value: T | null | undefined): value is T & { version: string } {
  return typeof value?.version === "string" && !!value.version;
}

/** 当前窗口持有受管后台的管理权，且读到了启动版本。 */
export function managedHost(host: LocalHost | null | undefined): host is LocalHost & { version: string } {
  return host?.can_manage === true && host.state === "running" && hasVersion(host);
}

const messages = {
  cancelled: "已取消。", version_conflict: "配置已变化，请按最新结果重新确认。",
  installation_changed: "启动程序的安装已变化。请重新核验安装与隔离条件，确认无在途请求后重启受管后台。",
  acp_isolation_required: "ACP 隔离尚未确认。请重新核验新建和恢复会话的权限、目录、网络和其他工具，确认无在途请求后重启受管后台。",
  not_found: "会话不存在或已不可见。", closing: "后台正在关闭，恢复后请重新核对。",
  disconnected: "连接中断，变更结果待核实。", invalid_request: "变更请求无效，请重新核对。",
  forbidden: "管理权限受限。", restricted_launch: "受管入口不可用。", missing_authority: "管理连接已失效。",
  launch_busy: "另一项管理操作正在进行，请稍后重新核对。", service_unconfirmed: "未收到变更回执，请核对当前状态。",
};

/** 变更未成的说明。没有对应文案时返回 undefined，调用方不得显示原始代码。 */
export const changeProblem = (code: string | null | undefined): string | undefined => lookup(messages, code);

/**
 * 提交一次受管变更并给出结论。系统窗口里取消、版本过期和拒绝都在结果的 error 里。
 * 只有回执里的新值与所提交的一致才算成功。异常时不重提，由入口重新读取核对。
 */
export async function commit<R extends { error?: string | undefined }, K extends keyof R>(
    write: () => Promise<R>, key: K, next: R[K], success: string): Promise<string> {
  let outcome: R | undefined;
  try {
    outcome = await write();
  } catch { /* 由入口重查，不重提。 */ }
  return changeProblem(outcome?.error) || (outcome?.[key] === next ? success : "未确认变更结果，请核对当前状态。");
}
