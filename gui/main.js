import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { productClient } from "../product/client.mjs";
import { configureDesktop, desktopHome } from "./startup.js";

const page = join(import.meta.dirname, "index.html");
configureDesktop(app);
const client = connect();

function connect() {
  try {
    return productClient(desktopHome());
  } catch (error) {
    const hint = {
      ambiguous_home: "检测到 .hubdek 和 .agora 两个目录。请用 HUBDEK_HOME 指定后台正在使用的目录。",
      conflicting_configuration: "HUBDEK_HOME 与 AGORA_HOME 不一致。请只设置一个，或让两者取值相同。",
      invalid_home: "数据目录不能为空。请指定 HUBDEK_HOME 或取消空的目录配置。",
    }[error.message];
    if (!hint) throw error;
    const message = `${hint}（${error.message}）`;
    console.error(message);
    dialog.showErrorBox(`${app.name} 无法启动`, message);
    app.exit(1);
  }
}

const streams = new Map();

function local({ sender, senderFrame }) {
  return senderFrame && senderFrame === sender.mainFrame && senderFrame.url === pathToFileURL(page).href;
}

// 仅接收本地页面的产品操作。连接、路径、授权均不交给页面。
const operations = {
  contacts: () => ({}),
  recent: cursor => ({ limit: 50, cursor }),
  history: (contact_id, cursor) => ({ target: { contact_id }, cursor, limit: 50 }),
  create: (instance_id, title, request_id) => ({ instance_id, title, request_id }),
  star: (contact_id, starred) => ({ contact_id, starred }),
  join: session_id => ({ session_id }),
  start: session_id => ({ session_id }),
  stop: session_id => ({ session_id }),
  send: (contact_id, request_id, content) => ({ target: { contact_id }, request_id, content }),
  turn: request_id => ({ request_id }),
};

ipcMain.handle("product", async (event, action, ...args) => {
  if (!local(event) || !Object.hasOwn(operations, action)) return { error: "forbidden" };
  try {
    return { value: await client.call({ action, ...operations[action](...args) }) };
  } catch (error) {
    return { error: /^[a-z_]+$/.test(error.message) ? error.message : "disconnected" };
  }
});

function disconnect(sender) {
  streams.get(sender)?.abort();
  streams.delete(sender);
}

ipcMain.on("watch", async (event, after) => {
  if (!local(event)) return;
  const { sender, senderFrame } = event;
  disconnect(sender);
  const stream = new AbortController();
  streams.set(sender, stream);
  try {
    for await (const frame of client.events({ after, signal: stream.signal })) {
      if (stream.signal.aborted) return;
      senderFrame.send("product-event", frame);
    }
  } catch {
    // 连接中断和正常结束都交给窗口从已处理的游标重连。
  } finally {
    if (!stream.signal.aborted) {
      streams.delete(sender);
      if (!sender.isDestroyed()) senderFrame.send("product-event", { type: "disconnected" });
    }
  }
});

function createWindow() {
  const window = new BrowserWindow({
    title: app.name,
    width: 1200,
    height: 800,
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  const view = window.webContents;
  view.setWindowOpenHandler(() => ({ action: "deny" }));
  view.on("will-navigate", event => event.preventDefault());
  view.on("did-start-loading", () => disconnect(view));
  view.once("destroyed", () => disconnect(view));
  window.center();
  window.loadFile(page);
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
