// 仅类型。方法面以 gui/preload.cjs 为准，参数按 gui/main.js 的分派登记，
// 返回字段按现有页面实际读取的内容登记。类型不替代主进程的运行时校验。
//
// 失败有两种传回方式，页面不得混用：
// - 产品操作与外观偏好以 Error 拒绝，message 是 FailureCode。
// - 本机受管操作（local*、change*、addWorkspace）不拒绝，结果里带 error。

/** 后台给出的原因码，形如 session_busy。无法识别的系统错误一律为 disconnected。 */
export type FailureCode = string;
/** 事件游标和分页游标互不通用，都只能原样交回对应的方法。 */
export type Cursor = string;

// ── 联系人、消息与回执 ─────────────────────────────────────────────

export interface Contact {
  /** 打开聊天和星标用 contact_id，管理操作用 session_id，对话用 conversation_id。 */
  contact_id: string;
  session_id: string;
  conversation_id: string;
  name: string;
  starred?: boolean;
  /** agent 为自主发布，其余由后台代答发布。 */
  publisher?: string;
  state?: string;
  preparing?: boolean;
  connected?: boolean;
  joined?: boolean;
  receiving?: boolean;
  error?: FailureCode | null;
  blocked?: FailureCode | null;
  /** null 明确表示没有限制。缺失时不可推断执行权限。 */
  execution_blocked?: FailureCode | null;
  can_send?: boolean;
  /** 用户去程投递资格，不能据此放行普通执行。 */
  user_delivery_allowed?: boolean;
  can_wake?: boolean;
  /** 允许排队。是否默认排队另看 queue_by_default。 */
  can_queue?: boolean;
  /** 仅 true 表示默认排队。 */
  queue_by_default?: boolean;
  can_start?: boolean;
  can_stop?: boolean;
  can_join?: boolean;
  running_request_id?: string | null;
  interrupting_for?: string | null;
  /** 所在部门。组织成员才有这一项，平铺时为 null。 */
  node?: string | null;
  /** 是部门负责人。 */
  lead?: boolean;
}

export interface Profile {
  instance_id: string;
  agent: string;
}

/** 全局接力上限。受限列表不带这一项。 */
export interface Policy {
  version?: string;
  peer_turns?: number;
}

/** 组织里的一个部门。 */
export interface OrganizationNode {
  id: string;
  name: string;
  parent: string | null;
  order: number;
}

/** 后台配置的组织。平铺时 nodes 为空。 */
export interface Organization {
  template: string;
  nodes: OrganizationNode[];
}

export interface Directory {
  contacts: Contact[];
  profiles: Profile[];
  policy?: Policy | null;
  /** 没有配置组织时不出现。 */
  organization?: Organization;
}

export type TurnStatus =
  | "sending" | "unconfirmed" | "stored" | "queued" | "running" | "reply_pending"
  | "stored_only" | "completed" | "unknown" | "failed" | "replied";

/** 一条本人原消息的执行回执。request_id 由页面生成，重试沿用原号。 */
export interface Turn {
  contact_id: string;
  conversation_id: string;
  message_id: string;
  request_id: string;
  status: TurnStatus;
  stored?: boolean;
  seq?: number;
  publisher?: string;
  error?: FailureCode | null;
  notice?: FailureCode | null;
  reply_id?: string | null;
}

export interface PeerLink {
  from: string;
  to: string;
  direction: "incoming" | "outgoing";
}

export interface Message {
  id: string;
  contact_id: string;
  conversation_id: string;
  seq: number;
  mine: boolean;
  content: string;
  created_at: string | number;
  reply_to?: string | null;
  /** 其他会话之间的往来。收发双方各显示一次，不进入个人最近列表。 */
  peer?: PeerLink;
  turn?: Turn;
}

export interface RecentConversation {
  contact_id: string;
  last: Message;
}

export interface RecentPage {
  conversations: RecentConversation[];
  next_cursor?: Cursor | null;
}

export interface HistoryPage {
  contact_id: string;
  conversation_id: string;
  messages: Message[];
  next_cursor?: Cursor | null;
}

/** 取消和立即发送只表示请求已受理，结果以后续回执为准。 */
export interface Acknowledgement {
  requested?: boolean;
}

// ── 事件 ───────────────────────────────────────────────────────────

// 每种事件各占一个成员，type 都是单一字面量，正反两个方向都能按 type 收窄。
export interface Sequenced {
  cursor?: Cursor;
}
export interface ReadyFrame extends Sequenced {
  type: "ready";
}
/** 收到后须重读快照。在线重置之后不会再发 ready。 */
export interface ResetFrame extends Sequenced {
  type: "reset";
}
export interface SessionResetFrame extends Sequenced {
  type: "session_reset";
}
/** 由主进程在事件流结束时补发，没有游标。 */
export interface DisconnectedFrame {
  type: "disconnected";
  error?: "runtime_mismatch";
}
export interface ContactFrame extends Sequenced {
  type: "contact";
  contact: Contact;
}
export interface MessageFrame extends Sequenced {
  type: "message";
  message: Message;
}
/** 其他会话之间的往来，收发双方各收到一次。 */
export interface PeerMessageFrame extends Sequenced {
  type: "peer_message";
  message: Message;
}
export interface TurnFrame extends Sequenced {
  type: "turn";
  turn: Turn;
}
/** 流式预览不是正式消息。mode 为 append 时接在上一段之后，否则替换。 */
export interface PreviewFrame extends Sequenced {
  type: "preview";
  contact_id: string;
  conversation_id: string;
  message_id: string;
  text: string;
  mode?: string;
}
/** 携带产品内容的事件。连接状态类事件由窗口连接管理者单独处理。 */
export type ProductFrame = ContactFrame | MessageFrame | PeerMessageFrame | TurnFrame | PreviewFrame;
export type DesktopEvent = ReadyFrame | ResetFrame | SessionResetFrame | DisconnectedFrame | ProductFrame;

// ── 处理经过 ───────────────────────────────────────────────────────

export interface RunRecord {
  run_id?: string;
  session_id?: string;
  status?: string;
  error_code?: FailureCode | null;
  /** null 表示仍未解除，未提供表示无法核实。 */
  released_at?: string | number | null;
}

export interface ActivityAttempt {
  id: string;
  from: string;
  to: string;
  action: string;
  parent_id?: string | null;
  message_id?: string;
  reply_to?: string | null;
  delivery?: string;
  relay?: string;
  reason?: FailureCode | null;
  received?: boolean | null;
  run?: RunRecord | null;
}

/** 工具报告和平台动作来自不同的观察位置，不能逐项配对。 */
export interface ToolRun {
  session_id: string;
  run_id: string;
  output: boolean | null;
  finished: boolean;
  unidentified: boolean;
  truncated: boolean;
  tools: {
    id: string;
    name?: string;
    status: "approval_only" | "started" | "updated" | "completed" | "failed";
    approval?: "allowed" | "denied";
  }[];
  actions: {
    id: string;
    name: string;
    stage: "start" | "check" | "prepare" | "authorize" | "recheck" | "execute" | "result";
    status: "started" | "rejected" | "failed" | "completed";
    error?: string;
    attempt_id?: string;
  }[];
}

export interface RequestActivity {
  request_id: string;
  state: string;
  root_run: RunRecord | null;
  attempts: ActivityAttempt[];
  tool_activity?: { state: string; runs: ToolRun[] };
}

// ── 会话详情、控制与工作区 ─────────────────────────────────────────

export interface ControlAction {
  name: string;
  values?: unknown[];
  current?: string;
}

export interface WorkspaceState {
  source?: string;
  name?: string;
  status?: string;
  session_ids?: string[];
}

export interface SessionInspection {
  actions?: ControlAction[];
  control_enabled?: boolean;
  can_control?: boolean;
  control_blocked?: FailureCode | null;
  workspace?: WorkspaceState | null;
  last_run?: RunRecord | null;
}

export type ControlName = "model" | "compact";

export interface ControlResult {
  session_id?: string;
  status?: string;
  code?: FailureCode | null;
  error_code?: FailureCode | null;
}

export interface SessionSettingsValues {
  title: string | null;
  auto_start: boolean;
  join_communication: boolean;
}
export type SessionSettingsPatch = Partial<SessionSettingsValues>;

export interface SessionSettings {
  session_id: string;
  instance_id?: string;
  settings: SessionSettingsValues;
  can_edit?: boolean;
  can_change_communication?: boolean;
  blocked?: FailureCode | null;
  connected?: boolean;
  joined?: boolean;
  receiving?: boolean;
}

export interface WorkspaceChoice {
  workspace_id: string;
  name: string;
  status: string;
}

export interface WorkspaceCatalog {
  default_workspace: { source: string; status: string };
  workspaces: WorkspaceChoice[];
}

/** 登记须经系统窗口确认。取消、拒绝和版本冲突都在 error 里。 */
export interface WorkspaceAddition {
  workspace_id?: string;
  error?: FailureCode;
}

// ── 协作权限 ───────────────────────────────────────────────────────

export interface PermissionAction {
  blocked?: FailureCode | null;
  granted?: boolean | null;
  registered?: boolean | null;
  path?: boolean | null;
  approval?: string;
}

export interface PermissionEndpoint {
  host_reply: { allowed?: boolean | null; blocked?: FailureCode | null; source?: string };
  execution_blocked?: FailureCode | null;
  workspace_blocked?: FailureCode | null;
  joined?: boolean | null;
  connected?: boolean | null;
  receiving?: boolean | null;
  model_tools?: string;
}

/** 一个方向的权限快照。改动时须交回读取时的 version 和原值。 */
export interface PeerPermissions {
  session_id: string;
  target_session_id: string;
  restricted: boolean;
  version?: string;
  management_blocked?: FailureCode | null;
  effective?: string;
  actions: Record<"discover" | "send" | "reply", PermissionAction>;
  relay?: (Policy & { blocked?: FailureCode | null }) | null;
  execution?: { allowed?: boolean; version?: string } | null;
  source: PermissionEndpoint;
  target: PermissionEndpoint;
}

/** 本机受管改动的回执。成功时带回已生效的值和新版本，取消、拒绝和冲突都在 error 里。 */
export interface DirectionChange {
  session_id?: string;
  target_session_id?: string;
  version?: string;
  error?: FailureCode;
}
export interface RestrictionChange extends DirectionChange {
  restricted?: boolean;
}
export interface ExecutionChange extends DirectionChange {
  allowed?: boolean;
}
export interface TurnsChange {
  peer_turns?: number;
  version?: string;
  error?: FailureCode;
}

// ── 恢复 ───────────────────────────────────────────────────────────

export interface SendIntent {
  wake: boolean;
  queue: boolean;
  delivery_only: boolean;
  read_workspace: boolean;
}

export interface PendingRequest {
  turn: Turn;
  intent?: SendIntent | null;
  /** 实际受限为仅保存，可能比最初的发送选择更严格。 */
  storage_only?: boolean;
  blocked?: FailureCode | null;
  /** send 重交原消息，reply 补交已生成的代答。 */
  retry?: string | null;
}

export interface PendingPage {
  requests: PendingRequest[];
  next_cursor?: Cursor | null;
}

/** check 只核对。send 须带完整原文，check 与 reply 不得带正文。 */
export type RecoveryOperation = "check" | "send" | "reply";

// ── 本机接入 ───────────────────────────────────────────────────────

export interface LocalProfile {
  instance_id: string;
  agent: string;
  enabled?: boolean;
  available?: boolean;
}

/** state 取 empty、configured、running、external、unavailable 之一。 */
export interface LocalHost {
  state: string;
  profiles: LocalProfile[];
  version?: string;
  error?: FailureCode;
  can_manage?: boolean;
  manage_error?: FailureCode;
  can_restrict?: boolean;
  can_set_execution?: boolean;
  can_set_turns?: boolean;
  positive_limit_blocked?: FailureCode;
}

// ── 本机外观偏好 ───────────────────────────────────────────────────

/**
 * 外观选项的编号。小写字母开头，只含小写字母、数字和连字符，最长 32 个字符。
 * 主进程只核对格式，是否认识这个编号由页面按登记清单判断。
 */
export type AppearanceId = string;

/** 单个页面的视图和配色。 */
export interface AppearancePage {
  view: AppearanceId;
  palette: AppearanceId;
}

/** 只保存这些选择。不含路径、脚本、样式正文和产品权限字段。 */
export interface Appearance {
  /** 皮肤 */
  theme: AppearanceId;
  /** 疏密 */
  layout: AppearanceId;
  effect: AppearanceId;
  performance: AppearanceId;
  /** 骨架 */
  shell: AppearanceId;
  /** 聊天背景 */
  background: AppearanceId;
  /** 按页面编号保存，最多 32 页。 */
  pages: Record<AppearanceId, AppearancePage>;
}

/**
 * 读出的偏好。从未保存过的项不出现。
 * 格式不符或不属于外观偏好的内容已被主进程丢弃，此时 dropped 为 true，其余各项照常给出。
 */
export interface StoredAppearance {
  value: Partial<Appearance>;
  dropped: boolean;
}

// ── 方法 ───────────────────────────────────────────────────────────

/** window.hubdek 提供产品操作、本机管理、事件订阅和外观设置。 */
export interface DesktopApi {
  // 目录、列表、历史与事件
  contacts(): Promise<Directory>;
  recent(cursor?: Cursor | null): Promise<RecentPage>;
  history(contactId: string, cursor?: Cursor | null): Promise<HistoryPage>;
  /** 再次调用会替换既有监听。每个窗口只由连接管理者调用。 */
  watch(after: Cursor | undefined, receive: (event: DesktopEvent) => void): void;

  // 发送、干预与回执
  send(contactId: string, requestId: string, content: string, deliveryOnly?: boolean): Promise<Turn>;
  cancel(requestId: string): Promise<Acknowledgement>;
  sendNow(requestId: string, interruptRequestId: string): Promise<Acknowledgement>;
  turn(requestId: string): Promise<Turn>;
  requestActivity(requestId: string): Promise<RequestActivity>;

  // 会话生命周期与详情
  create(instanceId: string, title: string, requestId: string, workspaceId?: string): Promise<Contact>;
  star(contactId: string, starred: boolean): Promise<unknown>;
  inspect(sessionId: string): Promise<SessionInspection>;
  sessionSettings(sessionId: string): Promise<SessionSettings>;
  updateSession(sessionId: string, expected: SessionSettingsValues, changes: SessionSettingsPatch,
    expectedJoined?: boolean): Promise<unknown>;
  join(sessionId: string): Promise<Contact>;
  start(sessionId: string): Promise<Contact>;
  stop(sessionId: string): Promise<Contact>;
  /** model 须带目标模型，compact 不得带值。 */
  control(sessionId: string, requestId: string, control: ControlName, value?: string): Promise<ControlResult>;

  // 工作区
  workspaces(instanceId: string): Promise<WorkspaceCatalog>;
  addWorkspace(version: string, instanceId: string): Promise<WorkspaceAddition>;

  // 协作权限
  permissions(sessionId: string, targetSessionId: string): Promise<PeerPermissions>;
  changeRestriction(version: string, from: string, to: string, revision: string,
    previous: boolean): Promise<RestrictionChange>;
  changePeerExecution(version: string, from: string, to: string, revision: string,
    previous: boolean): Promise<ExecutionChange>;
  changePeerTurns(version: string, revision: string, previous: number, turns: number): Promise<TurnsChange>;

  // 恢复
  pendingRequests(sessionId: string, cursor?: Cursor | null): Promise<PendingPage>;
  recoverRequest(sessionId: string, requestId: string, operation: RecoveryOperation,
    content?: string): Promise<PendingRequest>;

  // 本机接入
  localInspect(): Promise<LocalHost>;
  localApply(version: string, enabled: readonly string[]): Promise<LocalHost>;
  localStart(version: string): Promise<LocalHost>;

  // 本机外观偏好，不经过产品服务
  readAppearance(): Promise<StoredAppearance>;
  saveAppearance(value: Appearance): Promise<Appearance>;
  /** 打开系统文件窗口选聊天背景图片。返回图片编号；用户取消时返回 null。页面拿不到文件路径。 */
  pickBackground(): Promise<AppearanceId | null>;
}
