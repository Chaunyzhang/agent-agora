import type { Contact, WorkspaceState } from "../../desktop/contract.ts";
import { lookup } from "./lookup.ts";

const statuses = {
  ready: "可用", unavailable: "不可用，请检查目录和访问权限", changed: "已变化，请恢复原目录",
  pending: "创建待确认", revoked: "授权已撤销", reconnect_required: "连接需重新核验，请先释放资源再预热",
  unverified: "缺少原始登记，无法核实原目录",
};
const sources = { private: "专用目录", default: "默认目录", catalog: "登记目录", unverified: "未核实" };

/** 工作区状态的文案。不认识的状态一律待核实。 */
export const workspaceStatus = (status: string | null | undefined): string => lookup(statuses, status) || "待核实";

/** 详情里的工作区摘要。只列出当前可见、且已核实在同一目录的会话。 */
export function workspaceSummary(area: WorkspaceState | null | undefined, id: string,
    contacts: ReadonlyMap<string, Contact>): string {
  if (!area) return "工作区暂无法核实";
  const lines = [["工作区", lookup(sources, area.source) || "来源未知", area.name, workspaceStatus(area.status)]
    .filter(Boolean).join(" · ")];
  if (area.status === "ready" && area.session_ids) {
    const shared = new Set(area.session_ids);
    const others = Array.from(contacts.values()).filter(c => c.session_id !== id && shared.has(c.session_id));
    lines.push(others.length ? "同目录的可见会话　" + others.map(c => c.name).join("、") : "未发现其他已核实的同目录会话");
    if (area.source !== "private") lines.push("共用目录可能互相改写文件，不额外授予读写权限。");
  }
  return lines.join("\n");
}

const problems = {
  version_conflict: "配置已变化，请重新确认。", cancelled: "已取消登记。", invalid_workspace: "此目录不可用。",
  missing_authority: "当前窗口没有原启动进程的管理权限，只能选择已有工作区。",
  external_service: "外部管理的服务，请从原启动方式登记目录。",
  not_configured: "本机后台尚未就绪。", service_unconfirmed: "后台状态待核实。",
  installation_unavailable: "启动程序不可用。", installation_changed: "启动程序已变化，请重新检查本机接入。",
  restricted_launch: "当前窗口无权登记目录。", launch_busy: "正在处理另一项配置，请稍后再试。",
};

/** 登记目录未成或本窗口不能登记时的说明。没有对应文案时返回 undefined。 */
export const workspaceProblem = (code: string | null | undefined): string | undefined => lookup(problems, code);
