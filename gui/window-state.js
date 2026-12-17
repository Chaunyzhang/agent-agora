const initial = Object.freeze({ entry: "messages", messagesId: null, contactsId: null });

function checkId(id) {
  if (typeof id !== "string" || !id.length) throw new TypeError("会话 ID 必须是非空字符串");
}

// 每个窗口创建一个实例。只保存选择，不持有会话数据。
export function createWindowState() {
  let snapshot = initial;
  const changes = new EventTarget();
  const lifetime = new AbortController();

  function activeKey() {
    return snapshot.entry === "messages" ? "messagesId" : "contactsId";
  }

  function update(patch) {
    if (lifetime.signal.aborted || Object.keys(patch).every(key => snapshot[key] === patch[key])) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    changes.dispatchEvent(new Event("change"));
  }

  return {
    getSnapshot: () => snapshot,
    getSelectedId: () => snapshot[activeKey()],
    switchEntry(entry) {
      if (entry !== "messages" && entry !== "contacts") throw new RangeError("未知入口");
      update({ entry });
    },
    select(id) {
      checkId(id);
      update({ [activeKey()]: id });
    },
    clearSelection() {
      update({ [activeKey()]: null });
    },
    // 仅在收到删除确认后调用，搜索结果或列表刷新不代表会话已删除。
    onSessionDeleted(id) {
      checkId(id);
      const patch = {};
      if (snapshot.messagesId === id) patch.messagesId = null;
      if (snapshot.contactsId === id) patch.contactsId = null;
      update(patch);
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("订阅者必须是函数");
      const notify = () => listener(snapshot);
      changes.addEventListener("change", notify, { signal: lifetime.signal });
      return () => changes.removeEventListener("change", notify);
    },
    dispose() {
      lifetime.abort();
      snapshot = initial;
    },
  };
}
