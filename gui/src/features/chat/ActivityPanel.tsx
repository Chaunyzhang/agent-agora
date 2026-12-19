import type { ReactElement } from "react";
import { activityLabels } from "../../model/index.ts";
import type { ActivityEntry, Message } from "../../model/index.ts";
import { Evidence } from "./Evidence.tsx";

export interface ActivityPanelProps {
  /** 这条原消息展开后的读取状态。读取中既没有结果也没有错误。 */
  entry: ActivityEntry;
  message: Message;
  /** 会话编号到联系人名称。 */
  names: ReadonlyMap<string, string>;
  online: boolean;
  /** 只读查询，不会重新执行。 */
  onRefresh: (message: Message) => void;
}

// 一条本人原消息的处理经过：记录状态、首次执行、逐步投递与接力，随后是可选的工具与动作记录。
// 步骤文案来自模型，这里不解读消息正文，也不补出记录里没有的环节。
export function ActivityPanel({ entry, message, names, online, onRefresh }: ActivityPanelProps): ReactElement {
  const { state, first, steps } = activityLabels(entry, message, names);
  return (
    <section className="activity" aria-label="处理经过">
      <button type="button" className="activity-refresh"
        disabled={!online || !!entry.loading || (!entry.value && !entry.error)} onClick={() => onRefresh(message)}>
        刷新
      </button>
      <section>
        <small>{online ? state : "连接中断，恢复后重新读取"}</small>
        {first ? <b>{first}</b> : null}
        {steps && steps.length > 0 ? (
          <ol>
            {steps.map((step, position) => (
              <li key={position}>
                {step.title}
                <small>{step.detail}</small>
              </li>
            ))}
          </ol>
        ) : null}
      </section>
      {/* 追加区域在步骤列表之外，读到结果后才显示。 */}
      {entry.value ? <Evidence activity={entry.value} names={names} /> : null}
    </section>
  );
}
