import { memo } from "react";
import type { ReactElement, Ref } from "react";
import { AppearanceSettings } from "../appearance/index.ts";
import type { Appearance, AppearancePage } from "../appearance/index.ts";
import styles from "./Settings.module.css";

export interface SettingsProps {
  /** 弹出层元素。打开本机接入前由 app 收起它。 */
  ref?: Ref<HTMLDivElement>;
  /** 导航里的设置按钮按这个 id 开合弹出层。 */
  id: string;
  appearance: Appearance;
  /** 当前页面，本页配色写到它的记录里。 */
  page: AppearancePage;
  /** 外观偏好读写出现的问题。没有时为空串。 */
  problem: string;
  onAppearance: (next: Appearance) => void;
  onPickImage: () => void;
  onLocal: () => void;
}

// 点按钮切换外观时焦点留在原来的输入框，正在输入的文字、选区和组字不被打断。
// 下拉框需要焦点才能展开，不在此列。键盘操作不受影响。
function stay(event: { target: EventTarget; preventDefault(): void }): void {
  if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
}

// 设置弹出层：本机接入与诊断的入口和外观设置。它浮在导航栏旁边，不切换入口，也不遮住当前对话。
// 外观选择由外观模块绘制，这里只把当前取值交给它，再把新的选择交回 app 保存。
export const Settings = memo(function Settings({
  ref, id, appearance, page, problem, onAppearance, onPickImage, onLocal,
}: SettingsProps): ReactElement {
  return (
    <div id={id} className={`preferences ${styles["panel"]}`} popover="auto" ref={ref} onMouseDown={stay}>
      <button type="button" className="local-open" onClick={onLocal}>
        本机接入与诊断
      </button>
      <AppearanceSettings value={appearance} page={page} onChange={onAppearance} onPickImage={onPickImage} />
      <small className={styles["problem"]} role="status">{problem}</small>
      <small>关闭窗口后，会话仍在后台运行</small>
    </div>
  );
});
