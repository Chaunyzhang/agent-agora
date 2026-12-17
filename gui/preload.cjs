const { contextBridge, ipcRenderer } = require("electron");

const operation = action => async (...args) => {
  const result = await ipcRenderer.invoke("product", action, ...args);
  if (result.error) throw new Error(result.error);
  return result.value;
};

contextBridge.exposeInMainWorld("hubdek", {
  contacts: operation("contacts"),
  recent: operation("recent"),
  history: operation("history"),
  create: operation("create"),
  star: operation("star"),
  join: operation("join"),
  start: operation("start"),
  stop: operation("stop"),
  send: operation("send"),
  turn: operation("turn"),
  watch(after, receive) {
    ipcRenderer.removeAllListeners("product-event");
    ipcRenderer.on("product-event", (_, frame) => receive(frame));
    ipcRenderer.send("watch", after);
  },
});
