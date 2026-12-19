import { useCallback, useRef } from "react";
import type { ReactElement } from "react";
import type { Appearance } from "../../appearance/index.ts";
import type { ActivityEntry, Contact } from "../../model/index.ts";
import { Composer } from "./Composer.tsx";
import { Header } from "./Header.tsx";
import { History } from "./History.tsx";
import type { Sessions } from "./types.ts";

export interface ChatProps {
  /** 每个窗口唯一的会话模型。历史、草稿、排队操作和处理经过都在它里面，这里不另存一份。 */
  sessions: Sessions;
  /** 当前打开的联系人。模型打开的历史由 app 与这一选择对齐。 */
  item: Contact;
  appearance: Appearance;
  /** 聊天背景图片的地址。只作装饰，不参与读屏。 */
  backdrop?: string | undefined;
  onBack: () => void;
  onDetails: () => void;
  onControls: () => void;
  /** 打开待核实请求。带请求号时直接核对输入框里那份未确认的原稿。 */
  onRecovery: (request?: string) => void;
}

// 对话面板。消息入口和通讯录入口打开的是同一个面板，app 按联系人编号保持实例：
// 换入口、换主题和版式时不重建，草稿、选区、折叠和阅读位置留在原处。
// 模型原地更新，本组件须随 app 的每次变更通知重新绘制。
export function Chat({
  sessions, item, appearance, backdrop, onBack, onDetails, onControls, onRecovery,
}: ChatProps): ReactElement {
  const online = sessions.connection === "online";
  // 读者最近一次展开的处理经过。提交新消息后清空，历史恢复跟随最新消息。
  const reveal = useRef<ActivityEntry | undefined>(undefined);
  const submitting = useCallback((): void => {
    reveal.current = undefined;
  }, []);

  return (
    <section id="chat" className="panel chat">
      {backdrop ? <img className="backdrop" src={backdrop} alt="" aria-hidden="true" draggable={false} /> : null}
      <Header sessions={sessions} item={item} online={online} appearance={appearance}
        onBack={onBack} onDetails={onDetails} onControls={onControls} />
      <History sessions={sessions} item={item} online={online} layout={appearance.layout} reveal={reveal} />
      <Composer sessions={sessions} item={item} online={online} onRecovery={onRecovery} onSubmitting={submitting} />
    </section>
  );
}
