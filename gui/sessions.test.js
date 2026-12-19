import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createSessions } from "./src/model/sessions.ts";
import { activityLabels, deliveryHint, turnLabel } from "./src/model/labels.ts";

const side = id => ({ contact_id: id, conversation_id: "chat-" + id });
const page = (id, messages, next_cursor = null) => ({ ...side(id), messages, next_cursor });
const letter = id => ({
  ...side(id), id: "letter", seq: 8, mine: false,
  peer: { from: "A", to: "B", direction: id === "A" ? "outgoing" : "incoming" },
});
const turn = status => ({ ...side("A"), message_id: "own", request_id: "request", status, stored: true });
const own = status => ({ ...side("A"), id: "own", seq: 6, mine: true, turn: turn(status) });

async function setup(t, history, overrides = {}) {
  let receive;
  const calls = [];
  const sessions = createSessions({
    watch(after, listener) { receive = listener; },
    async contacts() { return { contacts: ["A", "B", "C"].map(side), profiles: [] }; },
    async recent() { return { conversations: [{ ...side("A"), last: own("running") }] }; },
    async send() { calls.push("send"); },
    history, ...overrides,
  }, () => {});
  t.after(() => { sessions.dispose(); assert.deepEqual(calls, []); });
  sessions.connect();
  receive({ type: "reset", cursor: "session-0" });
  receive({ type: "ready", cursor: "session-0" });
  await flush();
  return { sessions, push: frame => receive(frame) };
}

const report = state => ({ request_id: "request", state, root_run: null, attempts: [] });

test("切换、离线或查询失效时，工作区检查不能声称操作状态已经刷新", async t => {
  const { sessions: s, push } = await setup(t, id => page(id, []));
  await s.select("A");
  assert.equal(await s.checkContact("A", () => false), false);
  assert.equal(await s.checkContact("A"), true);
  const old = s.checkContact("A");
  await s.select("B");
  assert.equal(await old, false);
  push({ type: "disconnected" });
  await flush();
  assert.equal(await s.checkContact("B"), false);
});

test("切换与阅读零写入，待机普通提交不附唤醒参数，未许可不能发，重试保留原意", async t => {
  const calls = [];
  const standby = { joined:true, connected:false, receiving:false, state:"offline", can_wake:true,
    can_send:true, blocked:null, execution_blocked:null };
  const { sessions: s, push } = await setup(t, id => page(id, [letter(id)]), {
    async contacts() { return { contacts:["A","B"].map(id => ({ ...side(id), ...standby })), profiles:[] }; },
    async start() { calls.push("start"); }, async join() { calls.push("join"); },
    async send(...args) { calls.push(args); throw Error("timeout"); },
  });
  await s.select("A");
  await s.select("B");
  await s.select(null);
  await s.select("A");
  const change = async options => {
    push({ type: "contact", contact: { ...side("A"), ...standby, ...options } });
    await flush();
  };
  s.drafts.set("A", { content: "普通发送" });
  await change({ can_send:false, blocked:"forbidden" });
  await s.send("A");
  assert.deepEqual(calls, []);
  await change({ publisher: "agent" });
  await s.send("A");
  assert.deepEqual(calls[0], ["A", s.drafts.get("A").request, "普通发送"]);
  await change({ publisher:"agent", execution_blocked:"session_busy", can_queue:false });
  await s.send("A", true);
  assert.equal(calls.length, 1, "原请求不能变成仅保存");
  s.drafts.set("A", { content: "保留原意" });
  await s.send("A", true);
  await change({ publisher: "agent" });
  assert.equal(calls.length, 2);
  await s.send("A");
  assert.deepEqual(calls[2], calls[1]);
  assert.equal(calls[2][3], true);
});

test("停止按原请求防连点，受理仅待核实，终态事件胜过迟到回读", async t => {
  const pending = Promise.withResolvers(), calls = [];
  const { sessions: s, push } = await setup(t, id => page(id, [own("running"),letter(id)]), {
    async cancel(id) { calls.push(id); return { requested:true }; },
    async turn(id) { calls.push("read " + id); return pending.promise; },
  });
  await s.select("A");
  const m = s.chat.messages.get("own");
  await s.cancel({ ...m });
  await s.cancel(s.chat.messages.get("letter"));
  const call = s.cancel(m);
  await s.cancel(m);
  await flush();
  assert.deepEqual(calls, ["request","read request"]);
  assert.equal(s.chat.messages.get("own").turn.status, "running");
  assert.ok(s.cancellations.get("request").accepted);
  push({ type:"turn", turn:{ ...turn("unknown"), error:"cancelled" } });
  await flush();
  pending.resolve(turn("running"));
  await call;
  assert.equal(s.chat.messages.get("own").turn.status, "unknown");
  assert.equal(s.cancellations.size,0);
  assert.match(turnLabel(s.chat.messages.get("own").turn), /待核实/);
});

test("取消等待项只核对原请求，切换后回执不影响另一会话，重开不重提", async t => {
  const gate = Promise.withResolvers(), calls = [];
  let item = own("queued");
  const { sessions:s } = await setup(t, id => page(id, id === "A" ? [item] : []), {
    async cancel(id) { calls.push(id); return gate.promise; },
    async turn(id) { calls.push("read " + id); return item.turn; },
  });
  await s.select("A");
  const m = s.chat.messages.get("own");
  const call = s.cancel(m);
  await s.select("B");
  item = own("failed");
  item.turn.error = "cancelled";
  gate.resolve({ requested:true });
  await call;
  assert.equal(s.chat.messages.size,0);
  assert.equal(s.error,"");
  await s.select("A");
  await s.cancel(m);
  await s.cancel(s.chat.messages.get("own"));
  assert.deepEqual(calls, ["request","read request"]);
  assert.equal(s.cancellations.size,0);
});

test("取消被拒或回执中断后仍读原状态，不能假定已停或自动重试", async t => {
  for (const reject of [true,false]) {
    let writes = 0, reads = 0;
    const { sessions:s } = await setup(t, id => page(id, [own("running")]), {
      async cancel() { writes++; if (reject) throw Error("disconnected"); return { requested:false }; },
      async turn() { reads++; return turn("running"); },
    });
    await s.select("A");
    await s.cancel(s.chat.messages.get("own"));
    assert.deepEqual([writes,reads],[1,1]);
    assert.ok(s.cancellations.get("request").error);
    assert.equal(s.chat.messages.get("own").turn.status,"running");
  }
});

test("取消后切走时丢失收尾事件，重置仍按原请求号核实，不再次取消", async t => {
  const calls = [];
  let status = "running";
  const { sessions: s, push } = await setup(t, id => page(id, id === "A" ? [own("running")] : []), {
    async cancel(id) { calls.push("cancel " + id); return { requested:true }; },
    async turn(id) { calls.push("read " + id); return turn(status); },
  });
  await s.select("A");
  await s.cancel(s.chat.messages.get("own"));
  await s.select("B");
  status = "unknown";
  push({ type: "reset", cursor: "new-epoch" });
  await flush();
  assert.deepEqual(calls, ["cancel request","read request","read request"]);
  assert.equal(s.chat.id, "B");
  assert.equal(s.chat.messages.size, 0);
  assert.equal(s.cancellations.size, 0);
});

test("收尾、执行、保存和实际收件分别说明，拒绝的用户发送的消息也支持自定义地址", () => {
  const names = new Map([["addr-a", "作者"], ["addr-b", "校对"]]);
  const value = { ...report("closed"), root_run: { session_id: "addr-a", status: "failed" }, attempts: [] };
  const base = { id: "one", from: "addr-a", to: "addr-b", action: "send", parent_id: null };
  value.attempts.push(
    { ...base, delivery: "pending", relay: "unconfirmed" },
    { ...base, id: "two", delivery: "unconfirmed", relay: "unconfirmed" },
    { ...base, id: "three", delivery: "stored", relay: "blocked", reason: "peer_turn_limit", received: null },
    { ...base, id: "four", delivery: "rejected", to: "custom-owner", relay: "blocked", reason: "action_denied" },
  );
  const { state, first, steps } = activityLabels({ value }, own("completed"), names);
  assert.match(state, /收尾/);
  assert.match(first, /作者.*失败/);
  assert.match(steps[0].detail, /等待.*回执/);
  assert.match(steps[1].detail, /保存未确认/);
  assert.match(steps[2].detail, /已保存.*收件未核实.*受阻.*上限/);
  assert.match(steps[3].title, /作者.*我/);
  assert.match(steps[3].detail, /拒绝.*未获准/);
  assert.doesNotMatch(JSON.stringify(steps), /addr-|custom-owner|未收到|执行完成/);
});

test("处理经过中两次回复分别归到首次执行和接力，引用旧消息不会变成本次正式回复", () => {
  const value = report("closed");
  const reply = { from: "A", to: "user", action: "reply", delivery: "stored", relay: "not_requested", reply_to: "own" };
  value.attempts.push(
    { id: "step", from: "A", to: "B", action: "send", delivery: "stored", relay: "scheduled" },
    { id: "first", ...reply, message_id: "one" },
    { id: "next", from: "B", to: "A", parent_id: "step", action: "reply", delivery: "stored", relay: "scheduled" },
    { id: "second", ...reply, message_id: "two", parent_id: "next" },
    { id: "other", ...reply, message_id: "three", reply_to: "older" },
  );
  const { steps } = activityLabels({ value }, own("replied"), new Map([["A", "编辑"], ["B", "翻译"]]));
  assert.equal(steps.length, 5);
  assert.match(steps[0].detail, /已安排.*执行待核实/);
  assert.match(steps[1].title, /回复原消息.*首次执行/);
  assert.match(steps[3].title, /回复原消息.*第 3 步/);
  assert.match(steps[4].title, /回复其他消息/);
});

test("只从当前本人原消息按需读取处理经过，收起、切换和重开隔离迟到结果", async t => {
  const pending = [];
  const { sessions: s, push } = await setup(t, id => page(id, id === "A" ? [own("completed"), letter(id)] : []), {
    requestActivity(id) {
      assert.equal(id, "request");
      const next = Promise.withResolvers();
      pending.push(next);
      return next.promise;
    },
  });
  await s.select("A");
  const message = () => s.chat.messages.get("own");
  const first = message();
  s.activity.toggle(s.chat.messages.get("letter"));
  s.activity.toggle({ ...first });
  assert.equal(pending.length, 0);
  s.activity.toggle(first);
  assert.equal(pending.length, 1);
  s.activity.toggle(first);
  push({ type: "turn", turn: turn("completed") });
  await flush();
  assert.equal(pending.length, 1);
  pending[0].resolve(report("closed"));
  await flush();
  assert.equal(s.activity.get(message()), undefined);
  s.activity.toggle(message());
  await s.select("B");
  s.activity.toggle(first);
  assert.equal(s.activity.get(first), undefined);
  assert.equal(pending.length, 2);
  await s.select("A");
  assert.equal(pending.length, 3);
  pending[2].resolve(report("partial"));
  pending[1].resolve(report("recording"));
  await flush();
  assert.equal(s.activity.get(message()).value.state, "partial");
  s.activity.refresh(message());
  pending[3].resolve({ ...report("closed"), request_id: "another" });
  await flush();
  assert.equal(s.activity.get(message()).value, undefined);
  assert.equal(message().turn.status, "completed");
});

test("展开后只复核相关事件，合并在途请求，重置和撤权不能恢复旧分支", async t => {
  let visible = true, reads = 0;
  const held = Promise.withResolvers();
  const { sessions: s, push } = await setup(t, id => page(id, [own("completed")]), {
    async contacts() { return { contacts: visible ? [side("A"), side("B")] : [side("B")], profiles: [] }; },
    async requestActivity() { return ++reads === 2 ? held.promise : report("closed"); },
  });
  await s.select("A");
  const item = () => s.chat.messages.get("own");
  s.activity.toggle(item());
  await flush();
  push({ type: "turn", turn: { ...turn("running"), request_id: "other", message_id: "other" } });
  push({ type: "peer_message", message: letter("B") });
  push({ type: "preview", ...side("A"), message_id: "own", text: "片段" });
  await flush();
  assert.equal(reads, 1);
  push({ type: "peer_message", message: letter("A") });
  push({ type: "turn", turn: turn("replied") });
  push({ type: "turn", turn: turn("replied") });
  await flush();
  assert.equal(reads, 2);
  assert.equal(item().turn.status, "replied");
  held.resolve(report("recording"));
  await flush();
  assert.equal(reads, 3);
  assert.equal(s.activity.get(item()).value.state, "closed");
  for (const type of ["session_reset", "reset"]) {
    const before = reads;
    push({ type });
    await flush();
    assert.equal(reads, before + 1);
  }
  visible = false;
  push({ type: "reset" });
  await flush();
  assert.equal(s.chat, null);
  visible = true;
  push({ type: "reset" });
  await flush();
  await s.select("A");
  assert.equal(s.activity.get(item()), undefined);
  assert.equal(reads, 5);
});

test("连接中断清除经过，原游标恢复后重查，旧查询失败不影响新结果与草稿", async t => {
  const late = Promise.withResolvers();
  let reads = 0;
  const { sessions: s, push } = await setup(t, id => page(id, [own("replied")]), {
    async requestActivity() { return ++reads === 2 ? late.promise : report("untracked"); },
  });
  await s.select("A");
  const m = s.chat.messages.get("own");
  s.drafts.set("A", { content: "待发" });
  s.activity.toggle(m);
  await flush();
  assert.equal(s.activity.get(m).value.state, "untracked");
  s.activity.refresh(m);
  push({ type: "disconnected" });
  await flush();
  assert.equal(s.activity.get(m).value, undefined);
  s.connect();
  push({ type: "ready" });
  await flush();
  late.reject(new Error("not_found"));
  await flush();
  assert.equal(reads, 3);
  assert.equal(s.activity.get(m).value.state, "untracked");
  assert.equal(s.drafts.get("A").content, "待发");
  assert.equal(s.error, "");
});

test("窗口关闭后迟到的历史页不能再读取处理经过，其他窗口默认收起", async t => {
  let reads = 0, hold = false;
  const delayed = Promise.withResolvers();
  const open = async () => {
    const { sessions } = await setup(t, id => id === "B" ? page(id, []) :
      hold ? delayed.promise : page(id, [own("replied")]), {
      async requestActivity() { reads++; return report("closed"); },
    });
    await sessions.select("A");
    return sessions;
  };
  const first = await open();
  first.activity.toggle(first.chat.messages.get("own"));
  await flush();
  const other = await open();
  assert.equal(other.activity.get(other.chat.messages.get("own")), undefined);
  await first.select("B");
  hold = true;
  const pending = first.select("A");
  first.dispose();
  delayed.resolve(page("A", [own("replied")]));
  await pending;
  assert.equal(reads, 1);
});

test("同一条消息在两端方向相反，重放不重复，不修改个人最近、预览和回执", async t => {
  const { sessions: s, push } = await setup(t, id => page(id, id === "A" ? [own("running")] : [letter(id)]));
  await s.select("A");
  s.drafts.set("A", { request: "request", content: "草稿" });
  push({ type: "preview", ...side("A"), message_id: "own", text: "片段" });
  for (const id of ["A", "A", "B"]) push({ type: "peer_message", message: { ...letter(id), reply_to: "own" } });
  await flush();
  assert.equal(s.chat.messages.size, 2);
  assert.equal(s.chat.messages.get("letter").peer.direction, "outgoing");
  assert.equal(s.chat.messages.get("own").turn.status, "running");
  assert.equal(s.drafts.get("A").content, "草稿");
  assert.equal(s.chat.previews.get("own"), "片段");
  await s.select("B");
  push({ type: "peer_message", message: letter("A") });
  await flush();
  assert.equal(s.chat.messages.get("letter").peer.direction, "incoming");
  assert.deepEqual([...s.recent.values()].map(m => m.id), ["own"]);
});

test("切回同一联系人时丢弃上次查询与游标，拒绝混入其他会话的页", async t => {
  const pending = Promise.withResolvers();
  const pages = [pending.promise, page("B", []), page("A", [letter("A")], "A-only"), page("A", [letter("B")])];
  const calls = [];
  const { sessions: s } = await setup(t, (id, cursor) => { calls.push([id, cursor]); return pages.shift(); });
  const old = s.select("A");
  await s.select("B");
  await s.select("A");
  pending.resolve(page("A", [own("stored")], "stale"));
  await old;
  assert.deepEqual([...s.chat.messages.keys()], ["letter"]);
  await s.earlier();
  assert.deepEqual(calls, [["A", undefined], ["B", undefined], ["A", undefined], ["A", "A-only"]]);
  assert.equal(s.chat.error, "history_mismatch");
  assert.equal(s.chat.messages.size, 0);
});

test("先到的回执、晚到的历史和补发的旧进度不能把已回复改回运行中", async t => {
  const pending = Promise.withResolvers();
  const { sessions: s, push } = await setup(t, () => pending.promise);
  const opened = s.select("A");
  push({ type: "turn", turn: turn("replied") });
  push({ type: "message", message: own("stored") });
  await flush();
  pending.resolve(page("A", [own("running")]));
  await opened;
  push({ type: "turn", turn: turn("running") });
  push({ type: "preview", ...side("A"), message_id: "own", text: "过期预览" });
  await flush();
  assert.equal(s.chat.messages.get("own").turn.status, "replied");
  assert.equal(s.chat.previews.size, 0);
});

test("在线 reset 不依赖第二个 ready，重读未决请求并合并快照期间到达的同伴消息", async t => {
  const pending = Promise.withResolvers();
  const requests = [];
  let first = true;
  const { sessions: s, push } = await setup(t, () => {
    if (!first) return pending.promise;
    first = false;
    return page("A", [own("running")]);
  }, { async turn(id) { requests.push(id); return turn("replied"); } });
  await s.select("A");
  push({ type: "reset", cursor: "new-epoch" });
  push({ type: "peer_message", message: letter("A"), cursor: "after-reset" });
  await flush();
  pending.resolve(page("A", [own("running")]));
  await flush();
  assert.deepEqual(requests, ["request"]);
  assert.equal(s.chat.messages.get("own").turn.status, "replied");
  assert.equal(s.chat.messages.get("letter").seq, 8);
  assert.equal(s.recent.get("A").id, "own");
});

test("自主发布按实时权限和执行限制提示仅保存，后台代答按请求状态显示", () => {
  const item = { publisher: "agent", can_send: true, execution_blocked: "offline" };
  for (const code of ["offline", "not_receiving", "session_busy", "session_uncertain", "delivery_only"]) {
    assert.match(deliveryHint({ ...item, execution_blocked: code }), /仅保存.*不会执行/);
    assert.match(turnLabel({ ...item, status: "stored_only", notice: code }), /已保存，未执行/);
  }
  for (const patch of [{ can_send: false }, { publisher: undefined }, { execution_blocked: null }]) {
    assert.equal(deliveryHint({ ...item, ...patch }), "");
  }
  assert.match(deliveryHint(item, false), /仅保存/);
  assert.equal(turnLabel(turn("running")), "正在回复…");
  assert.equal(turnLabel(turn("replied")), "");
  assert.match(turnLabel({ ...turn("failed"), error: "offline" }), /离线|未连接/);
});

test("新终态清理预览，切回及重置不重跑，正式主动消息不能代替关联回执", async t => {
  const record = own("running");
  const queries = [];
  const { sessions: s, push } = await setup(t, id => page(id, id === "A" ? [record] : []),
    { async turn(id) { queries.push(id); } });
  const preview = { type: "preview", ...side("A"), message_id: "own", text: "片段" };
  await s.select("A");
  push(preview);
  await flush();
  assert.equal(s.chat.previews.size, 1);
  record.turn = { ...turn("completed"), publisher: "agent", notice: "peer_busy" };
  push({ type: "turn", turn: record.turn });
  push(preview);
  await flush();
  assert.equal(s.chat.previews.size, 0);
  await s.select("B");
  await s.select("A");
  push({ type: "reset" });
  for (const seq of [7, 8, 8]) push({ type: "message", message: { ...side("A"), id: "m" + seq, seq, mine: false } });
  push({ type: "turn", turn: turn("running") });
  await flush();
  const current = () => s.chat.messages.get("own").turn;
  assert.equal(s.chat.messages.size, 3);
  assert.equal(s.recent.get("A").seq, 8);
  assert.deepEqual(queries, []);
  assert.match(turnLabel(current()), /执行已结束.*未确认关联回复.*同伴忙碌/);
  push({ type: "turn", turn: { ...record.turn, status: "replied", reply_id: "m9", notice: null } });
  push({ type: "turn", turn: record.turn });
  await flush();
  assert.equal(current().status, "replied");
  assert.equal(current().reply_id, "m9");
});

test("存储回执可先于推送结束预览，失败与未知仍保留已核实的关联回复", async t => {
  const record = own("running");
  const stored = { ...turn("stored_only"), publisher: "agent", notice: "offline" };
  const { sessions: s, push } = await setup(t, () => page("A", [record]), { async send() { return stored; } });
  await s.select("A");
  s.contacts.get("A").can_send = true;
  s.drafts.set("A", { request: "request", content: "测试" });
  await s.send("A");
  push({ type: "preview", ...side("A"), message_id: "own", text: "过期预览" });
  await flush();
  assert.equal(s.chat.previews.size, 0);
  assert.equal(s.chat.messages.get("own").turn.status, "stored_only");
  assert.equal(s.drafts.size, 0);
  for (const status of ["failed", "unknown"]) {
    const label = turnLabel({ ...stored, status, reply_id: "verified", notice: "delivery_unconfirmed" });
    assert.match(label, status === "failed" ? /执行失败/ : /执行结果待核实/);
    assert.match(label, /已有关联回复.*投递待确认/);
  }
});

test("仅保存重试保留原请求与保存方式，恢复空闲不能改成执行", async t => {
  const calls = [];
  const item = { ...side("A"), can_send: true, publisher: "agent", execution_blocked: "session_busy" };
  const { sessions: s, push } = await setup(t, () => page("A", []), {
    async contacts() { return { contacts: [item], profiles: [] }; },
    async send(...args) { calls.push(args); throw new Error("disconnected"); },
  });
  s.drafts.set("A", { content: "保留原稿" });
  await s.send("A", true);
  push({ type: "contact", contact: { ...item, execution_blocked: null } });
  await flush();
  assert.match(deliveryHint(s.contacts.get("A"), s.drafts.get("A").deliveryOnly), /仅保存/);
  await s.send("A");
  assert.equal(calls[0][3], true);
  assert.deepEqual(calls[1], calls[0]);
  push({ type: "contact", contact: { ...item, can_queue: true } });
  await flush();
  await s.send("A");
  assert.deepEqual(calls[2], calls[0]);
  push({ type: "contact", contact: { ...side("A"), can_send: true } });
  await flush();
  await s.send("A");
  assert.equal(calls.length, 3);
  assert.equal(s.drafts.get("A").error, "delivery_unsupported");
  s.drafts.set("A", { content: "新消息" });
  await s.send("A");
  assert.equal(calls[3].length, 3);
});

test("两种发布方式均可明确仅保存，待机重试复用原号且不准备", async t => {
  for (const publisher of ["host", "agent"]) {
    const calls = [];
    const item = { ...side("A"), publisher, can_send:true, user_delivery_allowed:true,
      connected:false, joined:true, can_wake:true, execution_blocked:null };
    const { sessions: s } = await setup(t, id => page(id, []), {
      async contacts() { return { contacts:[item], profiles:[] }; },
      async send(...args) { calls.push(args); throw Error("timeout"); },
    });
    s.drafts.set("A", { content:"原件" });
    await s.send("A", true);
    const draft = s.drafts.get("A");
    assert.ok(draft.request);
    assert.match(deliveryHint(item, draft.deliveryOnly), /仅保存/);
    await s.send("A");
    assert.deepEqual(calls, Array(2).fill(["A", draft.request, "原件", true]));
  }
});

test("代答成功的附加通知保留正式回复，只有确定投递才显示同伴消息已保存", () => {
  const done = { status:"replied", reply_id:"formal", stored:true };
  for (const [notice, why] of Object.entries({
    peer_execution_denied:/方向.*权限/, peer_turn_limit:/上限|额度/, peer_busy:/忙碌/,
    peer_offline:/离线/, delivery_unconfirmed:/投递.*确认/, peer_incomplete:/未完成/,
  })) {
    for (const publisher of [undefined,"host"]) {
      const text = turnLabel({ ...done, publisher, notice });
      assert.match(text, why, notice);
      assert.doesNotMatch(text, /peer_|发送失败|执行失败|尚未确认关联回复/);
      if (notice === "delivery_unconfirmed") assert.doesNotMatch(text, /已保存|已送达/);
      if (["peer_execution_denied","peer_turn_limit","peer_busy","peer_offline"].includes(notice)) {
        assert.match(text, /已保存.*未触发/);
      }
    }
  }
  assert.equal(turnLabel(done), "");
});

test("方向没有执行权与本次无额度分开说明，未确认的投递不推断已保存", () => {
  const names = new Map([["a", "甲"], ["b", "乙"]]);
  for (const [reason, why] of [["peer_execution_denied", /方向.*权限/], ["peer_turn_limit", /额度|上限/]]) {
    const base = { from:"a", to:"b", action:"send", parent_id:null, relay:"blocked", reason };
    const value = { ...report("closed"), attempts: [
      { ...base, id:"1", delivery:"stored", received:true },
      { ...base, id:"2", delivery:"unconfirmed", received:null },
      { ...base, id:"3", delivery:"rejected", received:null },
    ] };
    const { steps } = activityLabels({ value }, own("completed"), names);
    const label = turnLabel({ status:"completed", publisher:"agent", notice:reason, stored:true });
    for (const text of [steps[0].detail, label]) {
      assert.match(text, /已保存.*未触发/);
      assert.match(text, why);
      assert.doesNotMatch(text, /peer_|发送失败|发送被拒绝/);
    }
    assert.match(steps[0].detail, /应用已收件/);
    assert.match(steps[1].detail, /保存未确认/);
    assert.match(steps[2].detail, /发送被拒绝/);
    assert.doesNotMatch(steps[1].detail + steps[2].detail, /已保存/);
  }
});

test("接力额度用尽仍能保存消息，异常退出的未启动回执不表示还在执行", () => {
  const done = { publisher: "agent", status: "completed", notice: "peer_turn_limit" };
  assert.match(turnLabel(done), /自动接力执行已达上限，仍可保存消息/);
  assert.match(turnLabel({ ...done, status: "stored_only", notice: "not_started" }), /未启动/);
});

test("自主发布的执行中原消息也不显示普通输出片段", async t => {
  const m = own("running");
  m.turn.publisher = "agent";
  const { sessions: s, push } = await setup(t, () => page("A", [m]));
  await s.select("A");
  push({ type: "preview", ...side("A"), message_id: "own", text: "未发布内容" });
  await flush();
  assert.equal(s.chat.previews.size, 0);
  assert.equal(s.chat.messages.size, 1);
  assert.equal(turnLabel(s.chat.messages.get("own").turn), "执行中…");
});

test("执行终态不解除占用，联系人恢复可用后才能从仅保存切回发送", async t => {
  const { sessions: s, push } = await setup(t, id => page(id, [own("running")]));
  await s.select("A");
  const item = { ...side("A"), publisher: "agent", can_send: true, state: "idle" };
  const current = () => s.contacts.get("A");
  push({ type: "contact", contact: { ...item, execution_blocked: "session_busy", can_stop: false } });
  push({ type: "message", message: { ...side("A"), id: "note", seq: 7, mine: false, reply_to: null } });
  push({ type: "peer_message", message: letter("A") });
  push({ type: "turn", turn: { ...turn("completed"), publisher: "agent", reply_id: null } });
  await flush();
  assert.equal(current().can_stop, false);
  assert.match(deliveryHint(current()), /仅保存/);
  push({ type: "contact", contact: { ...item, execution_blocked: null, can_stop: true } });
  await flush();
  assert.equal(current().can_stop, true);
  assert.equal(deliveryHint(current()), "");
  assert.equal(s.chat.messages.get("own").turn.status, "completed");
  assert.equal(s.recent.get("A").id, "note");
  assert.equal(s.chat.messages.size, 3);
});

const available = { ...side("A"), can_send: true, can_queue: true, queue_by_default: true, running_request_id: "active",
  interrupting_for: null, execution_blocked: "session_busy" };

async function waitingRoom(t, sendNow, overrides) {
  const { sessions: s, push } = await setup(t, id => page(id, id === "A" ? [own("queued")] : []), {
    async contacts() { return { contacts: [available, side("B")], profiles: [] }; },
    sendNow, ...overrides,
  });
  await s.select("A");
  return { s, push, message: s.chat.messages.get("own") };
}

test("两种发布方式允许排队时普通提交，原本仅保存的重试不升级", () => {
  const agent = { ...available, publisher: "agent" };
  assert.equal(deliveryHint(available), "");
  assert.equal(deliveryHint(agent), "");
  assert.match(deliveryHint(agent, true), /仅保存/);
  assert.match(deliveryHint({ ...agent, can_queue: undefined }), /仅保存/);
  assert.match(deliveryHint({ publisher: "agent", can_send: true }), /仅保存/);
  assert.match(turnLabel({ ...turn("unknown"), error: "cancelled" }), /取消.*待核实/);
});

test("立即发送固定点击时的两份请求号，连点和受理都不改队列，切换时不串话", async t => {
  const response = Promise.withResolvers();
  const calls = [];
  const { s, message, push } = await waitingRoom(t, (...args) => { calls.push(args); return response.promise; });
  const running = s.interruptTarget(message);
  assert.equal(running, "active");
  const first = s.sendNow(message, running);
  await s.sendNow(message, running);
  await s.select("B");
  await s.sendNow(message, running);
  response.resolve({ requested: true });
  await first;
  await s.select("A");
  const row = s.chat.messages.get("own");
  assert.equal(row.turn.status, "queued");
  assert.equal(s.interruptTarget(row), null);
  push({ type: "contact", contact: { ...available, interrupting_for: "request" } });
  await flush();
  assert.equal(s.interruptTarget(row), null);
  push({ type: "turn", turn: turn("running") });
  push({ type: "contact", contact: { ...available, running_request_id: "request" } });
  push({ type: "turn", turn: { ...turn("unknown"), error: "cancelled" } });
  push({ type: "turn", turn: turn("queued") });
  push({ type: "preview", ...side("A"), message_id: "own", text: "迟到片段" });
  await flush();
  assert.equal(s.chat.messages.get("own").turn.status, "unknown");
  assert.equal(s.chat.previews.size, 0);
  assert.deepEqual(calls, [["request", "active"]]);
});

test("非本人、跨会话、未存储和没有完整排队能力的消息都不能打断", async t => {
  let calls = 0;
  const { s, push, message } = await waitingRoom(t, () => { calls++; });
  for (const diff of [{ can_queue: false }, { can_queue: undefined }, { running_request_id: "" },
    { interrupting_for: "another" }, { interrupting_for: undefined }, { running_request_id: "request" },
    { running_request_id: true }]) {
    push({ type: "contact", contact: { ...available, ...diff } });
    await flush();
    assert.equal(s.interruptTarget(message), null);
    await s.sendNow(message, "active");
  }
  push({ type: "contact", contact: { ...available, running_request_id: "other" } });
  await flush();
  await s.sendNow(message, "active");
  for (const diff of [{ mine: false }, { peer: letter("A").peer }, { turn: turn("running") },
    { turn: { ...turn("queued"), ...side("B") } }, { turn: { ...turn("queued"), stored: false } }]) {
    const invalid = { ...message, ...diff };
    s.chat.messages.set(message.id, invalid);
    assert.equal(s.interruptTarget(invalid), null);
    await s.sendNow(invalid, "other");
  }
  assert.equal(calls, 0);
});

test("拒绝打断后核对联系人和原请求，迟到查询不覆盖更新的事件、不重试", async t => {
  const directory = Promise.withResolvers();
  const checks = [];
  let reads = 0, clicks = 0;
  const { s, push, message } = await waitingRoom(t, async () => {
    clicks++;
    throw Error("request_changed");
  }, {
    async contacts() {
      return ++reads === 1 ? { contacts: [available], profiles: [] } : directory.promise;
    },
    async turn(id) { checks.push(id); return id === "request" ? turn("queued") : { ...turn("unknown"), request_id: id, message_id: "previous" }; },
  });
  const action = s.sendNow(message, "active");
  await flush();
  assert.equal(reads, 2);
  push({ type: "contact", contact: { ...available, running_request_id: "new" } });
  push({ type: "turn", turn: turn("replied") });
  await flush();
  directory.resolve({ contacts: [available], profiles: [] });
  await action;
  assert.equal(s.contacts.get("A").running_request_id, "new");
  assert.equal(s.chat.messages.get("own").turn.status, "replied");
  assert.ok(checks.includes("request"));
  assert.equal(clicks, 1);
});

test("预览只跟随正在执行的原消息，旧排队回执不撤销进度，待送达时不恢复预览", async t => {
  const { s, push } = await waitingRoom(t, async () => {});
  const preview = { type: "preview", ...side("A"), message_id: "own", text: "片段" };
  push(preview);
  await flush();
  assert.equal(s.chat.previews.size, 0);
  push({ type: "turn", turn: turn("running") });
  push(preview);
  push({ type: "turn", turn: turn("queued") });
  await flush();
  assert.equal(s.chat.previews.get("own"), "片段");
  push({ type: "turn", turn: turn("reply_pending") });
  push(preview);
  await flush();
  assert.equal(s.chat.previews.size, 0);
});

test("过时打断保留明确反馈，之后的管理失败不被旧错误覆盖", async t => {
  const { s, message } = await waitingRoom(t, async () => { throw Error("request_changed"); }, {
    async star() { throw Error("forbidden"); },
    async turn() { return turn("replied"); },
  });
  await s.sendNow(message, "active");
  assert.equal(s.interrupts.get("A")?.error, "request_changed");
  await s.manage("star", available);
  assert.equal(s.error, "forbidden");
  assert.equal(s.interrupts.has("A"), false);
});

test("断线时保留未核实提示，恢复后用实际优先项或终态消除", async t => {
  const { s, message, push } = await waitingRoom(t, async () => { throw Error("disconnected"); }, {
    async turn() { throw Error("disconnected"); },
  });
  await s.sendNow(message, "active");
  push({ type: "contact", contact: available });
  push({ type: "turn", turn: turn("queued") });
  await flush();
  assert.equal(s.interrupts.get("A")?.error, "interrupt_unconfirmed");
  push({ type: "contact", contact: { ...available, interrupting_for: "request" } });
  await flush();
  assert.equal(s.interrupts.has("A"), false);
  push({ type: "contact", contact: available });
  await flush();
  await s.sendNow(s.chat.messages.get("own"), "active");
  assert.equal(s.interrupts.get("A")?.error, "interrupt_unconfirmed");
  push({ type: "turn", turn: turn("running") });
  await flush();
  assert.equal(s.interrupts.has("A"), false);
});

test("优先项被其他入口取消或重置时已终止，原执行仍占用也不锁住下一项", async t => {
  for (const reset of [false, true]) {
    const late = Promise.withResolvers();
    const calls = [];
    const b = own("queued");
    const c = { ...own("queued"), id: "next", seq: 7,
      turn: { ...turn("queued"), message_id: "next", request_id: "second" } };
    const { sessions: s, push } = await setup(t, () => page("A", [b, c]), {
      async contacts() { return { contacts: [available], profiles: [] }; },
      async sendNow(request, running) {
        calls.push([request, running]);
        return request === "request" ? late.promise : { requested: true };
      },
      async turn(id) { return id === "request" ? b.turn : c.turn; },
    });
    await s.select("A");
    const first = s.sendNow(s.chat.messages.get("own"), "active");
    b.turn = { ...turn("failed"), error: "cancelled" };
    if (reset) push({ type: "reset" });
    else {
      push({ type: "contact", contact: { ...available, interrupting_for: "request" } });
      push({ type: "turn", turn: b.turn });
      push({ type: "contact", contact: available });
    }
    await flush();
    const next = s.chat.messages.get("next");
    assert.equal(s.interruptTarget(next), "active");
    await s.sendNow(next, "active");
    late.resolve({ requested: true });
    await first;
    assert.equal(s.interrupts.get("A")?.request, "second");
    assert.equal(s.interruptTarget(next), null);
    assert.deepEqual(calls, [["request", "active"], ["second", "active"]]);
  }
});
