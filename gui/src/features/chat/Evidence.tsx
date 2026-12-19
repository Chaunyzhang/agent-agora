import type { ReactElement } from "react";
import type { RequestActivity } from "../../model/index.ts";
import { evidenceView } from "../../model/index.ts";
import styles from "./Evidence.module.css";

export interface EvidenceProps {
  /** 一次处理经过的读取结果。只从中读取可选的 tool_activity。 */
  activity: RequestActivity;
  /** 会话编号到联系人名称。 */
  names: ReadonlyMap<string, string>;
}

const classes = (...names: (string | undefined)[]): string => names.filter(Boolean).join(" ");

// 工具报告、动作和审批的证据视图，追加在投递步骤之后，和步骤列表分开。
// 条目不用 li：步骤列表按 .activity li 计数，这里的行不能混进去。
// 只显示记录里确有的名称和状态。没有记录、记录不完整、记录里没有条目各有说明。
export function Evidence({ activity, names }: EvidenceProps): ReactElement {
  const view = evidenceView(activity, names);
  return (
    <section className={classes("tool-activity", styles["evidence"])} aria-label="工具与动作记录">
      <b>工具与动作记录</b>
      <small>{view.note}</small>
      {view.runs.map((run, index) => (
        <div key={index} className={classes("tool-run", styles["run"])}>
          <b>{run.title}</b>
          {run.note ? <small>{run.note}</small> : null}
          {run.sections.map(section => (
            <div key={section.label} className={classes("tool-group", styles["group"])} role="group"
              aria-label={section.label}>
              <span className={classes("tool-label", styles["label"])}>{section.label}</span>
              {section.note ? <small>{section.note}</small> : null}
              {section.lines.length > 0 ? (
                <div className="tool-entries" role="list">
                  {section.lines.map((line, position) => (
                    <div key={position} role="listitem">{line}</div>
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}
