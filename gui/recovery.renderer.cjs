const assert = require("node:assert/strict");
const { once } = require("node:events");
const exercise = require("./window-fixture.cjs");

const a = { contact_id: "ca", conversation_id: "va", session_id: "a", name: "编排", joined: true, can_send: true };
const b = { contact_id: "cb", conversation_id: "vb", session_id: "b", name: "审查" };
const original = "  原文\n第二行  ";
const intent = { queue: true, wake: true, delivery_only: false, read_workspace: false };
function entry(id, status = "unconfirmed", retry = "send", stored = false) {
  return { turn: { ...a, request_id: id, message_id: "m-" + id, seq: stored ? 1 : null,
    stored, status, reply_id: null }, intent, retry, blocked: null };
}
const root = { run_id:"root", session_id:"a", status:"unknown", released_at:null };
const peer = { run_id:"peer", session_id:"b", status:"unknown", released_at:"2026-12-18" };
const pending = entry("lost");
const answer = entry("answer", "reply_pending", "reply", true);
const missingIntent = { ...entry("old"), retry: null, blocked: "intent_unavailable", intent: null };
const waiting = { ...entry("saved"), retry: null, blocked: "publisher_changed" };
const only = entry("only");
only.intent = { ...intent, wake:false };
only.storage_only = true;
Object.assign(only.turn, { publisher:"agent", notice:null });
const noted = entry("noted");
Object.assign(noted.turn, { publisher:"agent", notice:"delivery_unconfirmed" });
let late, wrong = false, lost = true, draft, heldCheck, previousRun;
const recoveries = [];
const settings = { title:"校对", auto_start:false, join_communication:true };
exercise(async op => {
  switch (op.action) {
    case "recent": return { conversations: [] };
    case "contacts": return { contacts:[a,b], profiles:[] };
    case "history": return op.target.contact_id === "ca" ?
      { ...a, messages:[{...a, id:"m-answer", mine:true, seq:1, turn:answer.turn, content:"先前问题", created_at:"2026-12-18"}] } :
      { ...b, messages:[] };
    case "session_settings": return { ...(op.session_id==="a"?a:b), settings, can_edit:true };
    case "inspect":
      if (previousRun) {
        const hold = previousRun;
        previousRun = null;
        hold.seen.resolve();
        return hold.promise;
      }
      return { last_run: op.session_id==="a"?root:peer, recovery_enabled:true };
    case "send":
      draft = { ...entry(op.request_id), intent: { ...intent, wake:false } };
      return draft.turn;
    case "request_activity": return { request_id:"answer", state:"partial", root_run:root, attempts:[
      { id:"one", parent_id:null, action:"send", delivery:"stored", received:true, from:"a", to:"b", relay:"scheduled", run:peer },
    ] };
    case "pending_requests":
      if (op.session_id === "b") return {requests:[], next_cursor:null};
      if (late) return late.promise;
      if (op.cursor) {
        assert.equal(op.cursor,"a-page2");
        return { requests:[missingIntent, waiting, only, noted], next_cursor:null };
      }
      return { requests:[pending,answer], next_cursor:"a-page2" };
    case "recover_request": {
      recoveries.push(op);
      if (draft && op.request_id === draft.turn.request_id) {
        if (heldCheck) { heldCheck.seen.resolve(); return heldCheck.promise; }
        return draft;
      }
      if (wrong) return { ...pending, turn: { ...pending.turn, ...b } };
      if (op.operation === "check") return [pending,answer,missingIntent,waiting,only,noted].find(r => op.request_id === r.turn.request_id);
      if (op.operation === "reply") {
        if (lost) { lost=false; throw Error("disconnected"); }
        return entry("answer","replied",null,true);
      }
      if (op.content !== original) throw Error("id_conflict");
      return { ...entry("lost","failed",null,true), turn: { ...entry("lost","failed",null,true).turn, error:"not_started" } };
    }
    default: throw Error("forbidden");
  }
}, async ({ click, until, read, calls, win, emit }) => {
  const body = () => read(() => document.querySelector("#recovery-dialog").innerText);
  const see = text => until(t => document.querySelector("#recovery-dialog").innerText.includes(t) &&
    !document.querySelector("#recovery-refresh").disabled, text);
  const open = async id => {
    await until(() => document.querySelector("#connection").dataset.state === "online");
    await click("#contacts");
    await click('[data-id="' + id + '"] .open');
    await click("#session-details");
    assert.ok(await read(() => !!document.querySelector("#detail-recovery")), "详情缺少待核实请求入口");
    await click("#detail-recovery");
  };
  const select = id => read(id => {
    const node = document.querySelector("#recovery-list");
    node.value = id;
    node.dispatchEvent(new Event("change"));
  }, id);
  const disabled = id => read(id => {
    const node = document.querySelector("#recovery-" + id);
    return !node.offsetWidth || node.disabled;
  }, id);
  const type = text => read(text => {
    const node = document.querySelector("#recovery-content");
    node.value = text;
    node.dispatchEvent(new Event("input"));
  }, text);
  const check = async id => {
    await select(id);
    await click("#recovery-check");
    await until(() => !document.querySelector("#recovery-refresh").disabled);
  };
  const writes = () => recoveries.filter(r => r.operation !== "check");
  await open("ca");
  await see("lost");
  assert.equal(recoveries.length, 0);
  assert.ok(await disabled("review"));
  assert.ok(await read(() => !("confirmStopped" in window.hubdek)));
  for (const word of ["占用待核实","root","不自动复制","专用目录","未确认"]) assert.ok((await body()).includes(word),word);
  await check("lost");
  await see("允许按需准备");
  assert.ok(await disabled("review"), "没有原文不允许重交");
  await type("不一致");
  await click("#recovery-review");
  assert.equal(writes().length,0);
  await click("#recovery-cancel");
  assert.equal(writes().length,0);
  await click("#recovery-review");
  await click("#recovery-confirm");
  await see("原文不一致");
  assert.ok(await disabled("confirm"));
  await check("lost");
  await type(original);
  await click("#recovery-review");
  await click("#recovery-confirm");
  await see("未启动");
  assert.ok(await disabled("review"));
  assert.deepEqual(writes().at(-1), {action:"recover_request",session_id:"a",request_id:"lost",operation:"send",content:original});
  await click("#recovery-more");
  await until(() => !!document.querySelector('#recovery-list [value="old"]'));
  await check("old");
  await see("无法核实原发送意图");
  assert.ok(await disabled("review"));
  await check("saved");
  await see("发布方式已变化");
  assert.ok(await disabled("review"));
  const run = previousRun = { ...Promise.withResolvers(), seen: Promise.withResolvers() };
  await check("saved");
  await run.seen.promise;
  await check("old");
  await read(() => window.hubdek.contacts());
  run.resolve({ last_run: { ...root, run_id: "stale-run", released_at: "2026-12-18" } });
  await read(() => window.hubdek.contacts());
  assert.doesNotMatch(await body(), /stale-run/, "较早的执行查询不得覆盖当前请求核对后的占用");
  await check("only");
  await type(original);
  await click("#recovery-review");
  assert.match(await read(() => document.querySelector("#recovery-status").textContent), /仅保存.*不执行/);
  await click("#recovery-cancel");
  await check("noted");
  await type(original);
  await click("#recovery-review");
  const intentText = await read(() => document.querySelector("#recovery-status").textContent);
  assert.match(intentText, /允许按需准备/);
  assert.doesNotMatch(intentText, /仅保存/);
  await click("#recovery-cancel");
  const denied = await read(async () => {
    const rejected = [];
    for (const [op, content] of [["check","额外正文"],["reply","替换代答"],["send",null],["confirm_stopped",null]]) {
      try { await window.hubdek.recoverRequest("a","answer",op,content); }
      catch (error) { rejected.push(error.message); }
    }
    return rejected;
  });
  assert.deepEqual(denied, Array(4).fill("invalid_request"));
  wrong = true;
  await check("answer");
  await see("不一致");
  assert.ok(await disabled("review"));
  wrong = false;
  await check("answer");
  assert.ok(await disabled("content"));
  await click("#recovery-review");
  await see("不重跑");
  await click("#recovery-confirm");
  await see("结果待核实");
  assert.ok(await disabled("review"));
  assert.equal(writes().length,3);
  await check("answer");
  await click("#recovery-review");
  await click("#recovery-confirm");
  await see("已回复");
  assert.deepEqual(writes().slice(-2),Array(2).fill({action:"recover_request",session_id:"a",request_id:"answer",operation:"reply"}));
  await click("#recovery-close");
  await click("#detail-close");
  await click(".activity-toggle");
  await until(() => document.querySelector(".activity").innerText.includes("占用已解除"));
  const record = await read(() => document.querySelector(".activity").innerText);
  assert.match(record,/占用待核实/);
  assert.match(record,/结果待核实.*占用已解除/);
  assert.match(record,/不完整/);
  await click("#back");
  late = Promise.withResolvers();
  await open("ca");
  await click("#recovery-close");
  await click("#detail-close");
  await click("#back");
  await open("cb");
  await see("占用已解除");
  // 同一会话的状态刷新可以更新执行占用，不能把空列表变成要求用户重新核对的提示。
  peer.run_id = "peer-after-refresh";
  emit({type:"contact",contact:{...b,joined:true}});
  await see("peer-after-refresh");
  assert.match(await body(), /暂无待核实请求/);
  assert.ok(await disabled("review"));
  late.resolve({requests:[pending],next_cursor:"a-page2"});
  late = null;
  await read(() => window.hubdek.contacts());
  assert.doesNotMatch(await body(),/lost|answer|root/);
  assert.ok((await body()).includes("占用已解除"));
  const reloaded = once(win.webContents,"did-finish-load");
  win.webContents.reload();
  await reloaded;
  await open("ca");
  await see("lost");
  await check("lost");
  await type(original);
  await click("#recovery-review");
  emit({ type:"contact", contact:{ ...a, blocked:"forbidden", can_send:false } });
  await until(() => !document.querySelector("#recovery-confirm").offsetWidth || document.querySelector("#recovery-confirm").disabled);
  assert.equal(writes().length,4);
  assert.deepEqual(calls.filter(c => !["contacts","history","recent","session_settings","inspect","turn",
    "pending_requests","recover_request","request_activity"].includes(c.action)),[]);
  await click("#recovery-close");
  await click("#detail-close");
  emit({ type:"contact", contact:a });
  await until(() => !document.querySelector("#draft").disabled);
  await read(text => {
    const input = document.querySelector("#draft");
    input.value = text;
    input.dispatchEvent(new Event("input"));
    input.focus();
  }, original);
  const enter = () => {
    for (const type of ["keyDown","keyUp"]) win.webContents.sendInputEvent({type,keyCode:"Return"});
  };
  enter();
  await until(() => document.querySelector("#send-label").textContent.includes("核对"));
  enter();
  await see("已核对");
  assert.equal(await read(() => document.querySelector("#recovery-content").value), original);
  assert.deepEqual(recoveries.at(-1), { action:"recover_request", session_id:"a", request_id:draft.turn.request_id, operation:"check" });
  heldCheck = { ...Promise.withResolvers(), seen:Promise.withResolvers() };
  await click("#recovery-check");
  await heldCheck.seen.promise;
  emit({ type:"turn", turn: { ...draft.turn, status:"stored_only", publisher:"agent", stored:true, seq:11 } });
  await until(() => !document.querySelector("#draft").value);
  heldCheck.resolve(draft);
  await see("未执行");
  assert.ok(await disabled("review"));
  assert.equal(writes().length,4);
  assert.equal(calls.filter(c => c.action === "send").length, 1);
  console.log("输入框原稿再次回车只核对，已保存结果优先于迟到的核对回执，未重复发送。");
  console.log("无正式消息定位、分页、原文原号、重交确认与取消、回执丢失、代答不附正文、意图缺失、撤权、重开、切换和占用独立通过。");
});
