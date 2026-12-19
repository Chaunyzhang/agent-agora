// 会话管理：创建与工作区、详情、协作权限与接力上限、控制、待核实请求。
// app 常驻装配 SessionPanels，并把 TurnLimit 交给设置里的本机接入窗口。其余文件是本功能的内部实现。

export { SessionPanels } from "./SessionPanels.tsx";
export type { PanelKind, SessionPanel, SessionPanelsProps } from "./SessionPanels.tsx";

export { TurnLimit } from "./TurnLimit.tsx";
export type { TurnLimitHandle, TurnLimitProps } from "./TurnLimit.tsx";
