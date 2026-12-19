import { memo } from "react";
import type { ReactElement } from "react";
import { Icon } from "../ui/Icon.tsx";
import type { Entry } from "./window-state.ts";

export interface NavigationProps {
  entry: Entry;
  onEntry: (entry: Entry) => void;
  /** 设置弹出层的元素 id。开合由浏览器处理，不经过页面状态。 */
  settings: string;
}

// 按下设置按钮时不把焦点从输入框移走。弹出层照常由随后的点击打开，键盘操作不受影响。
function stay(event: { preventDefault(): void }): void {
  event.preventDefault();
}

// 一级导航。消息和通讯录是单选入口，设置是弹出层，打开它不离开当前入口。
export const Navigation = memo(function Navigation({ entry, onEntry, settings }: NavigationProps): ReactElement {
  return (
    <nav aria-label="一级导航">
      <button type="button" id="messages" aria-current={entry === "messages" ? "true" : undefined}
        onClick={() => onEntry("messages")}>
        <Icon name="bubble" />
        消息
      </button>
      <button type="button" id="contacts" aria-current={entry === "contacts" ? "true" : undefined}
        onClick={() => onEntry("contacts")}>
        <Icon name="book" />
        通讯录
      </button>
      <button type="button" id="settings" popoverTarget={settings} onMouseDown={stay}>
        <Icon name="gear" />
        设置
      </button>
    </nav>
  );
});
