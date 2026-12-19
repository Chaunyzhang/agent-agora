// 本机外观偏好。选择立即生效，读取和各次保存排成一队逐个执行，后提出的不会被先提出的结果覆盖。
// 偏好由主进程按格式校验并保存在本机，不经过产品服务。是否认识每个编号由外观模块按登记清单判断。
// 这里不引用 React 和 DOM。
import { copyAppearance, defaultAppearance, normalizeAppearance, sameAppearance } from "../appearance/index.ts";
import type { Appearance, PageCatalog } from "../appearance/index.ts";
import type { DesktopApi } from "../desktop/client.ts";

export type AppearanceApi = Pick<DesktopApi, "readAppearance" | "saveAppearance" | "pickBackground">;

export interface PreferencesSnapshot {
  readonly appearance: Appearance;
  /** 需要明确告知用户的读写问题。没有时为空串。 */
  readonly notice: string;
  /** 本次启动的读取已有结果：读到并采用、读取失败，或被用户更早做出的新选择取代。为假时显示的是默认外观。 */
  readonly loaded: boolean;
}

export interface Preferences {
  getSnapshot(): PreferencesSnapshot;
  subscribe(listener: () => void): () => void;
  /** 窗口启动时调用一次。读取期间先用默认外观，用户已经改选时读取结果作废。 */
  load(): Promise<void>;
  /** 立即采用新的选择，再按提出的先后保存。 */
  change(next: Appearance): void;
  /** 打开系统文件窗口选聊天背景图片，选好后按普通选择保存。取消时什么也不变。 */
  pickImage(): Promise<void>;
  /** 用户已看到提示。不改变当前外观。 */
  dismiss(): void;
  dispose(): void;
}

const notices = {
  damaged: "已保存的外观偏好无法识别，当前使用默认外观。重新选择后会覆盖保存。",
  partial: "已保存的外观偏好中有几项无法识别，这几项已恢复默认，其余照常生效。重新选择后会覆盖保存。",
  unread: "暂时无法读取外观偏好，当前使用默认外观。",
  unsaved: "外观偏好未能保存，已恢复默认外观。",
  imageTooLarge: "图片超过 8 MB，请换一张。",
  imageUnsupported: "只支持 PNG、JPEG、GIF 和 WebP 图片。",
  imageUnsaved: "背景图片未能保存，聊天背景没有改变。",
};

// 桌面接口以 Error.message 传回原因码。跨隔离环境的错误按字段读取。
function reason(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error &&
    typeof error.message === "string" ? error.message : "";
}

// 只确认给出的是一份完整且每项都认识的选择，避免把残缺的结果交给样式和组件。
function complete(value: unknown, catalog: PageCatalog): value is Appearance {
  if (typeof value !== "object" || value === null) return false;
  if (!Object.keys(defaultAppearance).every(field => field in value)) return false;
  const { appearance, unrecognized } = normalizeAppearance(value, catalog);
  return !unrecognized && sameAppearance(appearance, value as Appearance);
}

/** catalog 是每个页面登记的视图，由窗口入口按页面清单给出。 */
export function createPreferences(api: AppearanceApi, catalog: PageCatalog): Preferences {
  const defaults = copyAppearance(defaultAppearance);
  let snapshot: PreferencesSnapshot = Object.freeze({ appearance: defaults, notice: "", loaded: false });
  const listeners = new Set<() => void>();
  // 读取和保存共用一条队列。前一项有了结果才开始下一项。
  let tail: Promise<void> = Promise.resolve();
  // 用户最近一次选择的序号。较早一次保存的结果不能改写较新的选择。
  let latest = 0;
  let started = false;
  let closed = false;

  function publish(appearance: Appearance, notice: string, loaded = snapshot.loaded): void {
    if (closed || (notice === snapshot.notice && loaded === snapshot.loaded &&
      sameAppearance(appearance, snapshot.appearance))) return;
    snapshot = Object.freeze({ appearance, notice, loaded });
    for (const listener of Array.from(listeners)) listener();
  }

  const preferences: Preferences = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load() {
      if (started) return tail;
      started = true;
      tail = tail.then(async () => {
        let stored: Appearance | undefined;
        let notice = "";
        try {
          const result = await api.readAppearance();
          if (typeof result !== "object" || result === null || typeof result.value !== "object" ||
            result.value === null) {
            notice = notices.damaged;
          } else {
            // 逐项采用。不认识的项回到默认，其余照常生效，提示一次。
            const { appearance, unrecognized } = normalizeAppearance(result.value, catalog);
            stored = appearance;
            if (unrecognized || result.dropped !== false) notice = notices.partial;
          }
        } catch (error) {
          notice = reason(error) === "appearance_unreadable" ? notices.damaged : notices.unread;
        }
        // 用户在读到之前已经改选时，读取结果作废，只记下读取已有结果。
        if (latest === 0) publish(stored ?? defaults, notice, true);
        else publish(snapshot.appearance, snapshot.notice, true);
      });
      return tail;
    },
    change(next) {
      if (closed || !complete(next, catalog)) return;
      const turn = ++latest;
      const chosen = copyAppearance(next);
      publish(chosen, "");
      tail = tail.then(async () => {
        if (closed) return;
        try {
          const saved = await api.saveAppearance(chosen);
          // 以主进程确认写入的内容为准。回执残缺时保留用户刚选的外观。
          if (turn === latest) publish(complete(saved, catalog) ? copyAppearance(saved) : chosen, "");
        } catch {
          if (turn === latest) publish(defaults, notices.unsaved);
        }
      });
    },
    async pickImage() {
      if (closed) return;
      let id: string | null;
      try {
        id = await api.pickBackground();
      } catch (error) {
        const code = reason(error);
        publish(snapshot.appearance, code === "background_too_large" ? notices.imageTooLarge
          : code === "background_unsupported" ? notices.imageUnsupported : notices.imageUnsaved);
        return;
      }
      if (id === null || closed) return;
      const next = { ...snapshot.appearance, background: id };
      if (complete(next, catalog)) preferences.change(next);
      else publish(snapshot.appearance, notices.imageUnsaved);
    },
    dismiss() {
      publish(snapshot.appearance, "");
    },
    dispose() {
      closed = true;
      listeners.clear();
    },
  };
  return preferences;
}
