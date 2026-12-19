import type { ReactElement } from "react";

export interface NoticeProps {
  id: string;
  /** 提示内容。空串时隐藏，元素仍留在页面里，再次出现时读屏会播报。 */
  text: string;
  onDismiss: () => void;
}

// 窗口顶部的提示条。整条是一个按钮，点击或按键即可关闭。
export function Notice({ id, text, onDismiss }: NoticeProps): ReactElement {
  return (
    <button type="button" id={id} className="notice" role="alert" hidden={!text} onClick={onDismiss}>
      {text}
    </button>
  );
}
