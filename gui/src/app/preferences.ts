// 本机外观偏好。选择立即生效，读取和各次保存排成一队逐个执行。
// 控制器保留最后一次可靠读取或成功保存的配置，用户的每次改动只记下实际改了的项，叠加在它上面显示和保存。
// 读完之前做出的改动读完后再合并；某次保存失败只撤回那一次的改动，其他已确认的配置和更新的改动照常保留。
// 偏好由主进程按格式校验并保存在本机，不经过产品服务。是否认识每个编号由外观模块按登记清单判断。
// 这里不引用 React 和 DOM。
import { copyAppearance, defaultAppearance, normalizeAppearance, sameAppearance } from "../appearance/index.ts";
import type { Appearance, PageCatalog, PageLook } from "../appearance/index.ts";
import type { DesktopApi } from "../desktop/client.ts";

export type AppearanceApi = Pick<DesktopApi, "readAppearance" | "saveAppearance" | "pickBackground">;

export interface PreferencesSnapshot {
  readonly appearance: Appearance;
  /** 需要明确告知用户的读写问题。没有时为空串。 */
  readonly notice: string;
  /** 本次启动的读取已有结果：读到并采用，或读取失败。为假时显示的是默认外观加上用户已做出的改动。 */
  readonly loaded: boolean;
}

export interface Preferences {
  getSnapshot(): PreferencesSnapshot;
  subscribe(listener: () => void): () => void;
  /** 窗口启动时调用一次。读取期间先用默认外观；读完后以读到的配置为准，再叠加用户在读完前实际改动的项。 */
  load(): Promise<void>;
  /** 立即采用新的选择，只记下与当前显示不同的项，再按提出的先后保存。保存失败时只撤回这一次的改动。 */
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
  unsaved: "外观偏好未能保存，刚才的改动已撤回。",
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

type Scalar = Exclude<keyof Appearance, "pages">;
const scalars = Object.keys(defaultAppearance).filter((field): field is Scalar => field !== "pages");

// 用户一次改动实际改了的项。页面内的视图和配色分开记。
interface Change {
  readonly turn: number;
  readonly fields: Partial<Pick<Appearance, Scalar>>;
  readonly pages: Readonly<Record<string, Partial<PageLook>>>;
}

/** catalog 是每个页面登记的视图，由窗口入口按页面清单给出。 */
export function createPreferences(api: AppearanceApi, catalog: PageCatalog): Preferences {
  const defaults = copyAppearance(defaultAppearance);
  let snapshot: PreferencesSnapshot = Object.freeze({ appearance: defaults, notice: "", loaded: false });
  const listeners = new Set<() => void>();
  // 读取和保存共用一条队列。前一项有了结果才开始下一项。
  let tail: Promise<void> = Promise.resolve();
  // 最后一次可靠读取或成功保存的配置。读完之前为空，以默认外观为底。
  let confirmed: Appearance | null = null;
  // 尚未有保存结果的改动，按提出的先后排列。
  let pending: Change[] = [];
  let latest = 0;
  let started = false;
  let closed = false;

  // 没有记录的页面用该页登记的第一种视图，配色跟随皮肤。
  function lookOf(pages: Appearance["pages"], page: string): PageLook {
    return Object.hasOwn(pages, page) ? pages[page] as PageLook : { view: catalog[page]?.[0] ?? "", palette: "skin" };
  }

  function difference(turn: number, from: Appearance, to: Appearance): Change {
    const fields: Partial<Pick<Appearance, Scalar>> = {};
    for (const field of scalars) if (to[field] !== from[field]) Object.assign(fields, { [field]: to[field] });
    const pages: Record<string, Partial<PageLook>> = {};
    for (const page of new Set([...Object.keys(from.pages), ...Object.keys(to.pages)])) {
      const before = lookOf(from.pages, page);
      const after = lookOf(to.pages, page);
      const look: { view?: string; palette?: PageLook["palette"] } = {};
      if (after.view !== before.view) look.view = after.view;
      if (after.palette !== before.palette) look.palette = after.palette;
      if (Object.keys(look).length) pages[page] = look;
    }
    return { turn, fields, pages };
  }

  function apply(base: Appearance, changes: readonly Change[]): Appearance {
    const result = copyAppearance(base);
    const pages: Record<string, PageLook> = { ...result.pages };
    for (const change of changes) {
      Object.assign(result, change.fields);
      for (const [page, look] of Object.entries(change.pages)) {
        const now = lookOf(pages, page);
        pages[page] = { view: look.view ?? now.view, palette: look.palette ?? now.palette };
      }
    }
    result.pages = pages;
    return result;
  }

  // 当前显示：已确认的配置加上所有尚未有结果的改动。
  const current = (): Appearance => apply(confirmed ?? defaults, pending);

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
        // 读到的配置作为确认的底，读完前的改动叠加在上面。读取本身没有问题时，保留期间出现的提示。
        confirmed = stored ?? copyAppearance(defaults);
        publish(current(), notice || snapshot.notice, true);
      });
      return tail;
    },
    change(next) {
      if (closed || !complete(next, catalog)) return;
      const turn = ++latest;
      pending.push(difference(turn, current(), next));
      // 新的有效选择取代之前的提示。
      publish(current(), "");
      tail = tail.then(async () => {
        if (closed) return;
        // 轮到保存时才组合：已确认的配置加上到这一次为止的改动。读完前的改动此时已有读取结果作底。
        const value = apply(confirmed ?? defaults, pending.filter(change => change.turn <= turn));
        try {
          const saved = await api.saveAppearance(value);
          // 以主进程确认写入的内容为准，回执残缺时以发出的内容为准。回执只确认已落盘的数据，不改当前提示。
          confirmed = complete(saved, catalog) ? copyAppearance(saved) : value;
          pending = pending.filter(change => change.turn > turn);
          publish(current(), snapshot.notice);
        } catch {
          // 只撤回这一次的改动。更早的改动已有结果，更晚的仍在排队。
          pending = pending.filter(change => change.turn !== turn);
          publish(current(), notices.unsaved);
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
