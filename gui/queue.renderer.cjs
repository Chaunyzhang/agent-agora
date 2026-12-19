// 隔离的 Electron 回归。这里只回放产品协议，所有操作均从窗口控件发起。
const { app } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const home = mkdtempSync(join(tmpdir(), "hubdek-queue-"));
process.env.HUBDEK_HOME = home;
app.setPath("userData", home);
app.setPath("sessionData", home);
app.once("quit", () => rmSync(home, { recursive: true, force: true }));

const side = { contact_id: "contact", conversation_id: "conversation" };
const contact = { ...side, name: "翻译", session_id: "session", joined: true, connected: true,
  can_send: true, can_queue: true, queue_by_default: true, running_request_id: "first", interrupting_for: null, execution_blocked: "session_busy" };
const messages = ["first", "earlier", "next", "last"].map((request_id, seq) => ({
  ...side, seq, id: "m" + seq, content: request_id, mine: true, created_at: new Date().toISOString(),
  turn: { ...side, request_id, message_id: "m" + seq, stored: true, status: seq ? "queued" : "running" },
}));

const writes = [];
const queries = [];
const peer = { contact_id: "second", conversation_id: "other", session_id: "private-peer", name: "校对" };
const run = { session_id: contact.session_id, status: "completed" };
const send = { id: "a", parent_id: null, from: run.session_id, to: peer.session_id, action: "send",
  delivery: "stored", message_id: "one", received: true, relay: "scheduled", run: { ...run, session_id: peer.session_id } };
const trace = { request_id: "next", state: "partial", root_run: run, attempts: [
  send,
  { ...send, id: "b", received: null, relay: "duplicate", run: null },
  { ...send, id: "c", parent_id: "a", action: "reply", from: peer.session_id, to: run.session_id, message_id: "return",
    reply_to: "one", run: { ...run, status: "unknown", error_code: "timeout", released_at: "later" } },
  { ...send, id: "d", parent_id: "c", to: "private-owner", message_id: "direct", received: null, relay: "not_requested", run: null },
  { ...send, id: "e", delivery: "rejected", message_id: null, received: null, relay: "blocked", reason: "peer_busy", run: null },
] };
let stream;
const emit = event => stream.write(JSON.stringify(event) + "\n");
const server = createServer(async (req, res) => {
  res.setHeader("hubdek-revision", new URL(req.url,"http://localhost").searchParams.get("revision"));
  if (req.method === "GET" && req.url.startsWith("/events?view=session&revision=")) {
    stream = res;
    emit({ type: "reset", cursor: "window.0" });
    emit({ type: "ready", cursor: "window.0" });
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const op = JSON.parse(body);
  const reply = data => res.end(JSON.stringify(data));
  switch (op.action) {
    case "contacts": return reply({ contacts: [contact, peer], profiles: [] });
    case "request_activity":
      queries.push(op);
      return reply(trace);
    case "recent": return reply({ conversations: [{ ...side, last: messages.at(-1) }] });
    case "history": return reply({ ...side, messages });
    case "turn": return reply(messages.find(m => m.turn.request_id === op.request_id).turn);
    default:
      writes.push(op);
      res.writeHead(400);
      reply({ error: op.action === "send_now" ? "request_changed" : "forbidden" });
  }
});

async function check() {
  server.listen(join(home, "product.sock"));
  await once(server, "listening");
  const opened = once(app, "browser-window-created");
  await import("./main.js");
  const [, win] = await opened;
  const view = win.webContents;
  const read = (fn, ...args) => view.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
  if (!view.getURL() || view.isLoadingMainFrame()) await once(view, "did-finish-load");
  async function until(fn, ...args) {
    const deadline = Date.now() + 5000;
    while (!await read(fn, ...args)) {
      if (Date.now() > deadline) assert.fail(String(fn));
      await delay(20);
    }
  }

  await until(() => !!document.querySelector(".conversation"));
  await read(() => document.querySelector(".conversation").click());
  const preview = text => emit({ ...side, type: "preview", mode: "replace", message_id: "m0", text });
  // 第一次按住时预览由一行增至四行，移出放弃。再从四行继续增长，原地释放。
  preview("甲");
  await until(() => document.querySelector(".progress div")?.textContent === "甲" && !!document.querySelector(".send-now"));
  const press = async () => {
    const point = await read(() => {
      const r = document.querySelector('[data-id="m2"] .send-now').getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    const mouse = (type, at = point) => view.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
    mouse("mouseMove");
    mouse("mouseDown");
    await until(() => !!document.querySelector('[data-id="m2"] .send-now:active'));
    return { mouse, point };
  };
  const grow = async ({ point }, text) => {
    preview(text);
    await until(value => document.querySelector(".progress div")?.textContent === value, text);
    assert.equal(writes.length, 0);
    assert.ok(await read(({ x, y }) => document.elementFromPoint(x, y)?.matches('[data-id="m2"] .send-now'), point));
  };
  const leave = await press();
  const initial = await read(() => document.querySelector(".progress").offsetHeight);
  await grow(leave, "甲\n乙\n丙\n丁");
  leave.mouse("mouseMove", { x: 100, y: 100 });
  leave.mouse("mouseUp", { x: 100, y: 100 });
  await until(() => !document.querySelector(".send-now:active"));
  assert.ok(await read(() => document.querySelector(".progress").offsetHeight) > initial);
  const release = await press();
  await grow(release, "甲\n乙\n丙\n丁\n戊\n己\n庚");
  release.mouse("mouseUp");
  await until(() => document.querySelector("#notice:not([hidden])")?.textContent.includes("已变化"));
  assert.deepEqual(writes, [{ action: "send_now", request_id: "next", interrupt_request_id: "first" }]);
  await read(() => {
    document.querySelector("#contacts").click();
    document.querySelector(".person .star").click();
    document.querySelector("#messages").click();
  });
  await until(() => document.querySelector("#notice:not([hidden])")?.textContent.includes("没有操作权限"));
  assert.equal(writes.length, 2);
  assert.equal(writes[1].action, "star");
  console.log("预览连续从一行增至四行和七行，移出放弃，原地松开只提交一次，后续管理失败正常提示。");

  // 同一请求有两个正式回复和一条独立收到的消息。同一正式消息的多次尝试也须分别展示。
  const done = { ...messages[2].turn, status: "replied", reply_id: "reply1", notice: "peer_execution_denied" };
  emit({ type: "turn", turn: done });
  for (const [n, id] of ["direct", "reply1", "reply2", "reply2"].entries()) {
    emit({ type: "message", message: { ...side, id, mine: false, content: id, created_at: messages[0].created_at,
      seq: 5 + Math.min(n, 2), reply_to: n ? "m2" : null } });
  }
  await until(() => document.querySelectorAll('#history article[data-reply-to="m2"]').length === 2);
  assert.match(await read(() => document.querySelector('[data-id="m2"] time').innerText), /已保存.*未触发.*权限/);
  for (const id of ["reply1","reply2","direct"]) {
    assert.ok(await read(key => document.querySelector('[data-id="' + key + '"]').innerText.includes(key), id));
  }
  console.log("代答成功时通知附在原消息，两条正式回复与独立消息正文保留。");
  assert.equal(await read(() => document.querySelectorAll(".activity-toggle[aria-expanded=false]").length), 4);
  assert.deepEqual(queries, []);
  const toggle = () => document.querySelector('[data-id="m2"] .activity-toggle').click();
  await read(toggle);
  await until(() => document.querySelectorAll(".activity li").length === 5);
  const text = await read(() => document.querySelector(".activity").innerText);
  assert.doesNotMatch(text, /private-|session|peer_busy|timeout/);
  for (const part of ["记录不完整", "翻译", "校对", "应用已收件", "重复", "第 1 步", "待核实", "超时",
    "第 3 步", "我", "独立消息", "拒绝", "忙碌"]) assert.ok(text.includes(part), part);
  assert.deepEqual(queries, [{ action: "request_activity", request_id: "next", view: "session" }]);
  trace.state = "untracked";
  trace.attempts = [];
  trace.root_run = null;
  await read(() => document.querySelector(".activity-refresh").click());
  await until(() => document.querySelector(".activity")?.textContent.includes("没有可核验"));
  assert.equal(await read(() => document.querySelectorAll(".activity li").length), 0);
  await read(toggle);
  assert.equal(await read(() => document.querySelectorAll(".activity").length), 0);
  assert.equal(queries.length, 2);
  assert.equal(writes.length, 2);
  console.log("原消息按需只读，重复尝试、独立消息、多个回复和手动刷新通过。");

  // 靠近底部展开时，新收到的长回复不能把正在阅读的原消息和步骤推到屏幕外。
  const last = { ...messages[0], seq: 8, id: "current", turn: { ...messages[0].turn,
    message_id: "current", request_id: "current-request" } };
  Object.assign(trace, { request_id: last.turn.request_id, state: "recording", root_run: run, attempts: [send] });
  emit({ type: "message", message: last });
  await until(() => !!document.querySelector('[data-id="current"] .activity-toggle'));
  await read(() => {
    const toggle = document.querySelector('[data-id="current"] .activity-toggle');
    toggle.scrollIntoView({ block: "end" });
    toggle.click();
  });
  await until(() => !!document.querySelector(".activity li"));
  const inView = () => {
    const bounds = document.querySelector("#history").getBoundingClientRect();
    const box = document.querySelector('[data-id="current"]').getBoundingClientRect();
    return box.top >= bounds.top && box.bottom <= bounds.bottom;
  };
  assert.ok(await read(inView));
  trace.state = "closed";
  emit({ type: "message", message: { ...side, seq: 9, id: "long", content: "回复\n".repeat(30),
    mine: false, reply_to: last.id, created_at: last.created_at } });
  await until(() => document.querySelector(".activity")?.textContent.includes("记录已收尾"));
  assert.ok(await read(inView));
  assert.equal(writes.length, 2);
  console.log("底部展开、长回复抵达和最新记录更新后仍可阅读原消息与经过。");

  trace.attempts = ["peer_execution_denied", "peer_turn_limit"].map((reason, i) => ({
    ...send, id:"blocked" + i, message_id:"saved" + i, relay:"blocked", reason, run:null,
  }));
  emit({ type:"turn", turn:{ ...last.turn, status:"completed", publisher:"agent", notice:"peer_execution_denied" } });
  await until(() => document.querySelectorAll(".activity li").length === 2);
  const [stamp, denied, exhausted] = await read(() => [
    document.querySelector('[data-id="current"] time').textContent,
    ...Array.from(document.querySelectorAll(".activity li"), li => li.innerText),
  ]);
  for (const text of [stamp, denied, exhausted]) {
    assert.match(text, /已保存.*未触发/);
    assert.doesNotMatch(text, /peer_|发送失败|被拒绝/);
  }
  assert.match(denied, /方向.*权限/);
  assert.match(exhausted, /额度.*上限/);
  assert.equal(writes.length, 2);
  console.log("原消息回执与处理经过分清同伴消息已保存、方向未获执行权和额度用完，未补发。");
}

check().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  server.close();
  server.closeAllConnections();
  app.exit(process.exitCode ?? 0);
});
