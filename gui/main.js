import { app, BrowserWindow, dialog, ipcMain, protocol } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { productClient } from "../product/client.mjs";
import { createLocalLauncher } from "../product/local-launch.mjs";
import { appearanceStore } from "./appearance-store.js";
import { backgroundScheme, backgroundStore } from "./background-store.js";
import { localAccess } from "./local-access.js";
import { configureDesktop, desktopHome } from "./startup.js";

// 页面只从 Vite 构建产物加载。窗口加载和来源校验使用同一个文件。
const page = join(import.meta.dirname, "dist", "renderer", "index.html");
configureDesktop(app);
const { client, launcher } = connect();
// 完整记录的分页与订阅使用同一视图。最近对话仍由个人接口提供。
const recordView = "session";

function connect() {
  try {
    const directory = desktopHome();
    return { client: productClient(directory), launcher: createLocalLauncher({ directory }) };
  } catch (error) {
    const hint = {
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
  inspect: session_id => ({ session_id }),
  permissions: (session_id, target_session_id) => ({ session_id, target_session_id }),
  history: (contact_id, cursor) => ({ target: { contact_id }, view: recordView, cursor, limit: 25 }),
  workspaces: instance_id => ({ instance_id }),
  create(instance_id, title, request_id, workspace_id) {
    if (workspace_id !== undefined && (typeof workspace_id !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(workspace_id))) throw Error("invalid_request");
    return { instance_id, title, request_id, workspace_id };
  },
  star: (contact_id, starred) => ({ contact_id, starred }),
  session_settings: session_id => ({ session_id }),
  update_session(session_id, expected, changes, expected_joined) {
    if (expected_joined !== undefined && typeof expected_joined !== "boolean") throw new Error("invalid_request");
    return { session_id, expected, changes, ...(expected_joined === undefined ? {} : { expected_joined }) };
  },
  join: session_id => ({ session_id }),
  start: session_id => ({ session_id }),
  stop: session_id => ({ session_id }),
  send: (contact_id, request_id, content, deliveryOnly) => ({
    target: { contact_id }, request_id, content,
    ...(deliveryOnly === true ? { delivery_only: true } : {}),
  }),
  cancel: request_id => ({ request_id }),
  control(session_id, request_id, control, value) {
    if (control === "model" && typeof value === "string" && value) return { session_id, request_id, control, value };
    if (control === "compact" && value === undefined) return { session_id, request_id, control };
    throw new Error("invalid_request");
  },
  send_now: (request_id, interrupt_request_id) => ({ request_id, interrupt_request_id }),
  turn: request_id => ({ request_id }),
  pending_requests: (session_id, cursor) => ({ session_id, limit: 25, cursor }),
  recover_request(session_id, request_id, operation, content) {
    if (operation === "send" && typeof content === "string" && content.trim()) {
      return { session_id, request_id, operation, content };
    }
    if ((operation === "check" || operation === "reply") && content === undefined) {
      return { session_id, request_id, operation };
    }
    throw Error("invalid_request");
  },
  request_activity: request_id => ({ request_id, view: recordView }),
};

ipcMain.handle("product", async (event, action, ...args) => {
  if (!local(event) || !Object.hasOwn(operations, action)) return { error: "forbidden" };
  try {
    return { value: await client.call({ action, ...operations[action](...args) }) };
  } catch (error) {
    return { error: /^[a-z_]+$/.test(error.message) ? error.message : "disconnected" };
  }
});

// 外观偏好只存本机 Electron 用户目录，不经过产品接口。页面不能指定文件、路径或额外字段。
const appearance = appearanceStore(() => app.getPath("userData"));
function appearanceHandler(channel, run) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!local(event)) return { error: "forbidden" };
    try {
      return { value: await run(...args) };
    } catch (error) {
      return { error: /^[a-z_]+$/.test(error?.message) ? error.message : "appearance_unavailable" };
    }
  });
}
// 聊天背景图片。系统文件窗口在主进程打开，图片复制进用户目录，页面只拿到编号。
const backgrounds = backgroundStore(() => app.getPath("userData"));
appearanceHandler("appearance-read", appearance.read);
// 新偏好整份写好后，才回收被替换、不再引用的背景图片。写偏好失败时不回收，旧配置仍能显示原图。
appearanceHandler("appearance-save", async (...args) => {
  const saved = await appearance.save(...args);
  await backgrounds.commit(saved.background);
  return saved;
});
ipcMain.handle("appearance-background", async event => {
  if (!local(event)) return { error: "forbidden" };
  const parent = BrowserWindow.fromWebContents(event.sender);
  if (!parent) return { error: "forbidden" };
  try {
    const id = await backgrounds.pick(async () => {
      const selection = await dialog.showOpenDialog(parent, {
        title: "选择聊天背景图片", properties: ["openFile"],
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
      });
      return selection.canceled ? null : selection.filePaths[0];
    });
    return { value: id };
  } catch (error) {
    return { error: /^[a-z_]+$/.test(error?.message) ? error.message : "background_unavailable" };
  }
});

const access = localAccess(launcher, async (options, { sender }) => {
  const parent = BrowserWindow.fromWebContents(sender);
  if (!parent) return false;
  const result = await dialog.showMessageBox(parent, options);
  return result.response === 1 && !parent.isDestroyed();
});

// 同一页面重载时 Electron 可能复用主框架和 URL。
const documents = new WeakMap();
function documentToken(event) {
  const { sender, senderFrame } = event;
  const doc = documents.get(sender);
  if (!doc || doc.frame !== senderFrame || !local(event)) return;
  // 跳转被阻止时没有提交事件。只在原页面再次请求且主框架已空闲时签发新令牌。
  if (!doc.token && !sender.isLoadingMainFrame()) doc.token = {};
  return doc.token;
}
function localHandler(channel, run) {
  ipcMain.handle(channel, async (event, ...args) => {
    const sender = event.sender;
    try {
      const current = documentToken(event);
      const valid = () => !!current && !sender.isDestroyed() && current === documents.get(sender)?.token && local(event);
      if (valid()) {
        const result = await run({ sender, valid }, ...args);
        if (valid()) return result;
      }
    } catch { /* 不将系统错误或路径传到页面。 */ }
    return { state: "unavailable", profiles: [], version: "", error: "restricted_launch" };
  });
}
// 本次受管启动已明确拒绝正上限。归零、方向权限和其他管理操作不受此提示影响。
const limitErrors = ["installation_changed", "acp_isolation_required"];
let refusedLimit;
function limitBlock(host) {
  const reason = host.manage_error ?? host.error;
  if (limitErrors.includes(reason)) return reason;
  return refusedLimit?.version === host.version ? refusedLimit?.error : undefined;
}
localHandler("local-inspect", async () => {
  const host = await access.inspect();
  return { ...host, can_restrict: typeof launcher.setPeerRestriction === "function",
    can_set_execution: typeof launcher.setPeerExecution === "function",
    can_set_turns: typeof launcher.setPeerTurns === "function", positive_limit_blocked: limitBlock(host) };
});
// 产品核对失败和受信文档失效分开处理。未知错误不向页面转发原文。
function permissionError(code) {
  const known = ["not_found", "closing", "disconnected", "forbidden", "invalid_request", "version_conflict",
    "cancelled", "restricted_launch", "missing_authority", "launch_busy", "service_unconfirmed", ...limitErrors];
  return { error: known.includes(code) ? code : "unconfirmed" };
}
// 入口与可写字段在主进程固定。页面只能提供当前快照和新上限。
function permissionHandler(channel, field, write) {
  localHandler(channel, (event, ...args) => changePermission(event, field, write, ...args).catch(error => {
    const disconnected = ["ECONNRESET", "ECONNREFUSED", "ENOENT", "EPIPE", "ETIMEDOUT", "ERR_STREAM_PREMATURE_CLOSE"]
      .includes(error?.code);
    return permissionError(disconnected ? "disconnected" : error?.message);
  }));
}
permissionHandler("local-peer-restriction", "restricted", launcher.setPeerRestriction);
permissionHandler("local-peer-execution", "allowed", launcher.setPeerExecution);
permissionHandler("local-peer-turns", "peer_turns", launcher.setPeerTurns);

function permissionPrompt(field, previous, next, pair, names) {
  const options = (action, lines, button = action) => ({
    type: "question", message: action + "？", detail: lines.join("\n\n"),
    buttons: ["取消", button], cancelId: 0, defaultId: 0, noLink: true,
  });
  if (field === "peer_turns") {
    return options("更改全局追加执行上限", [
      `上限从 ${previous} 次改为 ${next} 次，对所有新请求生效。每个请求共用一份额度，范围 0–32，默认 0。`,
      "设为 0 时不再追加执行。收发和各方向的触发权限保持不变。",
      ...(next > 0 ? ["确认即表示我已核实 ACP 新建和恢复会话的隔离条件，包括权限、目录、网络和其他工具。追加执行可能产生费用。"] : []),
    ], next > 0 ? "已核实隔离，确认设置" : "设为 0");
  }
  // 不让会话名伪造下一行或反转方向。编号也按原值转义显示。
  const literal = value => JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  const label = id => literal(names.get(id)) + "（" + literal(id) + "）";
  const parties = ["发起方  " + label(pair.session_id), "接收方  " + label(pair.target_session_id)];
  if (field === "allowed") {
    return options(next ? "允许此方向触发执行" : "禁止此方向触发执行", [...parties,
      "只改此方向的触发权限。发送、回复、反向权限和全局上限不变。",
      next ? "触发执行还需有可用额度并符合实时收件等条件。" : "将阻止未启动的执行，已运行的执行不会被取消。",
    ]);
  }
  return options(next ? "限制发送和回复" : "解除额外限制", [...parties,
    "只影响该方向此后进入授权检查的 Hubdek 发送和回复。反向、执行权限、后台代答、发现和已授权的在途操作均不变。",
    "解除额外限制也不会放宽原有授权。"]);
}

const validTurns = n => Number.isInteger(n) && n >= 0 && n <= 32;
async function changePermission({ sender, valid: documentValid }, field, write, version, ...args) {
  const denied = { error: "forbidden" };
  const parent = BrowserWindow.fromWebContents(sender);
  const valid = () => documentValid() && !!parent && !parent.isDestroyed();
  const global = field === "peer_turns";
  if (!valid() || typeof write !== "function" || args.length !== (global ? 3 : 4)) return denied;
  const [session_id, target_session_id] = global ? [] : args.splice(0, 2);
  const [revision, previous, turns] = args;
  const id = v => typeof v === "string" && !!v;
  if (!id(version) || !id(revision) || (!global && (!id(session_id) || !id(target_session_id) ||
      session_id === target_session_id))) return denied;
  if (global ? !validTurns(previous) || !validTurns(turns) || previous === turns : typeof previous !== "boolean") {
    return { error: "invalid_request" };
  }
  const host = await launcher.inspect();
  if (!valid() || host.state !== "running") return denied;
  if (host.can_manage !== true) return limitErrors.includes(host.manage_error) ? permissionError(host.manage_error) : denied;
  if (host.version !== version) return { error: "version_conflict" };
  const blocked = global && turns > 0 && limitBlock(host);
  if (blocked) return permissionError(blocked);
  let snapshot, pair, names;
  if (global) {
    // 全局策略由宿主提供。受限列表没有 policy，不能借某一方向的快照代替。
    snapshot = (await client.call({ action: "contacts" })).policy;
    if (!snapshot || !id(snapshot.version) || !validTurns(snapshot.peer_turns)) return denied;
  } else {
    pair = { session_id, target_session_id };
    const [{ contacts }, current] = await Promise.all([
      client.call({ action: "contacts" }), client.call({ action: "permissions", ...pair }),
    ]);
    names = new Map(contacts.map(c => [c.session_id, c.name]));
    if (!names.has(session_id) || !names.has(target_session_id) || current.management_blocked !== null ||
        current.session_id !== session_id || current.target_session_id !== target_session_id ||
        current.effective !== "next_authorization") return denied;
    snapshot = field === "allowed" ? current.execution : current;
  }
  if (!valid()) return denied;
  if (snapshot?.version !== revision || snapshot[field] !== previous) return { error: "version_conflict" };
  const next = global ? turns : !previous;
  const expected = { version: revision, [field]: previous };
  const change = global ? { peer_turns: next } : { ...pair, [field]: next };
  const matches = value => Object.keys(change).every(key => value?.[key] === change[key]);
  const result = await write.call(launcher, { version, ...change, expected }, {
    valid,
    async confirm(proposed) {
      if (!valid() || !matches(proposed)) return false;
      const reply = await dialog.showMessageBox(parent, permissionPrompt(field, previous, next, pair, names));
      return valid() && reply.response === 1;
    },
  });
  if (result?.error) {
    if (global && turns > 0 && limitErrors.includes(result.error)) refusedLimit = { version, error:result.error };
    return permissionError(result.error);
  }
  if (!matches(result) || typeof result.version !== "string" || !result.version) return { error: "unconfirmed" };
  return { ...change, version: result.version };
}
localHandler("local-apply", (event, version, enabled) => access.apply(version, enabled, event));
localHandler("local-start", (event, version) => access.start(version, event));
localHandler("local-workspace", async ({ sender, valid }, version, instance_id) => {
  const parent = BrowserWindow.fromWebContents(sender);
  const denied = { error: "restricted_launch" };
  if (!parent || typeof version !== "string" || !version || typeof instance_id !== "string" ||
      !launcher.addWorkspace) return denied;
  const current = await launcher.inspect();
  if (!valid()) return denied;
  if (current.can_manage !== true) {
    const code = current.manage_error;
    return ["missing_authority", "external_service", "not_configured", "installation_unavailable",
      "installation_changed", "service_unconfirmed"].includes(code) ? { error: code } : denied;
  }
  if (current.state !== "running" ||
      !current.profiles.some(p => p.enabled && p.instance_id === instance_id)) return denied;
  if (current.version !== version) return { error: "version_conflict" };
  const result = await launcher.addWorkspace({ version, instance_id }, {
    valid,
    async choose() {
      if (!valid()) return;
      const selection = await dialog.showOpenDialog(parent, { title: "选择工作区目录", properties: ["openDirectory"] });
      if (valid() && !selection.canceled) return selection.filePaths[0];
    },
    async confirm({ path, instance_id: profile }) {
      if (!valid() || profile !== instance_id) return false;
      const answer = await dialog.showMessageBox(parent, {
        type: "question", message: "为此启动配置登记目录？",
        detail: ["启动配置  " + profile, "目录  " + path,
          "仅供该配置的新会话选择。共用目录的会话可能看到或改写同一文件。不会更改现有会话或额外授予工具权限。"].join("\n\n"),
        buttons: ["取消", "登记目录"], defaultId: 0, cancelId: 0, noLink: true,
      });
      return valid() && answer.response === 1;
    },
  });
  if (result.error) return /^[a-z_]+$/.test(result.error) ? { error: result.error } : denied;
  return { workspace_id: result.workspace_id };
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
  let mismatch = false;
  try {
    for await (const frame of client.events({ view: recordView, after, signal: stream.signal })) {
      if (stream.signal.aborted) return;
      senderFrame.send("product-event", frame);
    }
  } catch (error) {
    mismatch = error?.message === "runtime_mismatch";
  } finally {
    if (!stream.signal.aborted) {
      streams.delete(sender);
      if (!sender.isDestroyed()) senderFrame.send("product-event", { type: "disconnected",
        ...(mismatch && { error: "runtime_mismatch" }) });
    }
  }
});

function createWindow() {
  // 缺少构建产物时明确停止，不回退到旧页面或其他来源。
  if (!existsSync(page)) {
    const message = "缺少页面构建产物 dist/renderer/index.html。请在 gui 目录运行 npm run build 后重新启动。";
    console.error(message);
    dialog.showErrorBox(`${app.name} 无法启动`, message);
    app.exit(1);
    return;
  }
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
  let committedFrame;
  // 从主文档开始切换到新文档提交，旧页面仍能发 IPC，此时不给任何页面启动权限。
  view.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    documents.delete(view);
  });
  view.on("will-navigate", event => {
    event.preventDefault();
    if (committedFrame && event.frame === committedFrame) documents.set(view, { frame: committedFrame });
  });
  view.on("did-navigate", () => {
    // 被拦截的跳转也会开始加载。只在文档实际替换后结束原页面的订阅。
    disconnect(view);
    committedFrame = view.mainFrame;
    documents.set(view, { frame: committedFrame, token: {} });
  });
  view.once("destroyed", () => disconnect(view));
  window.center();
  window.loadFile(page);
}

app.whenReady().then(() => {
  // 页面按 hubdek-media://background/<编号> 取聊天背景图片。只认编号，其他地址一律 404。
  protocol.handle(backgroundScheme, async request => {
    const url = new URL(request.url);
    const image = url.host === "background" ? await backgrounds.open(url.pathname.slice(1)) : null;
    return image
      ? new Response(image.data, { headers: { "content-type": image.type, "cache-control": "no-store",
          "x-content-type-options": "nosniff" } })
      : new Response(null, { status: 404 });
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
