// 窗口的导航选择。每个窗口创建一个实例，只保存入口和各入口选中的联系人，不持有会话数据。
// 不引用 React、DOM 和桌面接口，Node 测试可以直接导入本文件。

export type Entry = "messages" | "contacts";

/** 只读快照。每次变化都换一个新对象，旧快照不随之改变。 */
export interface WindowSnapshot {
  readonly entry: Entry;
  readonly messagesId: string | null;
  readonly contactsId: string | null;
}

export interface WindowState {
  getSnapshot(): WindowSnapshot;
  /** 当前入口选中的联系人。消息和通讯录各记各的。 */
  getSelectedId(): string | null;
  switchEntry(entry: Entry): void;
  select(id: string): void;
  clearSelection(): void;
  /** 仅在收到删除确认后调用，搜索结果或列表刷新不代表会话已删除。 */
  onSessionDeleted(id: string): void;
  subscribe(listener: (snapshot: WindowSnapshot) => void): () => void;
  dispose(): void;
}

const initial: WindowSnapshot = Object.freeze<WindowSnapshot>({ entry: "messages", messagesId: null, contactsId: null });

function checkId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !id.length) throw new TypeError("会话 ID 必须是非空字符串");
}

export function createWindowState(): WindowState {
  let snapshot = initial;
  const changes = new EventTarget();
  const lifetime = new AbortController();

  // 只改当前入口的选择。另一个入口保留自己的上次选择。
  function chosen(id: string | null): Partial<WindowSnapshot> {
    return snapshot.entry === "messages" ? { messagesId: id } : { contactsId: id };
  }

  function update(patch: Partial<WindowSnapshot>): void {
    const next: WindowSnapshot = { ...snapshot, ...patch };
    if (lifetime.signal.aborted || (next.entry === snapshot.entry &&
        next.messagesId === snapshot.messagesId && next.contactsId === snapshot.contactsId)) return;
    snapshot = Object.freeze(next);
    changes.dispatchEvent(new Event("change"));
  }

  return {
    getSnapshot: () => snapshot,
    getSelectedId: () => (snapshot.entry === "messages" ? snapshot.messagesId : snapshot.contactsId),
    switchEntry(entry) {
      // 调用方可能是未经类型检查的脚本，运行时仍要拒绝未知入口。
      const name: string = entry;
      if (name !== "messages" && name !== "contacts") throw new RangeError("未知入口");
      update({ entry: name });
    },
    select(id) {
      checkId(id);
      update(chosen(id));
    },
    clearSelection() {
      update(chosen(null));
    },
    onSessionDeleted(id) {
      checkId(id);
      update({
        messagesId: snapshot.messagesId === id ? null : snapshot.messagesId,
        contactsId: snapshot.contactsId === id ? null : snapshot.contactsId,
      });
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
