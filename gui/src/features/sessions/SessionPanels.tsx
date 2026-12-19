import { useLayoutEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import type { Contact, Turn } from "../../model/index.ts";
import { ControlsDialog } from "./ControlsDialog.tsx";
import { CreateDialog } from "./CreateDialog.tsx";
import { DetailsDialog } from "./DetailsDialog.tsx";
import { PermissionsDialog } from "./PermissionsDialog.tsx";
import { RecoveryDialog } from "./RecoveryDialog.tsx";
import type { RecoveryHandle } from "./RecoveryDialog.tsx";
import { useLatest } from "./shared.ts";
import type { Operations, PanelHandle, Sessions } from "./shared.ts";

export type PanelKind = "create" | "details" | "controls" | "recovery";

/** app 当前要打开的面板。request 只用于 recovery：输入框里未确认的原稿按原请求号核对。 */
export interface SessionPanel {
  kind: PanelKind;
  request?: string;
}

export interface SessionPanelsProps {
  sessions: Sessions;
  ops: Operations;
  /** 当前选中的联系人。详情、控制、权限和恢复都只针对它，换了会话即关闭。 */
  item: Contact | undefined;
  panel: null | SessionPanel;
  /** 由 panel 打开的弹窗关闭时调用，app 应把 panel 置回 null。 */
  onClose: () => void;
  /** 创建成功后调用，在 onClose 之后。 */
  onCreated: (id: string) => void;
  /** app 把会话模型的回执通知转到这里。恢复页据此撤销已过期的核对。 */
  observer: RefObject<((turn: Turn) => void) | null>;
}

// 五个弹窗常驻。关闭状态下元素仍在文档里，未保存的名称等输入也留在元素上。
// 会话模型原地更新，本组件须随 app 的每次变更通知重新渲染，各弹窗在渲染后各自核对。
export function SessionPanels({ sessions, ops, item, panel, onClose, onCreated, observer }: SessionPanelsProps): ReactNode {
  const online = sessions.connection === "online";
  const create = useRef<PanelHandle>(null);
  const details = useRef<PanelHandle>(null);
  const controls = useRef<PanelHandle>(null);
  const permissions = useRef<PanelHandle>(null);
  const recovery = useRef<RecoveryHandle>(null);
  const kind = panel?.kind ?? null;
  const request = panel?.kind === "recovery" ? panel.request : undefined;
  const live = useLatest({ kind, onClose });
  // 由 panel 打开的那一个。从详情里叠开的权限和恢复不在此列，关闭时也不通知 app。
  const driven = useRef<PanelKind | null>(null);

  const closed = (which: PanelKind) => (): void => {
    if (driven.current === which) driven.current = null;
    if (live.current.kind === which) live.current.onClose();
  };

  useLayoutEffect(() => {
    observer.current = turn => recovery.current?.observe(turn);
    return () => {
      observer.current = null;
    };
  }, [observer]);

  useLayoutEffect(() => {
    const handles = { create: create.current, details: details.current, controls: controls.current,
      recovery: recovery.current };
    const previous = driven.current;
    if (previous && previous !== kind) {
      driven.current = null;
      handles[previous]?.close();
    }
    if (!kind) return;
    driven.current = kind;
    const opened = kind === "recovery" ? handles.recovery?.open(request) : handles[kind]?.open();
    // 条件不符没有打开时交还 app，否则同一入口再点一次不会有任何变化。
    if (!opened) {
      driven.current = null;
      live.current.onClose();
    }
  }, [kind, request]);

  return (
    <>
      <CreateDialog ref={create} sessions={sessions} ops={ops} onClosed={closed("create")} onCreated={onCreated} />
      <DetailsDialog ref={details} sessions={sessions} ops={ops} item={item} online={online}
        onClosed={closed("details")} onPermissions={() => { permissions.current?.open(); }}
        onRecovery={() => { recovery.current?.open(); }} />
      <PermissionsDialog ref={permissions} sessions={sessions} ops={ops} item={item} online={online} />
      <ControlsDialog ref={controls} ops={ops} item={item} online={online} onClosed={closed("controls")} />
      <RecoveryDialog ref={recovery} sessions={sessions} ops={ops} item={item} onClosed={closed("recovery")} />
    </>
  );
}
