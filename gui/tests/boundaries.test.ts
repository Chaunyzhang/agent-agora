/**
 * 导入边界测试。落实《Hubdek 桌面前端工程骨架与验收方案》第 5 节的自动检查与反例。
 *
 * 运行：在 gui/ 下执行 `node --test tests/boundaries.test.ts`。Node 原生运行 TS，typescript 取自 gui 的依赖。
 * 第一部分核对真实工程。第二部分是内存里的假工程：先确认合规骨架零问题，再每次只注入一处违规，
 * 证明各条规则都会拒绝，并且报错指明文件和原因。假工程不落盘，全程只读 gui 目录。
 * 规则本身在同目录的 boundary-check.ts。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkBoundaries, diskTree, formatProblem, hostExternals, memoryTree } from "./boundary-check.ts";
import type { Report, Rule } from "./boundary-check.ts";

// ---------------------------------------------------------------------------
// 一、真实工程
// ---------------------------------------------------------------------------

const gui = fileURLToPath(new URL("../", import.meta.url));

let cached: Report | undefined;
function real(): Report {
  cached ??= checkBoundaries(diskTree(gui));
  return cached;
}

test("真实工程：主进程、预加载、页面入口和 src 全部源码没有越界导入", () => {
  const { problems } = real();
  assert.equal(problems.length, 0, `发现 ${problems.length} 处边界问题：\n${problems.map(formatProblem).join("\n")}`);
});

test("真实工程：检查从真实入口出发，覆盖各模块目录、懒加载入口和每一种导入写法", () => {
  const { entries, files, imports } = real();
  assert.deepEqual(entries, { main: "main.js", preload: ["preload.cjs"], page: ["src/app/main.tsx"] });

  const expected = [
    "main.js",
    "startup.js",
    "preload.cjs",
    "src/app/main.tsx",
    "src/desktop/client.ts",
    "src/desktop/contract.ts",
    "src/model/index.ts",
    "src/ui/Icon.tsx",
    "src/appearance/index.ts",
    "src/appearance/effects/manifest.ts",
  ];
  for (const path of expected) assert.ok(files.includes(path), `没有检查到 ${path}`);
  assert.ok(files.some(path => path.startsWith("src/features/")), "没有检查到任何功能模块");
  assert.ok(!files.some(path => path.startsWith("tests/") || path.includes(".test.")), "测试文件不属于生产源码");

  for (const kind of ["static", "type", "reexport", "dynamic", "require"]) {
    assert.ok(imports.some(item => item.kind === kind), `真实工程里没有遇到 ${kind} 这种导入，检查可能漏看`);
  }
  const lazy = imports.filter(item => item.kind === "dynamic").map(item => item.to);
  assert.ok(lazy.length > 0, "没有找到懒加载入口");
  for (const path of lazy) assert.ok(path !== undefined && files.includes(path), `懒加载入口 ${path} 没有继续检查`);
});

test("只有主进程可以导入 GUI 外的命名配置、产品客户端和本地启动器", () => {
  const outside = real().imports.filter(item => item.to !== undefined && item.to.startsWith("../"));
  assert.ok(outside.length > 0, "主进程侧应仍通过 L2 公开入口接入产品");
  for (const { from, to } of outside) {
    assert.ok(hostExternals.includes(to ?? ""), `${from} 导入了未登记的外部文件 ${to}`);
    assert.ok(!from.startsWith("src/") && from !== "preload.cjs", `${from} 不在主进程侧，不得导入 ${to}`);
  }
  assert.deepEqual([...hostExternals].sort(), ["../naming.ts", "../product/client.mjs", "../product/local-launch.mjs"]);
});

test("文件树只看得见 gui：外部路径、依赖目录和构建产物一律当作不存在", () => {
  const tree = diskTree(gui);
  assert.equal(tree.kind("package.json"), "file");
  assert.equal(tree.kind("src"), "directory");
  assert.ok(tree.list("").includes("src"));

  const hidden = [
    "..",
    "../naming.ts",
    "../product",
    "../product/client.mjs",
    "src/../../naming.ts",
    "src\\..\\..\\naming.ts",
    "/etc/hosts",
    "node_modules",
    "node_modules/typescript/package.json",
    "dist",
    "dist/renderer/index.html",
  ];
  for (const path of hidden) {
    assert.equal(tree.kind(path), undefined, path);
    assert.equal(tree.read(path), undefined, path);
    assert.deepEqual(tree.list(path), [], path);
  }
  assert.ok(!tree.list("").includes("node_modules") && !tree.list("").includes("dist"));
});

// ---------------------------------------------------------------------------
// 二、假工程：合规骨架
// ---------------------------------------------------------------------------

type Patch = Readonly<Record<string, string>>;

const packageJson = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    name: "fake-gui",
    type: "module",
    main: "main.js",
    dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
    devDependencies: { electron: "45.8.1", typescript: "^5.8.0" },
    ...extra,
  });

const tsconfig = (paths?: Record<string, string[]>): string =>
  JSON.stringify({
    compilerOptions: {
      module: "ESNext",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      allowImportingTsExtensions: true,
      noEmit: true,
      ...(paths === undefined ? {} : { paths }),
    },
    include: ["src"],
  });

const drawn = `import type { EffectModule } from "./contract.ts";
export const create: EffectModule["create"] = () => {};
`;

/** 与方案第 4、5 节同构的最小工程。每种允许的依赖和每种导入写法至少出现一次。 */
const skeleton: Patch = {
  "package.json": packageJson(),
  "tsconfig.json": tsconfig(),
  "index.html": `<!doctype html>
<html><head><script type="module" src="./src/app/main.tsx"></script></head><body><div id="root"></div></body></html>
`,
  "icons.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',

  // 桌面宿主：三处对外导入、一个本地模块、声明预加载脚本。
  "main.js": `import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import { productClient } from "../product/client.mjs";
import { createLocalLauncher } from "../product/local-launch.mjs";
import { desktopHome } from "./startup.js";

createLocalLauncher(productClient, desktopHome());
app.whenReady().then(() => new BrowserWindow({
  webPreferences: { preload: join(import.meta.dirname, "preload.cjs"), sandbox: true, contextIsolation: true },
}));
`,
  "startup.js": `import { brand } from "../naming.ts";
export const desktopHome = () => brand;
`,
  "preload.cjs": `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("hubdek", { contacts: () => ipcRenderer.invoke("product", "contacts") });
`,

  // 测试一侧。生产入口不得引用。
  "window-fixture.cjs": "module.exports = () => {};\n",
  "tests/fixture.ts": "export const fake = {};\n",

  // 不含导入的环境声明可以直接放在 src 下。
  "src/env.d.ts": `declare module "*.svg" {
  const url: string;
  export default url;
}
`,

  "src/app/main.tsx": `import { createRoot } from "react-dom/client";
import { StatusEffect } from "../appearance/index.ts";
import { desktop } from "../desktop/client.ts";
import { Chat } from "../features/chat/index.ts";
import { Messages } from "../features/messages/index.ts";
import { createSessions } from "../model/index.ts";
import { Icon } from "../ui/Icon.tsx";
import type { AppearanceApi } from "./preferences.ts";

const api: AppearanceApi = desktop;
const sessions = createSessions(api);
createRoot(document.body).render(
  <main><Messages /><Chat sessions={sessions} /><Icon name="gear" /><StatusEffect /></main>,
);
`,
  "src/app/preferences.ts": `import type { DesktopApi } from "../desktop/client.ts";
export type AppearanceApi = Pick<DesktopApi, "contacts">;
`,

  // 注释里提到 window.hubdek 不算访问。
  "src/desktop/contract.ts": `/** window.hubdek 的全部方法。 */
export interface DesktopApi { contacts(): Promise<readonly Contact[]>; }
export interface Contact { readonly contact_id: string; }
`,
  "src/desktop/client.ts": `import type { DesktopApi } from "./contract.ts";
export type { DesktopApi } from "./contract.ts";
declare const window: { readonly hubdek?: DesktopApi };
export const desktop: DesktopApi = { contacts: async () => (await window.hubdek?.contacts()) ?? [] };
`,

  // 说明文字里出现 window.hubdek 同样不算访问。
  "src/model/index.ts": `export { createSessions } from "./sessions.ts";
export type { Sessions } from "./sessions.ts";
export type { Contact } from "../desktop/contract.ts";
`,
  "src/model/sessions.ts": `import type { Contact, DesktopApi } from "../desktop/contract.ts";
// 订阅只在这里建立。别处不要写 window.hubdek.watch()。
const advice = "页面不直接使用 window.hubdek";
export interface Sessions { contacts(): Promise<readonly Contact[]>; readonly advice: string; }
export const createSessions = (api: Pick<DesktopApi, "contacts">): Sessions => ({ contacts: () => api.contacts(), advice });
`,

  "src/features/chat/index.ts": `export { Chat } from "./Chat.tsx";
export type { ChatProps } from "./Chat.tsx";
`,
  "src/features/chat/Chat.tsx": `import type { ReactElement } from "react";
import { StatusEffect } from "../../appearance/index.ts";
import type { Sessions } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import styles from "./Chat.module.css";

type Create = typeof import("../../model/index.ts").createSessions;
export interface ChatProps { readonly sessions: Sessions; readonly create?: Create; }
export function Chat({ sessions }: ChatProps): ReactElement {
  return <section className={styles.chat} title={sessions.advice}><Icon name="bubble" /><StatusEffect /></section>;
}
`,
  "src/features/chat/Chat.module.css": ".chat {}\n",
  "src/features/messages/index.ts": 'export { Messages } from "./Messages.tsx";\n',
  "src/features/messages/Messages.tsx": `import type { ReactElement } from "react";
import { Icon } from "../../ui/Icon.tsx";
export function Messages(): ReactElement {
  return <nav><Icon name="list" /></nav>;
}
`,

  "src/ui/Icon.tsx": `import type { ReactElement } from "react";
import sprite from "../../icons.svg";
export function Icon({ name }: { name: string }): ReactElement {
  return <svg aria-hidden="true"><use href={sprite + "#" + name} /></svg>;
}
`,

  "src/appearance/index.ts": `import "./themes/base.css";
export { StatusEffect } from "./effects/StatusEffect.tsx";
`,
  "src/appearance/themes/base.css": ":root { --ink: #111; }\n",
  "src/appearance/effects/contract.ts": "export interface EffectModule { create(): void; }\n",
  "src/appearance/effects/manifest.ts": `import type { EffectModule } from "./contract.ts";
export const loaders: Record<string, () => Promise<EffectModule>> = {
  canvas: () => import("./canvas2d.ts"),
  webgl: () => import("./webgl.ts"),
};
`,
  "src/appearance/effects/canvas2d.ts": drawn,
  "src/appearance/effects/webgl.ts": drawn,
  "src/appearance/effects/StatusEffect.tsx": `import type { ReactElement } from "react";
import { loaders } from "./manifest.ts";
export function StatusEffect(): ReactElement {
  return <span aria-hidden="true" data-effects={Object.keys(loaders).length} />;
}
`,
};

const check = (patch: Patch = {}): Report => checkBoundaries(memoryTree({ ...skeleton, ...patch }));

/** 在骨架的某个文件末尾追加代码。 */
const add = (path: string, code: string): Patch => ({ [path]: `${skeleton[path] ?? ""}\n${code}\n` });

/** 把骨架某个文件里的一段文字换掉。原文不存在说明样例写错了，直接失败。 */
function swap(path: string, from: string, to: string): Patch {
  const text = skeleton[path] ?? "";
  assert.ok(text.includes(from), `骨架 ${path} 里没有 ${from}`);
  return { [path]: text.replace(from, to) };
}

const actual = (report: Report, from: string, specifier: string): string | undefined =>
  report.imports.find(item => item.from === from && item.specifier === specifier)?.to;

const entry = "src/app/main.tsx";
const preferences = "src/app/preferences.ts";
const sessions = "src/model/sessions.ts";
const model = "src/model/index.ts";
const chat = "src/features/chat/Chat.tsx";
const messages = "src/features/messages/Messages.tsx";
const icon = "src/ui/Icon.tsx";
const manifest = "src/appearance/effects/manifest.ts";
const webgl = "src/appearance/effects/webgl.ts";
const statusEffect = "src/appearance/effects/StatusEffect.tsx";

test("假工程：合规骨架零问题，入口、实际路径和各种导入写法都被识别", () => {
  const report = check();
  assert.deepEqual(report.problems.map(formatProblem), []);
  assert.deepEqual(report.entries, { main: "main.js", preload: ["preload.cjs"], page: [entry] });

  const production = Object.keys(skeleton)
    .filter(path => /\.[cm]?[jt]sx?$/.test(path) && path !== "tests/fixture.ts" && path !== "window-fixture.cjs")
    .sort();
  assert.deepEqual(report.files, production, "生产源码全部检查到，测试与夹具不在其中");

  assert.equal(actual(report, entry, "../model/index.ts"), model);
  assert.equal(actual(report, entry, "react-dom/client"), "react-dom");
  assert.equal(actual(report, icon, "../../icons.svg"), "icons.svg");
  assert.equal(actual(report, "main.js", "node:path"), "node:path");
  assert.equal(actual(report, "startup.js", "../naming.ts"), "../naming.ts");
  assert.equal(actual(report, "preload.cjs", "electron"), "electron");

  assert.deepEqual([...new Set(report.imports.map(item => item.kind))].sort(), [
    "dynamic",
    "reexport",
    "require",
    "static",
    "type",
  ]);
  // import type 与类型位置上的 import("…") 各算一次类型导入。
  const typed = report.imports.filter(item => item.from === chat && item.to === model).map(item => item.kind);
  assert.deepEqual(typed, ["type", "type"]);
  const lazy = report.imports.filter(item => item.kind === "dynamic").map(item => item.to);
  assert.deepEqual(lazy, ["src/appearance/effects/canvas2d.ts", "src/appearance/effects/webgl.ts"]);
});

test("假工程：别名解析到允许的实际文件时放行，并按实际路径记录", () => {
  const report = check({
    "tsconfig.json": tsconfig({ "@model": ["./src/model/index.ts"], "@ui/*": ["./src/ui/*"] }),
    ...add(chat, 'import type { Sessions as Aliased } from "@model";\nimport { Icon as AliasedIcon } from "@ui/Icon.tsx";'),
  });
  assert.deepEqual(report.problems.map(formatProblem), []);
  assert.equal(actual(report, chat, "@model"), model);
  assert.equal(actual(report, chat, "@ui/Icon.tsx"), icon);
});

// ---------------------------------------------------------------------------
// 三、假工程：每次注入一处违规
// ---------------------------------------------------------------------------

interface Case {
  readonly name: string;
  readonly patch: Patch;
  /** 应当恰好触发的规则。 */
  readonly rules: readonly Rule[];
  /** 报错应当指向的文件，以及说明里应当出现的内容。 */
  readonly file: string;
  readonly says: RegExp;
}

const cases: readonly Case[] = [
  // —— 功能之间互不导入。类型导入、再导出、动态导入和别名都按实际路径判断。
  {
    name: "功能之间互相导入实现",
    patch: add(messages, 'import { Chat } from "../chat/Chat.tsx";'),
    rules: ["cross-feature"],
    file: messages,
    says: /功能 messages 不得导入功能 chat/,
  },
  {
    name: "仅类型导入同样算跨功能",
    patch: add(messages, 'import type { ChatProps } from "../chat/index.ts";'),
    rules: ["cross-feature"],
    file: messages,
    says: /^类型导入 "\.\.\/chat\/index\.ts"（实际 src\/features\/chat\/index\.ts）/,
  },
  {
    name: "类型位置上的 import() 同样算跨功能",
    patch: add(messages, 'export type Peer = import("../chat/Chat.tsx").ChatProps;'),
    rules: ["cross-feature"],
    file: messages,
    says: /^类型导入/,
  },
  {
    name: "再导出另一个功能",
    patch: add("src/features/messages/index.ts", 'export { Chat } from "../chat/index.ts";'),
    rules: ["cross-feature"],
    file: "src/features/messages/index.ts",
    says: /^再导出/,
  },
  {
    name: "动态导入另一个功能",
    patch: add(messages, 'export const openChat = () => import("../chat/index.ts");'),
    rules: ["cross-feature"],
    file: messages,
    says: /^动态导入/,
  },
  {
    name: "用别名导入另一个功能",
    patch: {
      "tsconfig.json": tsconfig({ "@chat/*": ["./src/features/chat/*"] }),
      ...add(messages, 'import { Chat } from "@chat/Chat.tsx";'),
    },
    rules: ["cross-feature"],
    file: messages,
    says: /^导入 "@chat\/Chat\.tsx"（实际 src\/features\/chat\/Chat\.tsx）/,
  },

  // —— 依赖方向。
  {
    name: "反向依赖：model 导入功能",
    patch: add(sessions, 'import { Messages } from "../features/messages/index.ts";'),
    rules: ["layer"],
    file: sessions,
    says: /反向依赖：model 不得导入 features\/messages/,
  },
  {
    name: "反向依赖：功能导入 app",
    patch: add(messages, 'import type { AppearanceApi } from "../../app/preferences.ts";'),
    rules: ["layer"],
    file: messages,
    says: /反向依赖：features\/messages 不得导入 app/,
  },
  {
    name: "越层：功能绕过 model 直接取桌面接口",
    patch: add(chat, 'import { desktop } from "../../desktop/client.ts";'),
    rules: ["layer"],
    file: chat,
    says: /越层引用：features\/chat 不得导入 desktop\/client/,
  },
  {
    name: "越层：app 绕过 client 直接导入契约",
    patch: add(preferences, 'import type { Contact } from "../desktop/contract.ts";'),
    rules: ["layer"],
    file: preferences,
    says: /越层引用：app 不得导入 desktop\/contract/,
  },
  {
    name: "越层：基础控件导入 model",
    patch: add(icon, 'import type { Sessions } from "../model/index.ts";'),
    rules: ["layer"],
    file: icon,
    says: /ui 不得导入 model。ui 可以直接导入的模块：无/,
  },
  {
    name: "ui 与 appearance 各自独立：控件引用主题样式",
    patch: add(icon, 'import "../appearance/themes/base.css";'),
    rules: ["layer"],
    file: icon,
    says: /ui 不得导入 appearance/,
  },
  {
    name: "ui 与 appearance 各自独立：外观引用控件",
    patch: add(statusEffect, 'import { Icon } from "../../ui/Icon.tsx";'),
    rules: ["layer"],
    file: statusEffect,
    says: /appearance 不得导入 ui/,
  },
  {
    name: "外观导入 model",
    patch: add(statusEffect, 'import type { Sessions } from "../../model/index.ts";'),
    rules: ["layer"],
    file: statusEffect,
    says: /appearance 不得导入 model/,
  },
  {
    name: "源码直接放在 src 下，没有归属",
    patch: { "src/util.ts": "export const one = 1;\n" },
    rules: ["layer"],
    file: "src/util.ts",
    says: /文件没有归属/,
  },
  {
    name: "源码放在 features 下却不属于任何功能",
    patch: { "src/features/shared.ts": "export const two = 2;\n" },
    rules: ["layer"],
    file: "src/features/shared.ts",
    says: /文件没有归属/,
  },

  // —— model 对桌面契约只引用类型。
  {
    name: "model 以运行时导入引用桌面契约",
    patch: add(sessions, 'import { type DesktopApi as Api } from "../desktop/contract.ts";'),
    rules: ["type-only"],
    file: sessions,
    says: /只引用类型/,
  },
  {
    name: "model 整体再导出桌面契约",
    patch: add(model, 'export * from "../desktop/contract.ts";'),
    rules: ["type-only"],
    file: model,
    says: /^再导出.*只引用类型/,
  },

  // —— 循环。
  {
    name: "模块内循环导入",
    patch: add(sessions, 'import { createSessions as again } from "./index.ts";'),
    rules: ["cycle"],
    file: model,
    says: /循环导入：src\/model\/index\.ts → src\/model\/sessions\.ts → src\/model\/index\.ts/,
  },
  {
    name: "仅由类型导入构成的循环",
    patch: add(chat, 'import type { ChatProps as Again } from "./index.ts";'),
    rules: ["cycle"],
    file: chat,
    says: /循环导入：src\/features\/chat\/Chat\.tsx → src\/features\/chat\/index\.ts → src\/features\/chat\/Chat\.tsx/,
  },

  // —— 生产入口不混入测试。
  {
    name: "主进程引入窗口测试夹具",
    patch: add("main.js", 'import exercise from "./window-fixture.cjs";'),
    rules: ["test-fixture"],
    file: "main.js",
    says: /（实际 window-fixture\.cjs）：生产入口不得引入测试或测试夹具/,
  },
  {
    name: "页面引入 tests 目录",
    patch: add(entry, 'import { fake } from "../../tests/fixture.ts";'),
    rules: ["test-fixture"],
    file: entry,
    says: /（实际 tests\/fixture\.ts）：生产入口不得引入测试或测试夹具/,
  },
  {
    name: "生产模块再导出同目录的测试文件",
    patch: {
      "src/model/sessions.test.ts": 'import { test } from "node:test";\ntest("样例", () => {});\n',
      ...add(model, 'export * from "./sessions.test.ts";'),
    },
    rules: ["test-fixture"],
    file: model,
    says: /生产入口不得引入测试或测试夹具/,
  },
  {
    name: "主进程侧引入测试运行器",
    patch: add("startup.js", 'import { mock } from "node:test";'),
    rules: ["test-fixture"],
    file: "startup.js",
    says: /测试运行器/,
  },

  // —— 桌面桥只在 src/desktop/client.ts 读取。
  {
    name: "功能直接访问 window.hubdek",
    patch: add(chat, 'export const send = () => window.hubdek.send("contact", "text");'),
    rules: ["bridge"],
    file: chat,
    says: /越权使用桌面桥 window\.hubdek：页面内只有 src\/desktop\/client\.ts 可以读取/,
  },
  {
    name: "用下标访问 hubdek",
    patch: add(sessions, 'export const raw = (globalThis as Record<string, unknown>)["hubdek"];'),
    rules: ["bridge"],
    file: sessions,
    says: /\["hubdek"\]/,
  },
  {
    name: "用解构取出 hubdek",
    patch: add(preferences, "export const { hubdek } = globalThis as never;"),
    rules: ["bridge"],
    file: preferences,
    says: /越权使用桌面桥 hubdek/,
  },
  {
    name: "在 client 之外声明全局 hubdek",
    patch: add(icon, "declare global { interface Window { hubdek?: unknown } }"),
    rules: ["bridge"],
    file: icon,
    says: /越权使用桌面桥/,
  },

  // —— gui 以外只有主进程侧的三个已知文件。
  {
    name: "页面直接导入产品端实现",
    patch: add(sessions, 'import { productClient } from "../../../product/client.mjs";'),
    rules: ["outside"],
    file: sessions,
    says: /（实际 \.\.\/product\/client\.mjs）：越出 gui 目录/,
  },
  {
    name: "预加载脚本接入 gui 以外的文件",
    patch: add("preload.cjs", 'const { brand } = require("../naming.ts");'),
    rules: ["outside"],
    file: "preload.cjs",
    says: /^require "\.\.\/naming\.ts"（实际 \.\.\/naming\.ts）：越出 gui 目录/,
  },
  {
    name: "主进程新增第四处对外导入",
    patch: add("main.js", 'import { serve } from "../product/server.mjs";'),
    rules: ["outside"],
    file: "main.js",
    says: /（实际 \.\.\/product\/server\.mjs）：越出 gui 目录/,
  },
  {
    name: "别名指向 gui 以外",
    patch: {
      "tsconfig.json": tsconfig({ "@product/*": ["../product/*"] }),
      ...add(entry, 'import { productClient } from "@product/client.mjs";'),
    },
    rules: ["outside"],
    file: entry,
    says: /^导入 "@product\/client\.mjs"（实际 \.\.\/product[^）]*）：越出 gui 目录/,
  },
  {
    name: "依赖声明成本地路径",
    patch: {
      "package.json": packageJson({
        dependencies: { react: "^19.0.0", "react-dom": "^19.0.0", product: "file:../product" },
      }),
    },
    rules: ["outside"],
    file: "package.json",
    says: /依赖 product 指向本地路径 file:\.\.\/product/,
  },

  // —— 各位置可用的包。
  {
    name: "页面导入 electron",
    patch: add(chat, 'import { ipcRenderer } from "electron";'),
    rules: ["package"],
    file: chat,
    says: /页面不得导入 electron/,
  },
  {
    name: "页面用 require 取 electron",
    patch: add(chat, 'const { ipcRenderer } = require("electron");'),
    rules: ["package"],
    file: chat,
    says: /^require "electron"：页面不得导入 electron/,
  },
  {
    name: "页面导入 Node 内置模块",
    patch: add(sessions, 'import { readFileSync } from "node:fs";'),
    rules: ["package"],
    file: sessions,
    says: /不得导入 Node 内置模块/,
  },
  {
    name: "页面导入构建期工具",
    patch: add(icon, 'import ts from "typescript";'),
    rules: ["package"],
    file: icon,
    says: /运行时依赖/,
  },
  {
    name: "model 导入 React",
    patch: add(sessions, 'import { useState } from "react";'),
    rules: ["package"],
    file: sessions,
    says: /model 不依赖界面库，不得导入 react/,
  },
  {
    name: "效果实现导入 React",
    patch: add(webgl, 'import { createElement } from "react";'),
    rules: ["package"],
    file: webgl,
    says: /效果实现 不依赖界面库，不得导入 react/,
  },
  {
    name: "预加载脚本取用 electron 以外的模块",
    patch: add("preload.cjs", 'const fs = require("node:fs");'),
    rules: ["package"],
    file: "preload.cjs",
    says: /预加载脚本只能取用 electron/,
  },

  // —— 解析不到实际文件一律拒绝，不放行。
  {
    name: "导入不存在的文件",
    patch: add(sessions, 'import { gone } from "./gone.ts";'),
    rules: ["unresolved"],
    file: sessions,
    says: /^导入 "\.\/gone\.ts"：找不到实际模块文件/,
  },
  {
    name: "导入未声明的包",
    patch: add(chat, 'import pad from "left-pad";'),
    rules: ["unresolved"],
    file: chat,
    says: /不是 package\.json 声明的依赖/,
  },
  {
    name: "动态导入的路径不是字面量",
    patch: add(manifest, 'export const pick = (name: string) => import("./" + name + ".ts");'),
    rules: ["unresolved"],
    file: manifest,
    says: /^动态导入.*不是单个字符串字面量路径/,
  },
  {
    name: "用 import.meta.glob 批量导入",
    patch: add(manifest, 'export const all = import.meta.glob("./*.ts");'),
    rules: ["unresolved"],
    file: manifest,
    says: /实际文件无法核对/,
  },
  {
    name: "绝对路径导入",
    patch: add(chat, 'import { createSessions } from "/src/model/index.ts";'),
    rules: ["unresolved"],
    file: chat,
    says: /绝对路径导入无法核对/,
  },
  {
    name: "源码有语法错误",
    patch: { "src/model/broken.ts": "export const = ;\n" },
    rules: ["unresolved"],
    file: "src/model/broken.ts",
    says: /源码有语法错误/,
  },

  // —— 效果实现只由清单按需加载，只依赖绘制契约。
  {
    name: "静态导入效果实现",
    patch: add(statusEffect, 'import { create } from "./webgl.ts";'),
    rules: ["effect"],
    file: statusEffect,
    says: /^导入.*效果实现只能由登记清单/,
  },
  {
    name: "清单之外的位置加载效果实现",
    patch: add(statusEffect, 'export const eager = () => import("./canvas2d.ts");'),
    rules: ["effect"],
    file: statusEffect,
    says: /^动态导入.*效果实现只能由登记清单/,
  },
  {
    name: "效果实现导入其他效果",
    patch: add(webgl, 'import { create as other } from "./canvas2d.ts";'),
    rules: ["effect"],
    file: webgl,
    says: /效果实现只能由登记清单/,
  },
  {
    name: "效果实现导入契约以外的外观代码",
    patch: {
      "src/appearance/themes/palette.ts": "export const palette = {};\n",
      ...add(webgl, 'import { palette } from "../themes/palette.ts";'),
    },
    rules: ["effect"],
    file: webgl,
    says: /效果实现只能依赖绘制契约/,
  },
  {
    // 清单动态导入实现，实现再导入清单，同时构成循环。
    name: "效果实现导入登记清单",
    patch: add(webgl, 'import { loaders } from "./manifest.ts";'),
    rules: ["cycle", "effect"],
    file: webgl,
    says: /不能导入上层、其他效果或登记清单/,
  },

  // —— icons.svg 只允许 Icon.tsx 作为静态资源引用。
  {
    name: "其他文件引用 icons.svg",
    patch: add(chat, 'import sprite from "../../../icons.svg";'),
    rules: ["layer"],
    file: chat,
    says: /页面只能导入 src 内的文件/,
  },
  {
    name: "Icon 以静态导入之外的方式引用 icons.svg",
    patch: add(icon, 'export const later = () => import("../../icons.svg");'),
    rules: ["layer"],
    file: icon,
    says: /^动态导入.*icons\.svg 只能作为静态资源用 import 引用/,
  },
  {
    name: "Icon 引用 src 以外的其他文件",
    patch: add(icon, 'import { desktopHome } from "../../startup.js";'),
    rules: ["layer"],
    file: icon,
    says: /（实际 startup\.js）：页面只能导入 src 内的文件/,
  },

  // —— 桌面宿主与页面互不导入。
  {
    name: "主进程导入页面源码",
    patch: add("main.js", 'import { createSessions } from "./src/model/index.ts";'),
    rules: ["layer"],
    file: "main.js",
    says: /桌面宿主不得导入页面源码/,
  },
  {
    name: "预加载脚本导入本地文件",
    patch: add("preload.cjs", 'const { desktopHome } = require("./startup.js");'),
    rules: ["layer"],
    file: "preload.cjs",
    says: /预加载脚本只能取用 electron，不得导入其他文件/,
  },

  // —— 入口必须能从真实文件里认出来。
  {
    name: "main 指向不存在的文件",
    patch: { "package.json": packageJson({ main: "missing.js" }) },
    rules: ["entry"],
    file: "package.json",
    says: /主进程入口 missing\.js 不存在/,
  },
  {
    name: "预加载入口的写法无法识别",
    patch: swap("main.js", 'join(import.meta.dirname, "preload.cjs")', "pickPreload()"),
    rules: ["entry"],
    file: "main.js",
    says: /无法识别预加载入口的写法：preload: pickPreload\(\)/,
  },
  {
    name: "预加载入口指向不存在的文件",
    patch: swap("main.js", '"preload.cjs"', '"absent.cjs"'),
    rules: ["entry"],
    file: "main.js",
    says: /预加载入口 absent\.cjs 不存在/,
  },
  {
    name: "主进程没有声明预加载脚本",
    patch: swap("main.js", 'preload: join(import.meta.dirname, "preload.cjs"), ', ""),
    rules: ["entry"],
    file: "main.js",
    says: /没有声明 webPreferences\.preload/,
  },
  {
    name: "页面入口是远程脚本",
    patch: swap("index.html", "./src/app/main.tsx", "https://example.com/app.js"),
    rules: ["entry"],
    file: "index.html",
    says: /页面入口 https:\/\/example\.com\/app\.js 必须是 src 内实际存在的本地模块/,
  },
  {
    name: "页面入口指向 src 以外",
    patch: swap("index.html", "./src/app/main.tsx", "./main.js"),
    rules: ["entry"],
    file: "index.html",
    says: /必须是 src 内实际存在的本地模块/,
  },
  {
    name: "页面脚本只出现在注释里",
    patch: {
      "index.html": '<!doctype html>\n<!-- <script type="module" src="./src/app/main.tsx"></script> -->\n<div id="root"></div>\n',
    },
    rules: ["entry"],
    file: "index.html",
    says: /没有脚本/,
  },
];

for (const { name, patch, rules, file, says } of cases) {
  test(`反例：${name}`, () => {
    const { problems } = check(patch);
    const text = problems.map(formatProblem).join("\n");
    assert.deepEqual([...new Set(problems.map(problem => problem.rule))].sort(), [...rules].sort(), `实际报错：\n${text}`);
    assert.ok(
      problems.some(problem => problem.file === file && says.test(problem.message)),
      `报错应指向 ${file} 并说明 ${says}，实际报错：\n${text}`,
    );
  });
}

test("反例清单覆盖全部规则", () => {
  const covered = [...new Set(cases.flatMap(item => item.rules))].sort();
  assert.deepEqual(covered, [
    "bridge",
    "cross-feature",
    "cycle",
    "effect",
    "entry",
    "layer",
    "outside",
    "package",
    "test-fixture",
    "type-only",
    "unresolved",
  ]);
});
