// Electron 窗口回归。只监听本次临时目录中的产品端点。
const { app } = require("electron");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");

const assert = require("node:assert/strict");
const home = mkdtempSync(join(tmpdir(), "hd-cmd-"));
process.env.HUBDEK_HOME = home;
app.setPath("userData",home);
app.setPath("sessionData",home);
app.once("quit", () => rmSync(home, {recursive:true,force:true}));

const a = { contact_id: "one", conversation_id: "chat-a", session_id: "A", name: "校对",
  can_send:true, can_queue:true, queue_by_default:true, running_request_id:"work", interrupting_for:null,
  joined:true, connected:true, receiving:true };
const b = { ...a, contact_id:"two", conversation_id:"chat-b", session_id:"B", name:"设计",
  can_queue:false, can_send:false, can_wake:false, blocked:"forbidden", connected:false, receiving:false, running_request_id:null };
const messages = ["running","queued"].map((status,i) => ({
  ...a, seq:i+1, id:"m"+i, mine:true, content:"原消息"+i, created_at:new Date().toISOString(),
  turn:{...a, message_id:"m"+i, request_id:i ? "wait":"work", status, stored:true},
}));
const writes = [];
const actions = [{name:"model",values:["small","large"],current:"small"},{name:"compact"},{name:"other"}];
let stream, allowed=true, hold, compactResult, missingControlGrant=false, loseReply=false;
let denied;
const emit = frame => stream.write(JSON.stringify(frame)+"\n");
const server = createServer(async (req,res) => {
  res.setHeader("hubdek-revision", new URL(req.url,"http://localhost").searchParams.get("revision"));
  if (req.method === "GET") {
    stream = res;
    for (const type of ["reset","ready"]) emit({type,cursor:"events.0"});
    return;
  }
  let raw="";
  for await (const part of req) raw+=part;
  const op=JSON.parse(raw);
  const ok = value => res.end(JSON.stringify(value));
  switch (op.action) {
    case "recent": return ok({conversations:[a,b].map(c=>({...c,last:{...c,content:"原消息",seq:1}}))});
    case "contacts": return ok({contacts:[a,b],profiles:[]});
    case "history": return ok(op.target.contact_id==="one" ? {...a,messages} : {...b,messages:[]});
    case "turn": return ok(messages.find(m=>m.turn.request_id===op.request_id).turn);
    case "inspect":
      if (missingControlGrant) return ok({ control_enabled:true, actions });
      return ok({control_enabled:true,can_control:allowed,control_blocked:allowed?null:"session_busy",actions});
  }
  writes.push(op);
  if (op.action==="cancel") {
    if (op.request_id==="wait") Object.assign(messages[1].turn,{status:"failed",error:"cancelled"});
    return ok({requested:true});
  }
  if (op.action==="control") {
    if (denied) return res.writeHead(403).end(JSON.stringify({ error:denied }));
    if (op.control==="model") actions[0].current=op.value;
    if (loseReply) { loseReply=false; return res.destroy(); }
    if (hold) return ok(await hold.promise);
    if (compactResult) return ok({ session_id:"A", type:"finished", ...compactResult });
    if (op.control==="compact") return res.writeHead(403).end('{"error":"forbidden"}');
    return ok({status:"completed",session_id:"A"});
  }
  res.writeHead(400).end('{"error":"disconnected"}');
});
async function test() {
  server.listen(join(home,"product.sock"));
  await once(server,"listening");
  const opened=once(app,"browser-window-created");
  await import("./main.js");
  const [,win]=await opened;
  const view=win.webContents;
  const read = fn => view.executeJavaScript("(" + fn.toString() + ")()");
  if (!view.getURL() || view.isLoadingMainFrame()) await once(view,"did-finish-load");
  const click = selector => view.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node?.offsetWidth || node.disabled) throw Error("控件不可用 " + ${JSON.stringify(selector)});
    node.click();
  })()`);
  async function until(fn) {
    for (let i=0; i<220; i++) { if (await read(fn)) return; await delay(25); }
    assert.fail(String(fn));
  }
  await until(()=>!!document.querySelector(".conversation"));
  await click('.conversation[data-id="one"]');
  await until(()=>!!document.querySelector(".send-now"));
  assert.equal(await read(()=>document.querySelectorAll(".cancel-turn").length),2);
  assert.match(await read(()=>document.querySelector('[data-id="m1"] .cancel-turn').textContent),/取消排队/);
  await click('[data-id="m1"] .cancel-turn');
  await until(()=>document.querySelector('[data-id="m1"] time').textContent.includes("已取消"));
  assert.ok(!await read(()=>document.querySelector(".send-now")));
  await click('[data-id="m0"] .cancel-turn');
  await until(()=>document.querySelector('[data-id="m0"] time').textContent.includes("已受理"));
  assert.doesNotMatch(await read(()=>document.querySelector('[data-id="m0"] time').textContent),/已停止|已取消/);
  assert.deepEqual(writes,["wait","work"].map(request_id=>({action:"cancel",request_id})));
  Object.assign(messages[0].turn,{status:"unknown",error:"cancelled"});
  emit({ type:"turn",turn:messages[0].turn });
  await until(()=>!document.querySelector(".cancel-turn"));
  await click("#session-controls");
  await until(()=>document.querySelector("#control-model")?.value==="small");
  assert.equal(await read(()=>document.querySelector("#control-model").options.length),2);
  await read(()=>{const s=document.querySelector("#control-model");s.value="large";s.dispatchEvent(new Event("change"));});
  await click("#control-apply");
  await until(()=>document.querySelector("#control-result").textContent.includes("完成")&&
    document.querySelector("#control-model").value==="large"&&!document.querySelector("#control-compact").disabled);
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("权限"));
  assert.deepEqual(writes[2],{action:"control",session_id:"A",request_id:writes[2].request_id,control:"model",value:"large"});
  assert.deepEqual(writes[3],{action:"control",session_id:"A",request_id:writes[3].request_id,control:"compact"});
  assert.ok(writes[2].request_id && writes[3].request_id && writes[2].request_id!==writes[3].request_id);
  compactResult={status:"failed",code:"unsupported"};
  await until(()=>!document.querySelector("#control-compact").disabled);
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("不支持")&&!document.querySelector("#control-compact").disabled);
  compactResult={status:"completed"};
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("完成")&&!document.querySelector("#control-compact").disabled);
  assert.ok(writes.slice(4).every(w=>w.control==="compact"&&!("value" in w)));
  assert.notEqual(writes[3].request_id, writes[4].request_id, "首次明确拒绝后新操作分配新编号");
  missingControlGrant=true;
  await click("#control-refresh");
  await until(()=>document.querySelector("#control-status").textContent.includes("未开放"));
  assert.ok(await read(()=>document.querySelector("#control-compact").disabled&&document.querySelector("#control-model").disabled));
  missingControlGrant=false;
  await click("#control-refresh");
  await until(()=>!document.querySelector("#control-compact").disabled);
  hold=Promise.withResolvers();
  await click("#control-compact");
  await click("#control-close");
  await click('.conversation[data-id="two"]');
  allowed=false;
  await click("#session-controls");
  await until(()=>document.querySelector("#control-status").textContent.includes("忙碌"));
  hold.resolve({session_id:"A",status:"completed"});
  await delay(80);
  assert.ok(await read(()=>document.querySelector("#control-compact").disabled&&!document.querySelector("#control-result").textContent));
  await click("#control-close");
  assert.ok(await read(()=>document.querySelector("#draft").disabled));
  await read(()=>document.querySelector("#composer").requestSubmit());
  assert.equal(writes.length,7);
  Object.assign(b,{can_send:true,can_wake:true,blocked:null,execution_blocked:null,state:"offline",preparing:false});
  emit({type:"contact",contact:b});
  await until(()=>!document.querySelector("#draft").disabled);
  await read(()=>{const d=document.querySelector("#draft");d.value="待机直发";d.dispatchEvent(new Event("input"));d.focus();});
  for(const type of ["keyDown","keyUp"]) view.sendInputEvent({ type, keyCode:"Return" });
  await until(()=>document.querySelector("#send-status").textContent.includes("重连"));
  assert.deepEqual(writes[7],{action:"send",target:{contact_id:"two"},request_id:writes[7].request_id,content:"待机直发"});
  assert.equal(await read(()=>!!document.querySelector("#wake-send")),false);
  Object.assign(b,{publisher:"agent",can_send:true,can_wake:false,execution_blocked:"session_busy"});
  emit({type:"contact",contact:b});
  await read(()=>{const d=document.querySelector("#draft");d.value="只保存";d.dispatchEvent(new Event("input"));});
  await until(()=>document.querySelector("#send-label").textContent==="仅保存");
  await click("#composer button[type=submit]");
  await until(()=>!document.querySelector("#composer button[type=submit]").disabled &&
    document.querySelector("#send-status").textContent.includes("重连"));
  assert.deepEqual(writes[8],{action:"send",target:{contact_id:"two"},request_id:writes[8].request_id,content:"只保存",delivery_only:true});
  assert.equal(writes.length,9);
  console.log("取消排队、停止受理与未知、模型切换、压缩拒绝与失败和成功、缺少控制授权时禁用操作、迟到回执、待机回车与仅保存约束通过。");

  allowed=true;
  const open = async () => {
    await click("#session-controls");
    await until(()=>!document.querySelector("#control-compact").hidden);
  };
  const back = async () => {
    await click("#control-close");
    await click('.conversation[data-id="two"]');
    await click('.conversation[data-id="one"]');
    await open();
  };
  await click('.conversation[data-id="one"]');
  await open();
  hold=Promise.withResolvers();
  await click("#control-compact");
  await back();
  assert.ok(await read(()=>document.querySelector("#control-compact").disabled&&document.querySelector("#control-model").disabled),
    "原会话的压缩回执仍在途，重开控制不得再发");
  await read(()=>document.querySelector("#control-compact").click());
  hold.resolve({session_id:"A",status:"completed"});
  hold=null;
  await until(()=>!document.querySelector("#control-compact").disabled);
  assert.equal(writes.length,10);
  assert.doesNotMatch(await read(()=>document.querySelector("#control-result").textContent),/操作已完成/);
  loseReply=true;
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("待核实")&&!document.querySelector("#control-compact").disabled);
  const original=writes.at(-1);
  await back();
  assert.equal(writes.length,11,"恢复控制不能自动补跑");
  assert.match(await read(()=>document.querySelector("#control-compact").textContent),/重试/);
  compactResult=null;
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("权限")&&!document.querySelector("#control-compact").disabled);
  assert.deepEqual(writes.at(-1),original);
  compactResult={type:"duplicate",status:"unknown",error_code:"timeout"};
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("结果未知")&&!document.querySelector("#control-compact").disabled);
  assert.deepEqual(writes.at(-1),original,"重试被拒不能抹掉此前的未核实请求");
  assert.doesNotMatch(await read(()=>document.querySelector("#control-compact").textContent),/重试/);
  compactResult={status:"completed"};
  await click("#control-compact");
  await until(()=>document.querySelector("#control-result").textContent.includes("完成")&&!document.querySelector("#control-compact").disabled);
  assert.notEqual(writes.at(-1).request_id,original.request_id);
  loseReply=true;
  await read(()=>{const m=document.querySelector("#control-model");m.value="small";m.dispatchEvent(new Event("change"));});
  await click("#control-apply");
  await until(()=>document.querySelector("#control-result").textContent.includes("待核实")&&!document.querySelector("#control-refresh").disabled);
  const change=writes.at(-1);
  assert.equal(change.value,"small");
  compactResult={type:"duplicate",status:"completed"};
  await click("#control-close");
  await open();
  assert.match(await read(()=>document.querySelector("#control-apply").textContent),/重试/);
  await click("#control-apply");
  await until(()=>document.querySelector("#control-result").textContent.includes("完成"));
  assert.deepEqual(writes.at(-1),change);
  assert.equal(writes.length,16);
  console.log("压缩在途重开不可重复，断线不自动补跑，同操作手动重试复用原请求号和模型，重试拒绝保留原号，未知终态清除。");

  const ready = () => until(()=>!document.querySelector("#control-refresh").disabled);
  const result = () => read(()=>document.querySelector("#control-result").textContent);
  const issue = async () => {
    await ready();
    const before = writes.length;
    await click("#control-compact");
    await ready();
    assert.equal(writes.length, before+1);
    return writes.at(-1);
  };
  let previous;
  for (const [error,reason] of Object.entries({
    workspace_unavailable:"不可用", workspace_changed:"已变化", workspace_pending:"待确认",
    workspace_revoked:"已撤销", workspace_reconnect_required:"重连",
  })) {
    denied=error;
    const request=await issue();
    assert.match(await result(),new RegExp(reason));
    assert.doesNotMatch(await result(),/待核实|重试/,"首个请求执行前已明确拒绝 " + error);
    assert.doesNotMatch(await read(()=>document.querySelector("#control-compact").textContent),/重试/);
    assert.notEqual(request.request_id,previous);
    previous=request.request_id;
  }
  denied=null;
  loseReply=true;
  const lost=await issue();
  assert.notEqual(lost.request_id,previous);
  denied="workspace_unavailable";
  assert.deepEqual(await issue(),lost);
  assert.match(await result(),/工作区不可用.*结果待核实/);
  denied=null;
  assert.deepEqual(await issue(),lost);
  assert.match(await result(),/完成/);
  console.log("五类工作区首次拒绝均给出原因且无待核实，丢失回执后重试受阻仍保留原号。");
}
test().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  server.close();server.closeAllConnections();app.exit(process.exitCode??0);
});
