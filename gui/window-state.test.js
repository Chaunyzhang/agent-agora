import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWindowState as create } from "./src/app/window-state.ts";

// 官方页面清单。页面清单由窗口入口给出，这里按同样的顺序传入。
const createWindowState = () => create(["messages", "contacts"]);
const shape = (entry, messages, contacts) => ({ entry, selected: { messages, contacts } });

test("默认打开消息，快照只读，旧快照不随选择改变", () => {
  const state = createWindowState();
  const before = state.getSnapshot();
  assert.deepEqual(before, shape("messages", null, null));
  assert.equal(state.getSelectedId(), null);
  assert.throws(() => { before.selected.messages = "Codex"; }, TypeError);
  assert.throws(() => { before.entry = "contacts"; }, TypeError);
  state.select("Claude");
  assert.equal(before.selected.messages, null);
  assert.equal(state.getSelectedId(), "Claude");
});

test("消息和通讯录分别恢复上次选择，清空只影响当前入口", () => {
  const state = createWindowState();
  state.select("Claude");
  state.switchEntry("contacts");
  assert.equal(state.getSelectedId(), null);
  state.select("Codex");
  state.switchEntry("messages");
  assert.equal(state.getSelectedId(), "Claude");
  state.switchEntry("contacts");
  assert.equal(state.getSelectedId(), "Codex");
  state.clearSelection();
  assert.equal(state.getSelectedId(), null);
  state.switchEntry("messages");
  assert.equal(state.getSelectedId(), "Claude");
});

test("只通知实际变化，取消订阅不影响其他订阅者", () => {
  const state = createWindowState();
  const snapshots = [];
  const selected = [];
  const unsubscribe = state.subscribe(snapshot => snapshots.push(snapshot));
  state.subscribe(() => selected.push(state.getSelectedId()));
  const before = state.getSnapshot();
  state.switchEntry("messages");
  state.clearSelection();
  assert.equal(state.getSnapshot(), before);
  state.select("Claude");
  state.select("Claude");
  state.switchEntry("contacts");
  unsubscribe();
  unsubscribe();
  state.select("Codex");
  assert.deepEqual(snapshots, [
    shape("messages", "Claude", null),
    shape("contacts", "Claude", null),
  ]);
  assert.deepEqual(selected, ["Claude", null, "Codex"]);
});

test("两个入口选中同一会话时，确认删除一次清空并只通知一次", () => {
  const state = createWindowState();
  state.select("Codex");
  state.switchEntry("contacts");
  state.select("Codex");
  const seen = [];
  state.subscribe(snapshot => seen.push(snapshot));
  state.onSessionDeleted("other");
  state.onSessionDeleted("Codex");
  state.onSessionDeleted("Codex");
  assert.deepEqual(seen, [shape("contacts", null, null)]);
});

test("迟到的删除确认只清除仍匹配的选择", () => {
  const state = createWindowState();
  state.select("Codex");
  state.switchEntry("contacts");
  state.select("Codex");
  state.select("Claude");
  state.onSessionDeleted("Codex");
  assert.equal(state.getSelectedId(), "Claude");
  state.switchEntry("messages");
  assert.equal(state.getSelectedId(), null);
});

test("窗口相互独立，释放后不再通知，重新创建不恢复旧选择", () => {
  const first = createWindowState();
  const second = createWindowState();
  first.switchEntry("contacts");
  first.select("Codex");
  const seen = [];
  first.subscribe(snapshot => seen.push(snapshot));
  second.select("Claude");
  assert.equal(first.getSelectedId(), "Codex");
  first.dispose();
  first.dispose();
  first.select("stale");
  assert.deepEqual(seen, []);
  assert.deepEqual(first.getSnapshot(), createWindowState().getSnapshot());
  assert.equal(second.getSelectedId(), "Claude");
});

test("拒绝未知入口和无效参数，保持原有选择", () => {
  const state = createWindowState();
  state.select("Codex");
  const before = state.getSnapshot();
  assert.throws(() => state.switchEntry("other"), RangeError);
  assert.throws(() => state.select(null), TypeError);
  assert.throws(() => state.select(""), TypeError);
  assert.throws(() => state.onSessionDeleted(undefined), TypeError);
  assert.throws(() => state.subscribe(null), TypeError);
  assert.equal(state.getSnapshot(), before);
});

test("页面清单决定入口：新增页面各记各的选择，不影响已有页面", () => {
  const state = create(["messages", "contacts", "blank"]);
  assert.deepEqual(state.getSnapshot(), { entry: "messages", selected: { messages: null, contacts: null, blank: null } });
  state.select("Claude");
  state.switchEntry("blank");
  assert.equal(state.getSelectedId(), null);
  state.select("Codex");
  state.switchEntry("contacts");
  assert.equal(state.getSelectedId(), null);
  state.switchEntry("blank");
  assert.equal(state.getSelectedId(), "Codex");
  state.switchEntry("messages");
  assert.equal(state.getSelectedId(), "Claude");
  assert.deepEqual(create(["stats", "messages"]).getSnapshot().entry, "stats", "第一项是初始页面");
  for (const broken of [[], [""], ["messages", "messages"], [1], null]) {
    assert.throws(() => create(broken), TypeError);
  }
});

test("窗口组装、导航和入口状态不写死页面编号，页面只在页面清单里登记", () => {
  for (const file of ["src/app/App.tsx", "src/app/Navigation.tsx", "src/app/main.tsx", "src/app/window-state.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(source, /["'](?:messages|contacts)["']/, `${file} 不应点名具体页面`);
  }
  const pages = readFileSync(new URL("src/app/pages.tsx", import.meta.url), "utf8");
  assert.match(pages, /id: "messages"/);
  assert.match(pages, /id: "contacts"/);
});
