import type { ReactElement } from "react";
import { Icon } from "../../ui/Icon.tsx";
import { dormant } from "../../ui/dormant.ts";

export interface WelcomeProps {
  /** 已选中对话或不在消息入口时隐藏。 */
  hidden: boolean;
  /** 已连接且已有会话时，不再提示本机接入。 */
  localHidden: boolean;
  onBrowse: () => void;
  onLocal: () => void;
}

// 消息入口没有选中对话时的空态。从这里可以去通讯录发起聊天，后台未接入时可以打开本机接入。
export const Welcome = dormant(function Welcome({ hidden, localHidden, onBrowse, onLocal }: WelcomeProps): ReactElement {
  return (
    <section id="welcome" className="welcome" hidden={hidden}>
      <Icon name="welcome" className="art" />
      <h2>选择一个对话</h2>
      <button type="button" id="browse" className="browse" onClick={onBrowse}>
        从通讯录发起聊天
        <Icon name="arrow" />
      </button>
      <button type="button" id="local-connect" className="local-open local-connect" hidden={localHidden}
        onClick={onLocal}>
        本机接入与诊断
      </button>
    </section>
  );
});
