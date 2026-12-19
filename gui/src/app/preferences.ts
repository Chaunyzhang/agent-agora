// 本机外观偏好。选择立即生效，读取和各次保存排成一队逐个执行，后提出的不会被先提出的结果覆盖。
// 偏好由主进程校验并保存在本机，不经过产品服务。这里不引用 React 和 DOM。
import type { Appearance, DesktopApi } from "../desktop/client.ts";

export type AppearanceApi = Pick<DesktopApi, "readAppearance" | "saveAppearance">;

export interface PreferencesSnapshot {
  readonly appearance: Appearance;
  /** 需要明确告知用户的读写问题。没有时为空串。 */
  readonly notice: string;
}

export interface Preferences {
  getSnapshot(): PreferencesSnapshot;
  subscribe(listener: () => void): () => void;
  /** 窗口启动时调用一次。读取期间先用默认外观，用户已经改选时读取结果作废。 */
  load(): Promise<void>;
  /** 立即采用新的选择，再按提出的先后保存。 */
  change(next: Appearance): void;
  /** 用户已看到提示。不改变当前外观。 */
  dismiss(): void;
  dispose(): void;
}

const notices = {
  damaged: "已保存的外观偏好无法识别，当前使用默认外观。重新选择后会覆盖保存。",
  unread: "暂时无法读取外观偏好，当前使用默认外观。",
  unsaved: "外观偏好未能保存，已恢复默认外观。",
};

// 桌面接口以 Error.message 传回原因码。跨隔离环境的错误按字段读取。
function reason(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error &&
    typeof error.message === "string" ? error.message : "";
}

const fields = ["theme", "layout", "effect", "performance"] as const;

// 取值白名单由主进程把关。这里只确认四项齐全，避免把残缺的结果交给样式和组件。
function complete(value: Appearance | null | undefined): value is Appearance {
  if (typeof value !== "object" || value === null) return false;
  const record: Appearance = value;
  return fields.every(key => typeof record[key] === "string" && record[key].length > 0);
}

// 只带走四项选择，调用方对象上的其他内容不进入状态，也不交给主进程。
function only({ theme, layout, effect, performance }: Appearance): Appearance {
  return { theme, layout, effect, performance };
}

function same(a: Appearance, b: Appearance): boolean {
  return fields.every(key => a[key] === b[key]);
}

export function createPreferences(api: AppearanceApi, fallback: Appearance): Preferences {
  const defaults = only(fallback);
  let snapshot: PreferencesSnapshot = Object.freeze({ appearance: defaults, notice: "" });
  const listeners = new Set<() => void>();
  // 读取和保存共用一条队列。前一项有了结果才开始下一项。
  let tail: Promise<void> = Promise.resolve();
  // 用户最近一次选择的序号。较早一次保存的结果不能改写较新的选择。
  let latest = 0;
  let started = false;
  let closed = false;

  function publish(appearance: Appearance, notice: string): void {
    if (closed || (notice === snapshot.notice && same(appearance, snapshot.appearance))) return;
    snapshot = Object.freeze({ appearance, notice });
    for (const listener of Array.from(listeners)) listener();
  }

  return {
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
          const value = await api.readAppearance();
          if (complete(value)) stored = only(value);
          else notice = notices.damaged;
        } catch (error) {
          notice = reason(error) === "appearance_unreadable" ? notices.damaged : notices.unread;
        }
        if (latest === 0) publish(stored ?? defaults, notice);
      });
      return tail;
    },
    change(next) {
      if (closed || !complete(next)) return;
      const turn = ++latest;
      const chosen = only(next);
      publish(chosen, "");
      tail = tail.then(async () => {
        if (closed) return;
        try {
          const saved = await api.saveAppearance(chosen);
          // 以主进程确认写入的内容为准。回执残缺时保留用户刚选的外观。
          if (turn === latest) publish(complete(saved) ? only(saved) : chosen, "");
        } catch {
          if (turn === latest) publish(defaults, notices.unsaved);
        }
      });
    },
    dismiss() {
      publish(snapshot.appearance, "");
    },
    dispose() {
      closed = true;
      listeners.clear();
    },
  };
}
