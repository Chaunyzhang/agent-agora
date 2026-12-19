import type { RequestActivity } from "../../desktop/contract.ts";

// 与桌面查询共用字段定义。工具、审批、动作、正式消息分别呈现，只有 attempt_id 能核对投递。
const coverage = new Map([
  ["untracked", "没有可核验的记录"], ["recording", "正在记录"], ["closed", "观察已结束"],
  ["partial", "记录不完整，仅显示可核实的部分"], ["unavailable", "工具记录暂不可用"],
]);
const status = {
  approval_only: "只有审批记录", started: "已开始", updated: "有进展", completed: "已完成",
  rejected: "已拒绝", failed: "失败",
};
const stage = {
  start: "开始", check: "检查", prepare: "准备", authorize: "授权",
  recheck: "复核", execute: "执行", result: "结果",
};
const join = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");

export interface EvidenceView {
  note: string;
  runs: {
    title: string;
    note: string;
    sections: { label: string; note: string; lines: string[] }[];
  }[];
}

export function evidenceView(activity: RequestActivity, names: ReadonlyMap<string, string>): EvidenceView {
  const data = activity.tool_activity;
  if (!data) return { note: "后台未提供工具记录，无法判断是否调用过工具", runs: [] };
  if (!Array.isArray(data.runs)) return { note: "工具记录无法核对", runs: [] };
  const attempts = new Map(activity.attempts.map(item => [item.id, item]));
  const runs = data.runs.map((run, index) => {
    const tools = run.tools.map(tool => join(
      tool.name || "工具名称未知", status[tool.status],
      tool.approval === "allowed" && "已批准", tool.approval === "denied" && "已拒绝",
    ));
    const actions = run.actions.map(action => {
      const attempt = action.attempt_id ? attempts.get(action.attempt_id) : undefined;
      const saved = attempt?.delivery === "stored" && attempt.message_id &&
        attempt.from === run.session_id && attempt.action === action.name;
      return join(action.name, stage[action.stage], status[action.status], action.error,
        saved && `已保存消息 ${attempt.message_id}`, saved && !!attempt.reply_to && `回复消息 ${attempt.reply_to}`);
    });
    return {
      title: join(`执行 ${index + 1}`, names.get(run.session_id), `执行编号 ${run.run_id}`),
      note: join(run.finished ? "本次观察已结束" : "观察中",
        run.output === true && "有普通文字输出", run.output === false && "无普通文字输出",
        run.unidentified && "有无法识别的工具活动", run.truncated && "记录已截断"),
      sections: [
        { label: "工具报告", note: tools.length ? "" : "未观察到具体工具报告", lines: tools },
        { label: "平台动作", note: actions.length ? "" : "未观察到动作", lines: actions },
      ],
    };
  });
  return { note: join(coverage.get(data.state) ?? "记录状态待核实", !runs.length && "没有执行条目"), runs };
}
