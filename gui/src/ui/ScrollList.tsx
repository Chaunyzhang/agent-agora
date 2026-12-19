import { useLayoutEffect, useRef } from "react";
import type { ReactElement, ReactNode } from "react";

export interface ScrollListProps {
  id: string;
  /** 追加在 scroll 之后的语义类。 */
  className?: string;
  /** 所在面板当前是否显示。隐藏的面板不参与排版，位置由这里记住，重新显示时恢复。 */
  shown: boolean;
  /** 列表的筛选范围，例如分类加搜索词。范围变化后回到顶部。 */
  scope: string;
  /** 没有条目时的说明。有条目时不传。 */
  empty?: string | undefined;
  children: ReactNode;
}

// 可滚动的列表区域。条目由调用方按语义键提供，这里只管空态和阅读位置。
export function ScrollList({ id, className, shown, scope, empty, children }: ScrollListProps): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const top = useRef(0);
  const last = useRef({ shown, scope });

  useLayoutEffect(() => {
    const element = box.current;
    const before = last.current;
    last.current = { shown, scope };
    if (!element) return;
    if (before.scope !== scope) {
      top.current = 0;
      element.scrollTop = 0;
    } else if (shown && !before.shown) {
      element.scrollTop = top.current;
    }
  }, [shown, scope]);

  // 面板隐藏后浏览器可能补发一次位置为 0 的滚动事件，不能用它覆盖记住的位置。
  const remember = (): void => {
    if (shown && box.current) top.current = box.current.scrollTop;
  };

  return (
    <div id={id} className={className ? `scroll ${className}` : "scroll"} ref={box} onScroll={remember}>
      {empty === undefined ? children : <p>{empty}</p>}
    </div>
  );
}
