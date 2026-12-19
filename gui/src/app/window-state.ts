// 窗口的导航选择。每个窗口创建一个实例，只保存当前页面和各页面选中的联系人，不持有会话数据。
// 有哪些页面由创建方按页面清单给出，第一项是初始页面。
// 不引用 React、DOM 和桌面接口，Node 测试可以直接导入本文件。

/** 页面编号，来自页面清单。 */
export type Entry = string;

/** 只读快照。每次变化都换一个新对象，旧快照不随之改变。 */
export interface WindowSnapshot {
  readonly entry: Entry;
  /** 每个页面各自选中的联系人。 */
  readonly selected: Readonly<Record<Entry, string | null>>;
}

export interface WindowState {
  getSnapshot(): WindowSnapshot;
  /** 当前页面选中的联系人。各页面各记各的。 */
  getSelectedId(): string | null;
  switchEntry(entry: Entry): void;
  select(id: string): void;
  clearSelection(): void;
  /** 仅在收到删除确认后调用，搜索结果或列表刷新不代表会话已删除。 */
  onSessionDeleted(id: string): void;
  subscribe(listener: (snapshot: WindowSnapshot) => void): () => void;
  dispose(): void;
}

function checkId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !id.length) throw new TypeError("会话 ID 必须是非空字符串");
}

function freeze(entry: Entry, selected: Record<Entry, string | null>): WindowSnapshot {
  return Object.freeze({ entry, selected: Object.freeze(selected) });
}

export function createWindowState(entries: readonly Entry[]): WindowState {
  const names = [...entries];
  const [first] = names;
  if (first === undefined || names.some(name => typeof name !== "string" || !name.length) ||
    new Set(names).size !== names.length) {
    throw new TypeError("页面清单必须是不重复的非空编号");
  }
  const initial = freeze(first, Object.fromEntries(names.map(name => [name, null])));
  let snapshot = initial;
  const changes = new EventTarget();
  const lifetime = new AbortController();

  function update(entry: Entry, selected: Record<Entry, string | null>): void {
    if (lifetime.signal.aborted ||
      (entry === snapshot.entry && names.every(name => selected[name] === snapshot.selected[name]))) return;
    snapshot = freeze(entry, selected);
    changes.dispatchEvent(new Event("change"));
  }

  // 只改当前页面的选择。其他页面保留自己的上次选择。
  function choose(id: string | null): void {
    update(snapshot.entry, { ...snapshot.selected, [snapshot.entry]: id });
  }

  return {
    getSnapshot: () => snapshot,
    getSelectedId: () => snapshot.selected[snapshot.entry] ?? null,
    switchEntry(entry) {
      // 调用方可能是未经类型检查的脚本，运行时仍要拒绝未知页面。
      if (!names.includes(entry)) throw new RangeError("未知入口");
      update(entry, { ...snapshot.selected });
    },
    select(id) {
      checkId(id);
      choose(id);
    },
    clearSelection() {
      choose(null);
    },
    onSessionDeleted(id) {
      checkId(id);
      const selected = Object.fromEntries(names.map(name => {
        const current = snapshot.selected[name] ?? null;
        return [name, current === id ? null : current];
      }));
      update(snapshot.entry, selected);
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("订阅者必须是函数");
      const notify = (): void => listener(snapshot);
      changes.addEventListener("change", notify, { signal: lifetime.signal });
      return () => changes.removeEventListener("change", notify);
    },
    dispose() {
      lifetime.abort();
      snapshot = initial;
    },
  };
}
