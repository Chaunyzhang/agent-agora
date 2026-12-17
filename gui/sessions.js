// 窗口只缓存列表和当前打开的一段历史。正式消息、权限、执行进度都来自产品服务。
export function createSessions(api, changed) {
  const contacts = new Map();
  const recent = new Map();
  const drafts = new Map();
  const busy = new Set();
  const data = { contacts, recent, drafts, busy, profiles: [], chat: null, connection: "connecting", error: "" };
  let cursor, reconnect, closed = false;

  function contact(item) {
    contacts.set(item.contact_id, item);
  }

  function confirmed(turn) {
    const draft = drafts.get(turn.contact_id);
    if (draft?.request !== turn.request_id) return;
    if (turn.stored) drafts.delete(turn.contact_id);
    else if (turn.status === "unconfirmed" || turn.status === "failed") draft.error = turn.error || turn.status;
  }

  function current(message) {
    return data.chat?.id === message.contact_id &&
      contacts.get(message.contact_id)?.conversation_id === message.conversation_id;
  }

  function receive(frame) {
    if (frame.type === "contact") contact(frame.contact);
    if (frame.type === "message") {
      const m = frame.message;
      if (m.turn) confirmed(m.turn);
      if ((recent.get(m.contact_id)?.seq ?? -1) < m.seq) recent.set(m.contact_id, m);
      if (!current(m)) return;
      const { messages, previews } = data.chat;
      if (!messages.has(m.id)) messages.set(m.id, m);
      if (m.reply_to) previews.delete(m.reply_to);
    }
    if (frame.type === "turn") {
      const t = frame.turn;
      confirmed(t);
      if (!current(t)) return;
      const chat = data.chat;
      const original = chat.messages.get(t.message_id);
      if (original) chat.messages.set(t.message_id, { ...original, turn: t });
      else if (chat.loading) chat.progress.set(t.message_id, t);
      if (["replied", "failed", "unknown"].includes(t.status)) chat.previews.delete(t.message_id);
    }
    if (frame.type === "preview" && current(frame)) {
      const previews = data.chat.previews;
      const prior = frame.mode === "append" ? previews.get(frame.message_id) ?? "" : "";
      previews.set(frame.message_id, prior + frame.text);
    }
  }

  async function load(chat) {
    if (!chat || chat.loading) return;
    chat.loading = true;
    chat.error = "";
    changed();
    try {
      const page = await api.history(chat.id, chat.before);
      if (data.chat !== chat) return;
      if (!current(page)) throw new Error("history_mismatch");
      for (const m of page.messages) {
        const turn = chat.progress.get(m.id);
        if (!chat.messages.has(m.id)) chat.messages.set(m.id, turn ? { ...m, turn } : m);
        if (m.reply_to) chat.previews.delete(m.reply_to);
      }
      chat.before = page.next_cursor;
    } catch (error) {
      chat.error = error.message;
      if (chat.error === "history_mismatch") chat.messages.clear();
    } finally {
      chat.loading = false;
      chat.progress.clear();
      if (data.chat === chat) changed();
    }
  }

  function open(id) {
    data.chat = id ? { id, messages: new Map(), previews: new Map(), progress: new Map() } : null;
    return load(data.chat);
  }

  async function snapshot() {
    const index = new Map();
    let page;
    do {
      page = await api.recent(page?.next_cursor);
      for (const { contact_id, last } of page.conversations) index.set(contact_id, last);
    } while (page.next_cursor);
    const directory = await api.contacts();
    contacts.clear();
    directory.contacts.forEach(contact);
    data.profiles = directory.profiles;
    recent.clear();
    index.forEach((last, id) => recent.set(id, last));
    if (data.chat) await open(contacts.has(data.chat.id) ? data.chat.id : null);
  }

  async function checkDrafts() {
    for (const draft of [...drafts.values()]) {
      if (!draft.request) continue;
      try { confirmed(await api.turn(draft.request)); }
      catch (error) { if (error.message !== "not_found") draft.error = error.message; }
    }
  }

  function offline(error) {
    data.connection = "offline";
    data.error = error;
    data.chat?.previews.clear();
    changed();
    reconnect = setTimeout(connect, 1500);
  }

  function connect() {
    // 先订阅再读快照。串行消费，游标只越过已合入的事件，和翻页游标分开。
    let queue = Promise.resolve();
    let ended = false;
    api.watch(cursor, frame => {
      queue = queue.then(async () => {
        if (closed || ended) return;
        if (frame.type === "disconnected") {
          ended = true;
          return offline("disconnected");
        }
        if (frame.type === "reset") await snapshot();
        else if (frame.type === "ready") {
          await checkDrafts();
          data.connection = "online";
          data.error = "";
          if (data.chat?.error && !data.chat.loading) await load(data.chat);
        } else receive(frame);
        if (frame.cursor) cursor = frame.cursor;
        changed();
      }).catch(error => {
        ended = true;
        cursor = undefined;
        if (!closed) offline(error.message);
      });
    });
  }

  async function manage(action, item) {
    const id = item.contact_id;
    if (busy.has(id) || data.connection !== "online") return;
    busy.add(id);
    data.error = "";
    changed();
    try {
      if (action === "star") await api.star(id, !item.starred);
      else await api[action](item.session_id);
    } catch (error) {
      data.error = error.message;
    } finally {
      busy.delete(id);
      changed();
    }
  }

  async function send(id) {
    const draft = drafts.get(id);
    if (!contacts.get(id)?.can_send || data.connection !== "online" ||
        !draft?.content.trim() || draft.sending) return;
    // 仅用户再次提交未确认的原稿时复用请求号。后台自行处理投递与执行。
    draft.request ??= crypto.randomUUID();
    draft.sending = true;
    draft.error = "";
    changed();
    try {
      confirmed(await api.send(id, draft.request, draft.content));
    } catch (error) {
      draft.error = error.message;
    } finally {
      draft.sending = false;
      changed();
    }
  }

  return Object.assign(data, {
    connect, manage, send,
    select(id) { if (id !== (data.chat?.id ?? null)) return open(id); },
    earlier() { return load(data.chat); },
    async create(instance, title, request) {
      const item = await api.create(instance, title, request);
      if (!contacts.has(item.contact_id)) contact(item);
      return item.contact_id;
    },
    dispose() { closed = true; clearTimeout(reconnect); },
  });
}
