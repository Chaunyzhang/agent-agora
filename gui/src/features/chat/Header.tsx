import type { ReactElement } from "react";
import { StatusEffect } from "../../appearance/index.ts";
import type { Appearance } from "../../appearance/index.ts";
import type { Contact } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { presence } from "../../model/index.ts";
import { executing } from "../../model/index.ts";
import type { Sessions } from "./types.ts";

export interface HeaderProps {
  /** 正在处理的管理操作与加入通信。 */
  sessions: Pick<Sessions, "busy" | "manage">;
  item: Contact;
  online: boolean;
  appearance: Appearance;
  onBack: () => void;
  onDetails: () => void;
  onControls: () => void;
}

// 对话标题栏：返回、名称、执行状态装饰、状态文字，以及详情、加入通信和控制。
// 装饰只在会话确有执行时点亮，对读屏隐藏。状态文字和各按钮始终保留，关掉绘制不影响任何操作。
export function Header({ sessions, item, online, appearance, onBack, onDetails, onControls }: HeaderProps): ReactElement {
  const { label, running, title } = presence(item, online);
  const managing = sessions.busy.has(item.contact_id);
  return (
    <header>
      <button type="button" className="square back" id="back" aria-label="返回列表" title="返回列表" onClick={onBack}>
        <Icon name="back" />
      </button>
      <h2 id="name" className="name">{item.name}</h2>
      <StatusEffect active={executing(item, online)} appearance={appearance} />
      <span id="presence" className="status presence" data-running={running} title={title}>{label}</span>
      <div className="actions">
        <button type="button" id="session-details" className="session-details" aria-haspopup="dialog"
          disabled={!online} onClick={onDetails}>
          详情
        </button>
        <button type="button" className="power join" id="join" hidden={!!item.joined}
          disabled={!online || !item.can_join || managing} onClick={() => { void sessions.manage("join", item); }}>
          加入通信
        </button>
        <button type="button" className="power session-controls" id="session-controls" disabled={!online}
          onClick={onControls}>
          控制
        </button>
      </div>
    </header>
  );
}
