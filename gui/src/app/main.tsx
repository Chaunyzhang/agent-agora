// 窗口入口。每个窗口只在这里创建一次会话模型、操作集合、导航选择和外观偏好，再交给页面组装。
// 这些对象都在组件之外创建，页面重绘、严格模式的重复挂载都不会多出第二个事件订阅。
import { createRef, StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { schemeOf } from "../appearance/index.ts";
import { desktop } from "../desktop/client.ts";
import { createOperations, createSessions, failureCode } from "../model/index.ts";
import type { Turn } from "../model/index.ts";
import { App } from "./App.tsx";
import { pageCatalog, pageOf, pages } from "./pages.tsx";
import { createPreferences } from "./preferences.ts";
import { createRevision } from "./revision.ts";
import { createView } from "./view.ts";
import { createWindowState } from "./window-state.ts";

const mount = document.getElementById("root");
if (!mount) throw new Error("页面缺少挂载点 #root");

const state = createWindowState(pages.map(page => page.id));
const view = createView();
const revision = createRevision();
const preferences = createPreferences(desktop, pageCatalog);
// 恢复面板打开时在这里挂接观察者。模型收到请求进度后转给它，没有挂接时什么也不做。
const observer = createRef<(turn: Turn) => void>();

const sessions = createSessions(desktop, changed, turn => observer.current?.(turn));
const ops = createOperations(desktop);

// 模型打开的对话始终跟随窗口的选择。选中的联系人不在目录里时不打开任何对话。
// 选择变化和模型变化时都在绘制之前对齐，页面拿到的联系人和历史属于同一个对话。
function align(): void {
  const id = state.getSelectedId();
  const item = id === null ? undefined : sessions.contacts.get(id);
  void sessions.select(item?.contact_id ?? null);
}

function changed(): void {
  align();
  mark();
  revision.bump();
}

// 页面、外观偏好和结构状态标在 body 上，样式据此切换。取值变化的同时改写，不等页面重绘。
// 皮肤层读 theme、palette、scheme、background。preferences 标出本机外观偏好是否已读完（loading、ready），
// 读完之前显示的是默认外观。
// 骨架只读这些标记：当前页面的对话列在哪里（opens）、是否打开着对话（chat）、侧栏是否收起（side）。
function mark(): void {
  const { entry } = state.getSnapshot();
  const { appearance, loaded } = preferences.getSnapshot();
  const { theme, layout, performance, shell, background, pages } = appearance;
  const id = state.getSelectedId();
  const chat = id !== null && sessions.contacts.has(id) ? "open" : "closed";
  const { opens } = pageOf(entry);
  const side = view.getSnapshot().sideCollapsed ? "collapsed" : "open";
  // 单页配色跟着当前页面走，换页面时随之切换。
  const palette = pages[entry]?.palette ?? "skin";
  const scheme = schemeOf(theme);
  Object.assign(document.body.dataset, {
    entry, theme, layout, performance, shell, opens, chat, side, palette, scheme, background,
    preferences: loaded ? "ready" : "loading",
  });
}

// 这几项先于页面订阅，同一次变化里它们先执行。
state.subscribe(align);
state.subscribe(mark);
preferences.subscribe(mark);
view.subscribe(mark);
mark();

// 首次绘制同步完成。页面载入结束时导航、连接状态和各入口的结构都已经在文档里。
const root = createRoot(mount);
flushSync(() => {
  root.render(
    <StrictMode>
      <App sessions={sessions} ops={ops} state={state} view={view} preferences={preferences}
        revision={revision} observer={observer} />
    </StrictMode>,
  );
});

window.addEventListener("pagehide", () => {
  sessions.dispose();
  state.dispose();
  view.dispose();
  preferences.dispose();
}, { once: true });

// 外观偏好在本机读取，与后台连接无关。读到之前先用默认外观。
void preferences.load();

// 连接、重连和事件游标都由会话模型处理。这里只在桌面接口缺失时把原因显示出来。
try {
  sessions.connect();
} catch (error) {
  sessions.error = failureCode(error);
  revision.bump();
}
