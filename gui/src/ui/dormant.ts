import { memo } from "react";
import type { FunctionComponent, NamedExoticComponent } from "react";

// 隐藏的面板不随数据重绘，元素仍留在页面里。重新显示的那一次按最新属性绘制。
// 只要前后有一次是显示状态就照常绘制，所以显示中的面板始终跟随数据。
export function dormant<P extends { hidden: boolean }>(component: FunctionComponent<P>): NamedExoticComponent<P> {
  return memo(component, (before, after) => before.hidden && after.hidden);
}
