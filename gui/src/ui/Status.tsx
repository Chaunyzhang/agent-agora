import type { ReactElement } from "react";

export interface StatusProps {
  /** 状态文字。只显示圆点时不写入页面。 */
  label: string;
  /** 圆点是否用运行色。 */
  running: boolean;
  /** 悬停说明。未提供时与状态文字相同。 */
  title?: string;
  /** 只显示圆点，文字留在悬停说明里。 */
  dotOnly?: boolean;
}

// 状态圆点和文字。颜色由 data-running 决定，含义始终有文字或悬停说明可读。
export function Status({ label, running, title = label, dotOnly = false }: StatusProps): ReactElement {
  return dotOnly
    ? <i className="status" data-running={running} title={title} />
    : <span className="status" data-running={running} title={title}>{label}</span>;
}
