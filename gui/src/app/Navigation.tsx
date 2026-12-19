import { memo } from "react";
import type { ReactElement } from "react";
import { Icon } from "../ui/Icon.tsx";
import type { PageDefinition } from "./pages.tsx";
import type { Entry } from "./window-state.ts";

export interface NavigationProps {
  entry: Entry;
  /** 页面清单。每个页面一个单选按钮，按钮 id 就是页面编号。 */
  pages: readonly Pick<PageDefinition, "id" | "label" | "icon">[];
  onEntry: (entry: Entry) => void;
  /** 设置弹出层的元素 id。开合由浏览器处理，不经过页面状态。 */
  settings: string;
  /** 后台连接状态。文字由读屏和悬停说明读出，骨架决定是否显示文字。 */
  connection: { label: string; state: string; running: boolean };
  sideCollapsed: boolean;
  onToggleSide: () => void;
}

// 按下设置按钮时不把焦点从输入框移走。弹出层照常由随后的点击打开，键盘操作不受影响。
function stay(event: { preventDefault(): void }): void {
  event.preventDefault();
}

// 一级导航。页面是单选入口；收起按钮只在支持收起的骨架里显示；设置是弹出层，打开它不离开当前页面。
// 连接状态放在导航栏里，侧栏收起或被让出时仍然看得到。
export const Navigation = memo(function Navigation({
  entry, pages, onEntry, settings, connection, sideCollapsed, onToggleSide,
}: NavigationProps): ReactElement {
  return (
    <nav aria-label="一级导航">
      {pages.map(page => (
        <button type="button" key={page.id} id={page.id} aria-current={entry === page.id ? "true" : undefined}
          onClick={() => onEntry(page.id)}>
          <Icon name={page.icon} />
          {page.label}
        </button>
      ))}
      <button type="button" className="side-toggle" aria-pressed={sideCollapsed} onClick={onToggleSide}
        title={sideCollapsed ? "展开列表" : "收起列表"}>
        <Icon name={sideCollapsed ? "arrow" : "back"} />
        {sideCollapsed ? "展开" : "收起"}
      </button>
      <button type="button" id="settings" popoverTarget={settings} onMouseDown={stay}>
        <Icon name="gear" />
        设置
      </button>
      <small className="source status connection" id="connection" role="status" title={connection.label}
        data-state={connection.state} data-running={connection.running}>
        <span className="label">{connection.label}</span>
      </small>
    </nav>
  );
});
