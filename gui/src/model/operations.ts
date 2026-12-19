import type { DesktopApi, Policy } from "../desktop/contract.ts";

// 业务面板和设置页按需发起的具名操作。参数、返回和失败方式与桌面契约一致。
// 不在此列的方法各有唯一入口，页面不得绕过：
// - 事件订阅、目录、最近对话、历史、发送、取消、立即发送、回执、处理经过、
//   创建、星标、加入、预热和释放资源由会话模型（createSessions）负责。
// - 外观偏好由 app 经 desktop/client 读写。
type Forwarded =
  // 会话详情与控制
  | "inspect" | "sessionSettings" | "updateSession" | "control"
  // 创建和详情里的工作区。登记须经系统窗口确认。
  | "workspaces" | "addWorkspace"
  // 协作权限。三项改动都须经系统窗口确认。
  | "permissions" | "changeRestriction" | "changePeerExecution" | "changePeerTurns"
  // 待核实请求。check 只核对，send 和 reply 沿用原请求号。
  | "pendingRequests" | "recoverRequest"
  // 本机接入
  | "localInspect" | "localApply" | "localStart";

export interface Operations extends Pick<DesktopApi, Forwarded> {
  /** 全局接力上限的当前快照，供额度控件作改动依据。目录不带策略时为 null。 */
  peerPolicy(): Promise<Policy | null>;
}

// 每项都是独立闭包，可以单独取出传递。返回对象不含原始接口。
export function createOperations(api: DesktopApi): Operations {
  return {
    inspect: (...args) => api.inspect(...args),
    sessionSettings: (...args) => api.sessionSettings(...args),
    updateSession: (...args) => api.updateSession(...args),
    control: (...args) => api.control(...args),

    workspaces: (...args) => api.workspaces(...args),
    addWorkspace: (...args) => api.addWorkspace(...args),

    permissions: (...args) => api.permissions(...args),
    changeRestriction: (...args) => api.changeRestriction(...args),
    changePeerExecution: (...args) => api.changePeerExecution(...args),
    changePeerTurns: (...args) => api.changePeerTurns(...args),

    pendingRequests: (...args) => api.pendingRequests(...args),
    recoverRequest: (...args) => api.recoverRequest(...args),

    localInspect: () => api.localInspect(),
    localApply: (...args) => api.localApply(...args),
    localStart: (...args) => api.localStart(...args),

    peerPolicy: async () => (await api.contacts()).policy ?? null,
  };
}
