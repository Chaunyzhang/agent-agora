import type { DesktopApi } from "./contract.ts";

// app 只从这里取桌面接口和外观偏好的类型，不直接导入 contract。
export type {
  Appearance, AppearanceId, AppearancePage, DesktopApi, StoredAppearance,
} from "./contract.ts";

/** 聊天背景图片的地址。主进程只按编号提供图片。 */
export function backgroundSource(id: string): string {
  return `hubdek-media://background/${encodeURIComponent(id)}`;
}

// 页面内唯一读取 window.hubdek 的位置。只在本模块声明这一项，其他文件的 window 上没有它。
declare const window: { readonly hubdek?: DesktopApi };

function bridge(): DesktopApi {
  const api = window.hubdek;
  if (!api) throw new Error("desktop_unavailable");
  return api;
}

// 逐个方法转交，参数个数与原调用一致。预加载缺失或缺少某个方法时按该次调用拒绝，
// 不在导入时抛出。watch 没有返回值，缺失时同步抛出。
export const desktop: DesktopApi = Object.freeze<DesktopApi>({
  contacts: async () => bridge().contacts(),
  recent: async (...args) => bridge().recent(...args),
  history: async (...args) => bridge().history(...args),
  watch: (...args) => bridge().watch(...args),

  send: async (...args) => bridge().send(...args),
  cancel: async (...args) => bridge().cancel(...args),
  sendNow: async (...args) => bridge().sendNow(...args),
  turn: async (...args) => bridge().turn(...args),
  requestActivity: async (...args) => bridge().requestActivity(...args),

  create: async (...args) => bridge().create(...args),
  star: async (...args) => bridge().star(...args),
  inspect: async (...args) => bridge().inspect(...args),
  sessionSettings: async (...args) => bridge().sessionSettings(...args),
  updateSession: async (...args) => bridge().updateSession(...args),
  join: async (...args) => bridge().join(...args),
  start: async (...args) => bridge().start(...args),
  stop: async (...args) => bridge().stop(...args),
  control: async (...args) => bridge().control(...args),

  workspaces: async (...args) => bridge().workspaces(...args),
  addWorkspace: async (...args) => bridge().addWorkspace(...args),

  permissions: async (...args) => bridge().permissions(...args),
  changeRestriction: async (...args) => bridge().changeRestriction(...args),
  changePeerExecution: async (...args) => bridge().changePeerExecution(...args),
  changePeerTurns: async (...args) => bridge().changePeerTurns(...args),

  pendingRequests: async (...args) => bridge().pendingRequests(...args),
  recoverRequest: async (...args) => bridge().recoverRequest(...args),

  localInspect: async () => bridge().localInspect(),
  localApply: async (...args) => bridge().localApply(...args),
  localStart: async (...args) => bridge().localStart(...args),

  readAppearance: async () => bridge().readAppearance(),
  // 主进程只认恰好这几个字段的普通对象。这里按字段取值，调用方对象上的其他内容不出页面。
  saveAppearance: async ({ theme, layout, effect, performance, shell, background, pages }) =>
    bridge().saveAppearance({
      theme, layout, effect, performance, shell, background,
      pages: Object.fromEntries(Object.entries(pages).map(([id, { view, palette }]) => [id, { view, palette }])),
    }),
  pickBackground: async () => bridge().pickBackground(),
});
