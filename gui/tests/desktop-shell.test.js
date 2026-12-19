// 桌面壳的隔离核对。用假的 electron 模块装载真实 preload.cjs，其余只读源文件，不启动窗口。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const defaults = { value: {}, dropped: false };
const custom = {
  theme: "dark", layout: "compact", effect: "webgl", performance: "eco", shell: "classic", background: "plain",
  pages: { contacts: { view: "list", palette: "skin" } },
};

function bridge(reply = () => ({ value: undefined })) {
  const calls = [], exposed = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => exposed.push({ name, api }) },
    ipcRenderer: {
      invoke: async (...args) => { calls.push(args); return reply(...args); },
      send: (...args) => calls.push(["send", ...args]),
      on: (...args) => calls.push(["on", args[0]]),
      removeAllListeners: (...args) => calls.push(["removeAllListeners", ...args]),
    },
  };
  new Function("require", source("preload.cjs"))(id => {
    assert.equal(id, "electron", "预加载脚本只能取用 electron");
    return electron;
  });
  assert.equal(exposed.length, 1);
  assert.equal(exposed[0].name, "hubdek");
  return { api: exposed[0].api, calls };
}

// 页面方法与产品操作名的对应关系。
const product = {
  contacts: "contacts", recent: "recent", inspect: "inspect", permissions: "permissions", history: "history",
  create: "create", workspaces: "workspaces", star: "star", sessionSettings: "session_settings",
  updateSession: "update_session", join: "join", start: "start", stop: "stop", send: "send", cancel: "cancel",
  control: "control", sendNow: "send_now", turn: "turn", pendingRequests: "pending_requests",
  recoverRequest: "recover_request", requestActivity: "request_activity",
};
// 本机受管方法各自的固定通道和参数个数。
const managed = {
  changeRestriction: ["local-peer-restriction", 5], changePeerExecution: ["local-peer-execution", 5],
  changePeerTurns: ["local-peer-turns", 4], addWorkspace: ["local-workspace", 2],
  localInspect: ["local-inspect", 0], localApply: ["local-apply", 2], localStart: ["local-start", 1],
};

test("桌面桥只暴露产品操作、本机管理、事件订阅和外观设置", () => {
  const { api, calls } = bridge();
  const operations = [...Object.keys(product), ...Object.keys(managed), "watch"];
  assert.equal(operations.length, 29);
  assert.deepEqual(Object.keys(api).sort(), [...operations, "readAppearance", "saveAppearance", "pickBackground"].sort());
  for (const method of Object.values(api)) assert.equal(typeof method, "function");
  assert.deepEqual(calls, [], "装载预加载脚本不应发出任何请求");
});

test("产品操作和本机受管方法仍走原通道，参数原样且不外传多余参数", async () => {
  const { api, calls } = bridge(() => ({ value: "ok" }));
  for (const [method, action] of Object.entries(product)) {
    calls.length = 0;
    assert.equal(await api[method]("a", "b"), "ok");
    assert.deepEqual(calls, [["product", action, "a", "b"]]);
  }
  const extra = ["v", "w", "x", "y", "z", "多余"];
  for (const [method, [channel, count]] of Object.entries(managed)) {
    calls.length = 0;
    await api[method](...extra);
    assert.deepEqual(calls, [[channel, ...extra.slice(0, count)]]);
  }
  calls.length = 0;
  api.watch("cursor.1", () => {});
  assert.deepEqual(calls, [["removeAllListeners", "product-event"], ["on", "product-event"], ["send", "watch", "cursor.1"]]);
});

test("外观方法只走固定的本机通道，不带产品操作名，页面多传的参数不外传", async () => {
  const { api, calls } = bridge((channel, value) => ({ value: channel === "appearance-read" ? defaults : value }));
  assert.deepEqual(await api.readAppearance("appearance.json", { path: "/tmp" }), defaults);
  assert.deepEqual(await api.saveAppearance(custom, "/tmp/other.json"), custom);
  // 选背景图片不带任何参数，页面给的路径不外传。
  await api.pickBackground("/etc/passwd", { path: "/tmp" });
  assert.deepEqual(calls, [["appearance-read"], ["appearance-save", custom], ["appearance-background"]]);
});

test("主进程返回错误时外观方法 reject，只带错误代码", async () => {
  for (const code of ["forbidden", "invalid_request", "appearance_unreadable", "appearance_unsaved"]) {
    const { api } = bridge(() => ({ error: code }));
    await assert.rejects(api.readAppearance(), { name: "Error", message: code });
    await assert.rejects(api.saveAppearance(custom), { name: "Error", message: code });
    await assert.rejects(api.pickBackground(), { name: "Error", message: code });
  }
});

test("主进程只加载构建后的本地页面，保留隔离设置和来源校验", () => {
  const main = source("main.js");
  assert.match(main, /const page = join\(import\.meta\.dirname, "dist", "renderer", "index\.html"\);/);
  assert.equal(main.match(/\.loadFile\(/g)?.length, 1);
  assert.match(main, /window\.loadFile\(page\)/);
  assert.match(main, /senderFrame\.url === pathToFileURL\(page\)\.href/);
  assert.match(main, /sandbox: true, contextIsolation: true, nodeIntegration: false/);
  assert.match(main, /setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
  assert.doesNotMatch(main, /loadURL|webSecurity|allowRunningInsecureContent|nodeIntegration: true|sandbox: false/);
  // 外观通道与产品操作一样先核对页面来源，文件位置只取 Electron 用户目录。
  assert.match(main, /appearanceStore\(\(\) => app\.getPath\("userData"\)\)/);
  const handler = /function appearanceHandler\(channel, run\) \{[\s\S]*?\n\}\n/.exec(main)?.[0] ?? "";
  assert.match(handler, /if \(!local\(event\)\) return \{ error: "forbidden" \};/);
  assert.ok(handler.indexOf("local(event)") < handler.indexOf("run(...args)"), "来源校验应先于读写");
  // 背景图片同样先核对来源，文件窗口在主进程打开，图片只存 Electron 用户目录。
  assert.match(main, /backgroundStore\(\(\) => app\.getPath\("userData"\)\)/);
  const picker = /ipcMain\.handle\("appearance-background", async event => \{[\s\S]*?\n\}\);\n/.exec(main)?.[0] ?? "";
  assert.ok(picker.indexOf("local(event)") > 0 && picker.indexOf("local(event)") < picker.indexOf("backgrounds.pick"), "来源校验应先于选图");
  assert.match(picker, /dialog\.showOpenDialog\(parent,/);
  assert.match(main, /protocol\.handle\(backgroundScheme,/);
});

test("页面入口保留内容安全策略，只有一个本地模块入口和挂载点", () => {
  const html = source("index.html");
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
  // 图片只多认应用专用的背景协议，由主进程按编号提供用户选的图片。
  assert.equal(policy, "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' hubdek-media:");
  assert.deepEqual(html.match(/<script\b[^>]*>/g), ['<script type="module" src="./src/app/main.tsx">']);
  // 内联样式、内联事件和外部地址都会被策略拦下，出现即是错误。
  assert.doesNotMatch(html, /<style\b|\sstyle=|\son\w+=|https?:|data:/i);
  assert.match(html, /<div id="root"><\/div>/);
});

test("构建只输出渲染页面到主进程加载的目录，使用相对路径并先检查类型", () => {
  const vite = source("vite.config.ts");
  assert.match(vite, /base: "\.\/"/);
  assert.match(vite, /outDir: "dist\/renderer"/);
  assert.match(vite, /assetsInlineLimit: 0/);
  const pkg = JSON.parse(source("package.json"));
  assert.equal(pkg.main, "main.js");
  assert.equal(pkg.scripts.start, "electron .");
  assert.equal(pkg.scripts.test, "node --test");
  assert.equal(pkg.scripts.build, "npm run typecheck && vite build");
  assert.match(pkg.scripts.typecheck, /^tsc --noEmit\b/);
  assert.match(source(".gitignore"), /^\/dist\/$/m);
});
