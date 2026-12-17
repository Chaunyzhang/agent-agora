import { createWindowState } from "./window-state.js";
import { createSessions } from "./sessions.js";

const state = createWindowState();
// 被遮挡或最小化时动画帧可暂停。数据到达后仍要更新页面和辅助功能树。
let queued = false;
const sessions = createSessions(window.hubdek, () => {
  if (queued) return;
  queued = true;
  queueMicrotask(() => { if (queued) render(); });
});
const online = () => sessions.connection === "online";
const byId = id => document.getElementById(id);
const clone = id => byId(id).content.firstElementChild.cloneNode(true);
const { drafts } = sessions;
const draft = byId("draft");
const people = byId("people");
let starredOnly = false;
let directoryTop = 0;

const hints = {
  not_joined: "请先加入通信", offline: "启动会话后即可发送消息", not_receiving: "请重新启动收件",
  session_busy: "会话忙碌中", session_uncertain: "正在核实会话状态", forbidden: "没有操作权限",
  not_found: "找不到该记录", disconnected: "后台未连接，正在重连", invalid_request: "请检查输入内容",
  id_conflict: "同一请求的内容有冲突", frame_too_large: "消息过长", history_mismatch: "历史记录不一致",
  unconfirmed: "发送结果待确认", unknown: "执行结果待核实", failed: "执行失败",
  resume_unavailable: "当前会话无法恢复连接", reply_missing: "未能确认回复",
  running: "正在回复…", sending: "正在发送…", stored: "已发送", reply_pending: "正在接收回复…",
};
const hint = code => hints[code] ?? code;

function timeLabel(value) {
  const date = new Date(value);
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function textBlock(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

// 入口、分类和会话是单选导航。只有星标是可独立开关的按钮。
function markCurrent(container, current) {
  const previous = container.querySelector("[aria-current]");
  if (previous === current) return;
  previous?.removeAttribute("aria-current");
  current?.setAttribute("aria-current", "true");
}

// 只复用界面节点，业务数据始终取自 sessions。
function listRows(container, template, items, update, empty) {
  if (!items.length) {
    container.replaceChildren(textBlock("p", empty));
    return;
  }
  const existing = new Map(Array.from(container.children, row => [row.dataset.id, row]));
  for (const [index, item] of items.entries()) {
    const row = existing.get(item.contact_id) ?? clone(template);
    if (!row.dataset.id) row.dataset.id = item.contact_id;
    update(row, item);
    const position = container.children.item(index);
    if (row !== position) container.insertBefore(row, position);
  }
  while (container.childElementCount > items.length) container.lastElementChild.remove();
}

function status(element, item, dotOnly = false) {
  const label = !online() ? "未连接" : item.blocked === "session_busy" ? "忙碌中" :
    item.state === "unknown" ? "待核实" : item.connected ? "运行中" : "未启动";
  element.dataset.running = online() && item.connected;
  element.title = item.error ? hint(item.error) : label;
  if (!dotOnly) element.textContent = label;
}

function power(button, item) {
  const start = item.can_start || !item.connected;
  button.textContent = start ? (item.connected ? "重启收件" : "启动") : "停止";
  button.setAttribute("aria-label", button.textContent + " " + item.name);
  button.dataset.running = !start;
  button.disabled = !online() || sessions.busy.has(item.contact_id) || !(start ? item.can_start : item.can_stop);
  button.onclick = () => sessions.manage(start ? "start" : "stop", item);
}

function openChat(id) {
  state.select(id);
  if (!byId("join").hidden) byId("join").focus();
  else if (draft.disabled) byId("toggle").focus();
  else draft.focus();
}

function renderMessages() {
  const container = byId("conversations");
  const query = byId("find-chat").value.trim().toLowerCase();
  const items = [...sessions.recent.values()].sort((a, b) => b.seq - a.seq)
    .map(last => sessions.contacts.get(last.contact_id)).filter(item => item?.name.toLowerCase().includes(query));
  let current = null;
  listRows(container, "conversation", items, (row, item) => {
    const last = sessions.recent.get(item.contact_id);
    row.querySelector("strong").textContent = item.name;
    row.querySelector("time").textContent = timeLabel(last.created_at);
    row.querySelector(".preview").textContent = (last.mine ? "我：" : "") + last.content;
    status(row.querySelector(".status"), item, true);
    if (item.contact_id === state.getSelectedId()) current = row;
    row.onclick = () => openChat(item.contact_id);
  }, online() ? (query ? "没有匹配的对话" : "暂无对话") : byId("connection").textContent);
  markCurrent(container, current);
}

function contactRow(row, item) {
  const star = row.querySelector(".star");
  star.setAttribute("aria-pressed", item.starred);
  star.title = item.starred ? "取消星标" : "添加星标";
  star.setAttribute("aria-label", star.title + " " + item.name);
  star.disabled = !online() || sessions.busy.has(item.contact_id);
  star.onclick = () => sessions.manage("star", item);
  row.querySelector("strong").textContent = item.name;
  status(row.querySelector(".status"), item);
  row.querySelector(".open").onclick = () => openChat(item.contact_id);
  power(row.querySelector(".power"), item);
}

function renderPeople() {
  const query = byId("find-contact").value.trim().toLowerCase();
  const filter = byId("status").value;
  const matches = [...sessions.contacts.values()].filter(item =>
    (!starredOnly || item.starred) && item.name.toLowerCase().includes(query) &&
    (!filter || item.connected === (filter === "running")));
  byId("category").textContent = starredOnly ? "星标联系人" : "全部联系人";
  listRows(people, "contact", matches, contactRow, !online() ? byId("connection").textContent :
    query || filter ? "没有匹配的联系人" : starredOnly ? "暂无星标联系人" : "暂无联系人");
}

function renderHistory(chat) {
  const history = byId("history");
  const bottom = history.scrollHeight - history.scrollTop - history.clientHeight;
  const follow = history.dataset.id !== chat.id || bottom < 36;
  history.dataset.id = chat.id;
  const rows = [];
  if (chat.before || chat.error) {
    const earlier = textBlock("button", chat.error ? hint(chat.error) + " · 重新加载" : "查看更早消息");
    earlier.id = "earlier";
    earlier.disabled = chat.loading || !online();
    earlier.onclick = async () => {
      const gap = history.scrollHeight - history.scrollTop;
      await sessions.earlier();
      if (sessions.chat !== chat) return;
      renderHistory(chat);
      history.scrollTop = history.scrollHeight - gap;
    };
    rows.push(earlier);
  }
  for (const message of [...chat.messages.values()].sort((a, b) => a.seq - b.seq)) {
    const row = document.createElement("article");
    row.classList.toggle("mine", message.mine);
    row.dataset.id = message.id;
    const turn = message.turn;
    const progress = turn && turn.status !== "replied" ? hint(turn.error || turn.status) : "";
    row.append(textBlock("time", (progress ? progress + "  " : "") + timeLabel(message.created_at)), textBlock("div", message.content));
    rows.push(row);
    if (chat.previews.has(message.id)) {
      const preview = document.createElement("article");
      preview.className = "progress";
      preview.append(textBlock("small", "正在回复…"), textBlock("div", chat.previews.get(message.id)));
      rows.push(preview);
    }
  }
  if (!rows.length) rows.push(textBlock("p", chat.loading ? "正在加载…" : "暂无消息"));
  history.replaceChildren(...rows);
  if (follow) history.scrollTop = history.scrollHeight;
}

function renderChat(item) {
  byId("name").textContent = item.name;
  status(byId("presence"), item);
  power(byId("toggle"), item);
  const join = byId("join");
  join.hidden = item.joined;
  join.disabled = !online() || !item.can_join || sessions.busy.has(item.contact_id);
  join.onclick = () => sessions.manage("join", item);
  renderHistory(sessions.chat);
  draft.disabled = !online() || (!item.can_send && item.blocked !== "session_busy");
  // 忙碌时仍可写下一条草稿，运行状态由标题提供。
  draft.placeholder = !online() ? "后台未连接" : draft.disabled ? hint(item.blocked) : "输入消息，Shift + Enter 换行";
  const content = drafts.get(item.contact_id)?.content ?? "";
  if (draft.value !== content) draft.value = content;
  updateSend();
}

function render() {
  const { entry } = state.getSnapshot();
  const item = sessions.contacts.get(state.getSelectedId());
  sessions.select(item?.contact_id ?? null);
  queued = false;
  const contacts = entry === "contacts";
  if (!byId("directory").hidden) directoryTop = people.scrollTop;

  document.body.dataset.entry = entry;
  const connection = byId("connection");
  connection.dataset.state = sessions.connection;
  connection.dataset.running = online();
  connection.textContent = online() ? "后台已连接" : sessions.connection === "offline" ? "正在重连" : "正在连接";
  const notice = byId("notice");
  notice.hidden = !sessions.error || sessions.error === "disconnected" && !online();
  notice.textContent = hint(sessions.error);
  for (const button of document.querySelectorAll(".create")) {
    button.disabled = !online() || !sessions.profiles.length;
    button.title = online() && !sessions.profiles.length ? "后台未开放新建会话" : "新建会话";
  }
  markCurrent(document.querySelector("nav"), byId(entry));
  byId("recent").hidden = contacts;
  byId("groups").hidden = !contacts;
  byId("welcome").hidden = contacts || !!item;
  byId("directory").hidden = !contacts || !!item;
  byId("chat").hidden = !item;

  if (contacts) {
    markCurrent(byId("groups"), byId(starredOnly ? "starred" : "all"));
    byId("all").querySelector("span").textContent = sessions.contacts.size;
    byId("starred").querySelector("span").textContent = [...sessions.contacts.values()].filter(item => item.starred).length;
    if (!item) {
      renderPeople();
      people.scrollTop = directoryTop;
    }
  } else {
    renderMessages();
  }
  if (item) renderChat(item);
}

function changeCategory(starred) {
  starredOnly = starred;
  byId("find-contact").value = "";
  byId("status").value = "";
  directoryTop = 0;
  people.scrollTop = 0;
  if (state.getSelectedId()) state.clearSelection();
  else render();
}

byId("messages").onclick = () => state.switchEntry("messages");
byId("notice").onclick = () => { sessions.error = ""; byId("notice").hidden = true; };
byId("contacts").onclick = byId("browse").onclick = () => state.switchEntry("contacts");
byId("back").onclick = state.clearSelection;
byId("all").onclick = () => changeCategory(false);
byId("starred").onclick = () => changeCategory(true);
byId("find-chat").oninput = renderMessages;
byId("find-contact").oninput = byId("status").onchange = () => {
  people.scrollTop = 0;
  renderPeople();
};

const composer = byId("composer");
function updateSend() {
  const id = state.getSelectedId();
  const current = drafts.get(id);
  byId("send-status").textContent = hint(current?.error || "");
  composer.querySelector("button").disabled = draft.disabled || !draft.value.trim() ||
    !sessions.contacts.get(id)?.can_send || current?.sending;
}

draft.oninput = () => {
  const id = state.getSelectedId();
  if (draft.value) drafts.set(id, { content: draft.value });
  else drafts.delete(id);
  updateSend();
};
draft.onkeydown = event => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  composer.requestSubmit();
};
composer.onsubmit = event => {
  event.preventDefault();
  sessions.send(state.getSelectedId());
  draft.focus();
};

const dialog = byId("create-dialog");
const agent = byId("agent");
const title = byId("session-name");
const brand = name => ({ codex: "Codex", claude: "Claude", opencode: "OpenCode" }[name] ?? name);
let creation;
function suggestName() {
  const names = new Set([...sessions.contacts.values()].map(item => item.name));
  const prefix = brand(sessions.profiles[agent.selectedIndex].agent);
  let n = 1;
  do { title.placeholder = prefix + " " + String(n++).padStart(2, "0"); } while (names.has(title.placeholder));
}
agent.onchange = suggestName;
for (const button of document.querySelectorAll(".create")) button.onclick = () => {
  agent.replaceChildren(...sessions.profiles.map(profile => new Option(
    brand(profile.agent) + (profile.agent === profile.instance_id ? "" : " · " + profile.instance_id), profile.instance_id)));
  suggestName();
  byId("create-error").hidden = true;
  dialog.showModal();
};
byId("cancel").onclick = () => dialog.close();
byId("new-session").onsubmit = async event => {
  event.preventDefault();
  const name = title.value.trim() || title.placeholder;
  if (creation?.name !== name || creation.instance !== agent.value) {
    creation = { instance: agent.value, name, request: crypto.randomUUID() };
  }
  const controls = [...event.target.elements];
  for (const input of controls) input.disabled = true;
  try {
    const id = await sessions.create(creation.instance, creation.name, creation.request);
    creation = null;
    event.target.reset();
    dialog.close();
    state.switchEntry("contacts");
    changeCategory(false);
    openChat(id);
  } catch (error) {
    byId("create-error").textContent = hint(error.message);
    byId("create-error").hidden = false;
  } finally {
    for (const input of controls) input.disabled = false;
  }
};

state.subscribe(render);
window.addEventListener("pagehide", () => { sessions.dispose(); state.dispose(); }, { once: true });
render();
sessions.connect();
