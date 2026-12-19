// 本机外观偏好。选择立即生效，读取和各次保存排成一队逐个执行。
// 控制器保留最后一次可靠读取或成功保存的配置，用户的每次改动只记下实际改了的项，叠加在它上面显示和保存。
// 读完之前做出的改动读完后再合并；某次保存失败只撤回那一次的改动，其他已确认的配置和更新的改动照常保留。
// 读不到已有配置时不确认任何配置：改动在写入前再读一次，仍读不到就不保存，撤回这次改动并提示。
// 保存结果只在改动之后没有出现新的提示事件时，才能显示自己的提示；回滚数据不受此限。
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
  damaged: "已保存的外观偏好无法识别，当前使用默认外观。读取恢复之前，改动不会保存，以免覆盖原有设置。",
  partial: "已保存的外观偏好中有几项无法识别，这几项已恢复默认，其余照常生效。重新选择后会覆盖保存。",
  unread: "暂时无法读取外观偏好，当前使用默认外观。读取恢复之前，改动不会保存，以免覆盖原有设置。",
  unsaved: "外观偏好未能保存，刚才的改动已撤回。",
  unconfirmed: "仍然读不到已保存的外观偏好，刚才的改动没有保存，已撤回，以免覆盖原有设置。",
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
  /** 做出改动时的提示事件序号。 */
  readonly mark: number;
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
  // 最后一次可靠读取或成功保存的配置。读完之前和读不到时为空，显示以默认外观为底，保存前要再读。
  let confirmed: Appearance | null = null;
  // 尚未有保存结果的改动，按提出的先后排列。
  let pending: Change[] = [];
  let latest = 0;
  // 提示事件序号：读取结果、选图错误和用户关闭提示各算一次。新的有效选择清除提示，不算在内。
  let noticeEvents = 0;
  let started = false;
  let closed = false;

  // 没有记录的页面用该页登记的第一种视图，配色跟随皮肤。
  function lookOf(pages: Appearance["pages"], page: string): PageLook {
    return Object.hasOwn(pages, page) ? pages[page] as PageLook : { view: catalog[page]?.[0] ?? "", palette: "skin" };
  }

  function difference(from: Appearance, to: Appearance): Pick<Change, "fields" | "pages"> {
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
    return { fields, pages };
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

  // 由事件带来的提示，之前做出的改动从此无权再改提示。
  function announce(notice: string, loaded = snapshot.loaded): void {
    noticeEvents += 1;
    publish(current(), notice, loaded);
  }

  // 撤回一次改动。之后出现过提示事件时只回滚数据，保留那条更新的提示。
  function withdraw(change: Change, notice: string): void {
    pending = pending.filter(one => one !== change);
    publish(current(), change.mark === noticeEvents ? notice : snapshot.notice);
  }

  // 读取已有配置。读不到可用的配置时 stored 为空。
  async function readStored(): Promise<{ stored?: Appearance; notice: string }> {
    try {
      const result = await api.readAppearance();
      if (typeof result !== "object" || result === null || typeof result.value !== "object" ||
        result.value === null) return { notice: notices.damaged };
      // 逐项采用。不认识的项回到默认，其余照常生效，提示一次。
      const { appearance, unrecognized } = normalizeAppearance(result.value, catalog);
      return { stored: appearance, notice: unrecognized || result.dropped !== false ? notices.partial : "" };
    } catch (error) {
      return { notice: reason(error) === "appearance_unreadable" ? notices.damaged : notices.unread };
    }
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
        const { stored, notice } = await readStored();
        // 读到的配置作为确认的底，读完前的改动叠加在上面。读不到时仍不确认，显示先以默认外观为底。
        confirmed = stored ?? null;
        // 读取本身没有问题时，保留期间出现的提示。
        if (notice) announce(notice, true);
        else publish(current(), snapshot.notice, true);
      });
      return tail;
    },
    change(next) {
      if (closed || !complete(next, catalog)) return;
      const turn = ++latest;
      const change: Change = { turn, mark: noticeEvents, ...difference(current(), next) };
      pending.push(change);
      // 新的有效选择取代之前的提示。
      publish(current(), "");
      tail = tail.then(async () => {
        if (closed) return;
        let base = confirmed;
        if (base === null) {
          // 还没有确认过原配置：写入前再读一次。仍读不到时不保存，不重试。
          const { stored, notice } = await readStored();
          if (closed) return;
          if (stored === undefined) {
            withdraw(change, notices.unconfirmed);
            return;
          }
          confirmed = base = stored;
          publish(current(), notice && change.mark === noticeEvents ? notice : snapshot.notice);
        }
        // 轮到保存时才组合：已确认的配置加上到这一次为止的改动。读完前的改动此时已有读取结果作底。
        const value = apply(base, pending.filter(one => one.turn <= turn));
        try {
          const saved = await api.saveAppearance(value);
          // 以主进程确认写入的内容为准，回执残缺时以发出的内容为准。回执只确认已落盘的数据，不改当前提示。
          confirmed = complete(saved, catalog) ? copyAppearance(saved) : value;
          pending = pending.filter(one => one.turn > turn);
          publish(current(), snapshot.notice);
        } catch {
          // 只撤回这一次的改动。更早的改动已有结果，更晚的仍在排队。
          withdraw(change, notices.unsaved);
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
        announce(code === "background_too_large" ? notices.imageTooLarge
          : code === "background_unsupported" ? notices.imageUnsupported : notices.imageUnsaved);
        return;
      }
      if (id === null || closed) return;
      const next = { ...snapshot.appearance, background: id };
      if (complete(next, catalog)) preferences.change(next);
      else announce(notices.imageUnsaved);
    },
    dismiss() {
      announce("");
    },
    dispose() {
      closed = true;
      listeners.clear();
    },
  };
  return preferences;
}
