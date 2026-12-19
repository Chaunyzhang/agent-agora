const { contextBridge, ipcRenderer } = require("electron");

const operation = action => async (...args) => {
  const result = await ipcRenderer.invoke("product", action, ...args);
  if (result.error) throw new Error(result.error);
  return result.value;
};
// 外观偏好走固定的本机通道，不带产品操作名。参数由主进程校验。
const appearance = async (channel, ...args) => {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result.error) throw new Error(result.error);
  return result.value;
};

contextBridge.exposeInMainWorld("hubdek", {
  contacts: operation("contacts"),
  recent: operation("recent"),
  inspect: operation("inspect"),
  permissions: operation("permissions"),
  changeRestriction: (version, from, to, revision, previous) =>
    ipcRenderer.invoke("local-peer-restriction", version, from, to, revision, previous),
  changePeerExecution: (version, from, to, revision, previous) =>
    ipcRenderer.invoke("local-peer-execution", version, from, to, revision, previous),
  changePeerTurns: (version, revision, previous, turns) =>
    ipcRenderer.invoke("local-peer-turns", version, revision, previous, turns),
  history: operation("history"),
  create: operation("create"),
  workspaces: operation("workspaces"),
  addWorkspace: (version, instance) => ipcRenderer.invoke("local-workspace", version, instance),
  star: operation("star"),
  sessionSettings: operation("session_settings"),
  updateSession: operation("update_session"),
  join: operation("join"),
  start: operation("start"),
  stop: operation("stop"),
  send: operation("send"),
  cancel: operation("cancel"),
  control: operation("control"),
  sendNow: operation("send_now"),
  turn: operation("turn"),
  pendingRequests: operation("pending_requests"),
  recoverRequest: operation("recover_request"),
  requestActivity: operation("request_activity"),
  watch(after, receive) {
    ipcRenderer.removeAllListeners("product-event");
    ipcRenderer.on("product-event", (_, frame) => receive(frame));
    ipcRenderer.send("watch", after);
  },
  localInspect: () => ipcRenderer.invoke("local-inspect"),
  localApply: (version, enabled) => ipcRenderer.invoke("local-apply", version, enabled),
  localStart: version => ipcRenderer.invoke("local-start", version),
  readAppearance: () => appearance("appearance-read"),
  saveAppearance: value => appearance("appearance-save", value),
  pickBackground: () => appearance("appearance-background"),
});
