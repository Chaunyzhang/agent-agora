// 页面只从这里取模型的类型和方法。app 创建会话模型与操作集合，各功能拿所需的快照和操作。
// 不导出 DesktopApi、事件帧和 createActivity：订阅和处理经过在每个窗口只有会话模型这一份。

export { createSessions, later } from "./sessions.ts";
export type {
  Cancellation, Chat, Connection, Draft, Interrupt, ManageAction, Sessions, SessionsData,
} from "./sessions.ts";

export { originalRequest } from "./activity.ts";
export type { Activity, ActivityEntry } from "./activity.ts";

export { createOperations } from "./operations.ts";
export type { Operations } from "./operations.ts";

export {
  activityLabels, deliveryHint, hasExecution, hint, occupancy, presence, queueHint, runResult, turnLabel, workspaceBlocks,
} from "./labels.ts";
export type {
  ActivityLabels, ActivityReading, ActivityStep, DeliveryTarget, Presence, TurnReceipt,
} from "./labels.ts";

export { failureCode } from "./failure.ts";

// 各种视图共用的规则。组件只负责绘制，判断都在这里。
export { directoryView } from "./rules/directory.ts";
export type { DirectoryQuery, DirectoryView } from "./rules/directory.ts";
export {
  allContacts, branches, categoryNode, categoryTitle, contactGroups, knownCategory, nodeCategory, starredContacts, subtree,
  treeGroups,
} from "./rules/organization.ts";
export type { Branch, GroupCounts, TreeGroup } from "./rules/organization.ts";
export { evidenceView } from "./rules/evidence.ts";
export type { EvidenceView } from "./rules/evidence.ts";
export { executing } from "./rules/execution.ts";
export { sendPlan } from "./rules/delivery.ts";
export type { SendPlan } from "./rules/delivery.ts";
export { cancelAction, peerLabel, stampLabel } from "./rules/receipt.ts";
export type { CancelAction } from "./rules/receipt.ts";
export {
  changeProblem, commit, display, facts, flag, hasVersion, managedHost, readOnlyReason,
} from "./rules/permissions.ts";
export type { Fact } from "./rules/permissions.ts";
export { workspaceProblem, workspaceStatus, workspaceSummary } from "./rules/workspaces.ts";

// 页面用到的数据形状。功能模块不直接导入 desktop 目录。
export type {
  ActivityAttempt, Appearance, AppearanceId, AppearancePage, StoredAppearance,
  Contact, ControlAction, ControlName, ControlResult, Cursor, ExecutionChange, FailureCode, LocalHost, LocalProfile,
  Message, Organization, OrganizationNode, PeerLink, PeerPermissions, PendingPage, PendingRequest, PermissionAction,
  PermissionEndpoint, Policy, Profile, RecoveryOperation, RequestActivity, RestrictionChange, RunRecord, SendIntent, SessionInspection,
  SessionSettings, SessionSettingsPatch, SessionSettingsValues, Turn, TurnsChange, TurnStatus, WorkspaceAddition,
  WorkspaceCatalog, WorkspaceChoice, WorkspaceState,
} from "../desktop/contract.ts";
