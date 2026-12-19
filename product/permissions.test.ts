import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import type { ManageRestrictions } from "./permissions.ts";

const peer = { adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, "fixtures/peer-acp.ts"), "permissions"] };
type Options = Parameters<typeof serveProduct>[0];
type Contact = { session_id:string; contact_id:string };
const target = ({ contact_id }: Contact) => ({ contact_id });
const direction = (a: Contact, b: Contact) => ({ session_id:a.session_id, target_session_id:b.session_id });
type SetRestriction = Parameters<ManageRestrictions>[0];
async function waitForPause(gate:string) {
  if (existsSync(gate + ".ready")) return;
  for await (const _ of watch(dirname(gate),{signal:AbortSignal.timeout(8000)})) {
    if (existsSync(gate + ".ready")) return;
  }
  assert.fail("missing pause");
}
function edit({session_id,target_session_id,version,restricted}: ReturnType<SetRestriction>, value = !restricted) {
  return { session_id, target_session_id, expected:{ version,restricted }, restricted:value };
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "rights-"));
  const { call, events } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive:true, force:true }); });
  async function open(config: Partial<Options> = {}) {
    await stop?.();
    stop = await serveProduct({ directory, instances:{ peer }, owner:"me", ...config });
  }
  async function managed(config: Partial<Options> = {}) {
    let set!: SetRestriction;
    await open({ ...config, manageRestrictions: fn => { set = fn; } });
    assert.equal(typeof set,"function");
    return set;
  }
  async function create(title: string, start = true, instance_id = "peer"): Promise<Contact> {
    const contact = await call({ action:"create", instance_id, title, request_id:title });
    if (start) {
      await call({ action:"join", session_id:contact.session_id });
      await call({ action:"start", session_id:contact.session_id });
    }
    return contact;
  }
  const inspect = (a:Contact,b:Contact) => call({ action:"permissions", ...direction(a,b) });
  const history = async (a:Contact) => (await call({ action:"history", target:target(a), view:"session" })).messages;
  async function invoke(a:Contact, action:string, args:object, extra:object = {}) {
    const request_id = randomUUID();
    const content = JSON.stringify({ action, args, ...extra });
    for await (const e of events({signal:AbortSignal.timeout(12000)})) {
      if (e.type === "ready") await call({ action:"send", target:target(a), request_id, content });
      if (e.type !== "turn" || e.turn.request_id !== request_id) continue;
      assert.equal(e.turn.error, null);
      if (e.turn.status === "replied") return (await call({ action:"history", target:target(a) })).messages.at(-1).content;
    }
    assert.fail("disconnected");
  }
  return { directory, call, events, open, managed, create, inspect, invoke, history };
}

test("后台代答且零接力，同向同工具显式 ACP 询问和直接 MCP 的存储、收件与执行分别核实", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A"), b = await p.create("B");
  const args = { to:b.session_id, content:"note", request_id:"same" };
  assert.equal(await p.invoke(a,"send",{ ...args, to:"" },{ask:true}), "approval_denied");
  assert.equal(await p.invoke(a,"call_tool",{name:"send",arguments:args},{ask:true}), "approval_denied");
  assert.deepEqual(await p.history(b), []);
  let stored: string | undefined;
  let received: string | undefined;
  for await (const e of p.events({view:"session",signal:AbortSignal.timeout(10000)})) {
    if (e.type === "ready") stored = JSON.parse(await p.invoke(a,"send",args,{ask:true})).id;
    if (e.type === "peer_message" && e.message.peer.direction === "incoming") {
      received = e.message.id;
      break;
    }
  }
  const [letter] = await p.history(b);
  assert.ok(stored);
  assert.equal(received,stored);
  assert.equal(JSON.parse(await p.invoke(a,"send",args)).id, stored);
  assert.equal((await p.history(b)).length, 1);
  assert.deepEqual([letter.id,letter.peer.from,letter.peer.to,letter.reply_to], [stored,a.session_id,b.session_id,null]);
  assert.equal((await p.call({action:"inspect",session_id:b.session_id})).last_run, undefined);
  const answer = JSON.parse(await p.invoke(b,"reply",{reply_to:stored,content:"received"},{ask:true}));
  assert.deepEqual([answer.from, answer.to], [b.session_id, a.session_id]);
  assert.equal((await p.history(a)).at(-1).reply_to, stored);
  const reversed = JSON.parse(await p.invoke(b,"send",{to:a.session_id,content:"new"},{ask:true}));
  assert.equal((await p.history(a)).at(-1).id,reversed.id);
});

test("只读核对说明零接力、工具注册和显式审批边界，查询不写入正式消息或发起执行", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A"), b = await p.create("B");
  const row = await p.inspect(a,b);
  assert.equal(row.management_blocked,"trusted_host_required");
  assert.deepEqual(row.actions.send, { granted:true, registered:true, path:true, approval:"eligible", blocked:"outside_turn" });
  assert.deepEqual(row.actions.reply, row.actions.send);
  assert.equal(row.actions.discover.approval,"eligible");
  assert.equal(row.source.model_tools,"unknown");
  assert.equal(row.source.execution_blocked,null);
  assert.equal(row.execution.allowed,false);
  assert.deepEqual(row.relay,{ version:row.relay.version, peer_turns:0, blocked:"peer_turn_limit" });
  assert.deepEqual(await p.history(a), []);
  assert.deepEqual(await p.history(b), []);
  for (const s of [a,b]) assert.equal((await p.call({action:"inspect",session_id:s.session_id})).last_run, undefined);
});

test("受管入口仅修改可见方向，旧版本、ABA、网页伪造和范围外目标均拒绝", async t => {
  const p = setup(t);
  const set = await p.managed();
  const a = await p.create("A",false), b = await p.create("B",false), hidden = await p.create("private",false);
  const before = await p.inspect(a,b);
  assert.equal(before.management_blocked,null);
  assert.equal(before.restricted,false);
  assert.deepEqual(before.actions.send,{ registered:false, granted:true, path:true, approval:"denied", blocked:"not_joined" });
  assert.equal(before.source.model_tools,"not_joined");
  const change = edit(before);
  for (const request of [
    {action:"permissions", ...change},
    {action:"permissions", ...direction(a,b), owner:"me"},
    {action:"permissions", ...direction(a,b), grants:{sessions:[]}},
    {action:"set_restriction", ...change},
    {action:"permissions", ...direction(a,a)},
  ]) await assert.rejects(p.call(request),/invalid_request/);
  assert.throws(() => set({ ...change,grants:{} }),/invalid_request/);
  assert.throws(() => set({ ...change,target_session_id:a.session_id }),/invalid_request/);
  assert.throws(() => set({ ...change,target_session_id:"missing" }),/not_found/);
  assert.throws(() => set({ ...change, ...direction(b,a) }),/version_conflict/);
  assert.throws(() => set({ ...change, expected:{...change.expected,restricted:true} }),/version_conflict/);
  assert.deepEqual(await p.inspect(a,b),before);
  const saved = set(change);
  assert.equal(saved.restricted,true);
  assert.deepEqual(set(edit(saved,true)),saved);
  assert.throws(() => set(change),/version_conflict/);
  const restored = set(edit(saved));
  assert.equal(restored.restricted,false);
  assert.throws(() => set(change),/version_conflict/);
  const current = set(edit(restored));
  const reverse = await p.inspect(b,a);
  assert.equal(reverse.restricted,false);
  await p.open({ sessions:[a.session_id,b.session_id], manageRestrictions:()=>assert.fail("unexpected management") });
  assert.throws(() => set(edit(current)),/closing/);
  const row = await p.inspect(a,b);
  assert.equal(row.management_blocked,"forbidden");
  assert.equal(row.restricted,true);
  assert.equal(JSON.stringify(row).includes(hidden.session_id),false);
  for (const x of [hidden,{session_id:"absent",contact_id:"unused"}]) {
    await assert.rejects(p.inspect(a,x),/^Error: not_found$/);
    await assert.rejects(p.inspect(x,b),/^Error: not_found$/);
    await assert.rejects(p.inspect(x,x),/^Error: not_found$/);
  }
  const again = await p.managed();
  assert.throws(() => again(edit(current)),/version_conflict/);
  assert.equal((await p.inspect(a,b)).restricted,true);
  assert.deepEqual(await p.history(a),[]);
});

test("已有工具连接和命令行受同向限制，代理与引用原消息回复不能绕过，其他路径和未来会话不变", async t => {
  const p = setup(t);
  const gate = join(p.directory,"release");
  const set = await p.managed({instances:{ peer:{...peer,args:[...peer.args,gate]} }});
  const a = await p.create("A"), b = await p.create("B"), c = await p.create("C");
  const incoming = JSON.parse(await p.invoke(b,"send",{to:a.session_id,content:"original"}));
  const send = {to:b.session_id,content:"new"};
  const reply = {reply_to:incoming.id,content:"answer"};
  const invoked = JSON.parse(await p.invoke(a,"reply",reply));
  assert.deepEqual([invoked.from,invoked.to],[a.session_id,b.session_id]);
  const before = await p.history(b);
  const prior = await p.call({action:"inspect",session_id:b.session_id});
  assert.equal(before.at(-1).reply_to,incoming.id);
  const operation = p.invoke(a,"send",send,{pause:true});
  let saved;
  try {
    await waitForPause(gate);
    const current = await p.inspect(a,b);
    assert.equal(current.source.execution_blocked,"session_busy");
    saved = set(edit(current));
  } finally { writeFileSync(gate,"go"); }
  assert.equal(await operation,"action_denied");
  const after = await p.inspect(a,b);
  assert.equal(after.version,saved.version);
  assert.equal(after.effective,"next_authorization");
  assert.equal(after.actions.discover.blocked,null);
  assert.equal(after.actions.send.blocked,"direction_restricted");
  assert.equal(after.actions.reply.blocked,"direction_restricted");
  assert.equal(after.source.host_reply.allowed,true);
  const list = JSON.parse(await p.invoke(a,"discover",{}));
  assert.ok(list.sessions.some((s:{address:string})=>s.address === b.session_id));
  for (const [name,args] of [["send",send],["reply",reply]] as const) {
    assert.equal(await p.invoke(a,name,args),"action_denied");
    assert.equal(await p.invoke(a,name,args,{ask:true}),"action_denied");
    assert.equal(await p.invoke(a,"call_tool",{name,arguments:args}),"action_denied");
    assert.equal(await p.invoke(a,name,args,{cli:true}),"action_denied");
  }
  assert.deepEqual(await p.history(b),before);
  assert.deepEqual((await p.call({action:"inspect",session_id:b.session_id})).last_run,prior.last_run);
  const future = await p.create("Future");
  for (const [from,to] of [[a,c],[a,future],[future,b],[b,a]]) {
    assert.equal((await p.inspect(from,to)).actions.send.blocked,"outside_turn");
    const actual = JSON.parse(await p.invoke(from,"send",{to:to.session_id,content:"other"}));
    assert.deepEqual([actual.from,actual.to],[from.session_id,to.session_id]);
  }
  // A fresh service without the management capability still enforces the saved restriction.
  await p.open();
  await p.call({action:"start",session_id:a.session_id});
  assert.equal((await p.inspect(a,b)).restricted,true);
  assert.equal(await p.invoke(a,"send",send),"action_denied");
  assert.equal(await p.invoke(a,"reply",reply),"action_denied");
  const restore = await p.managed();
  await p.call({action:"start",session_id:a.session_id});
  restore(edit(await p.inspect(a,b)));
  assert.equal(JSON.parse(await p.invoke(a,"send",send)).to,b.session_id);
  assert.equal(JSON.parse(await p.invoke(a,"reply",reply)).to,b.session_id);
});

test("授权、路径、代答分别核对，解除一层限制不会扩大原授权", async t => {
  const p = setup(t);
  const instances = { peer, sdk:{ adapter:"claude-sdk" as const } };
  await p.open({instances});
  const a = await p.create("A",false), b = await p.create("B",false), other = await p.create("other",false,"sdk");
  const options = { instances, grants:{ sessions:[
    {session_id:a.session_id,enabled:["discover","send"]}, {session_id:b.session_id,enabled:["reply"]},
  ] }, communication:{ rules:[
    {from:"me",discover:[],send:[a.session_id,b.session_id]},
    {from:a.session_id,discover:[b.session_id],send:["me"]},
    {from:b.session_id,discover:[],send:["me",a.session_id]},
  ] } };
  const set = await p.managed({...options,replySessions:[a.session_id]});
  for (const {session_id} of [a,b,other]) await p.call({action:"join",session_id});
  const ab = await p.inspect(a,b), ba = await p.inspect(b,a);
  assert.equal(ab.actions.discover.blocked,null);
  assert.equal(ab.actions.send.blocked,"path_denied");
  assert.equal(ab.actions.reply.blocked,"action_disabled");
  assert.deepEqual(ab.source.host_reply,{source:"explicit",allowed:true,blocked:null});
  assert.deepEqual(ab.target.host_reply,{source:"explicit",allowed:false,blocked:"reply_scope_denied"});
  assert.equal(ab.source.model_tools,"offline");
  assert.equal(ab.source.execution_blocked,null);
  assert.equal(ab.source.connected,false);
  assert.equal(ba.actions.discover.path,false);
  assert.equal(ba.actions.reply.blocked,"outside_turn");
  assert.equal(ba.actions.send.blocked,"action_disabled");
  const left = set(edit(ab));
  const future = await p.create("future",false,"sdk");
  await p.call({action:"join",session_id:future.session_id});
  for (const from of [other,future]) {
    const row = await p.inspect(from,b);
    assert.deepEqual(row.actions.send,{ registered:false, granted:false, path:false, approval:"not_applicable",
      blocked:"action_disabled" });
    assert.equal(row.source.host_reply.blocked,"user_path_denied");
  }
  assert.equal((await p.inspect(a,b)).source.host_reply.allowed,true);
  assert.deepEqual(await p.inspect(b,a),ba);
  const {version} = set(edit(left));
  assert.deepEqual(await p.inspect(a,b),{...ab,version});
  await p.open(options);
  const inherited = await p.inspect(a,b);
  assert.deepEqual(inherited.source.host_reply,{source:"reply_action",allowed:false,blocked:"action_disabled"});
  assert.deepEqual(inherited.target.host_reply,{source:"reply_action",allowed:true,blocked:null});
  assert.equal(inherited.source.execution_blocked,"forbidden");
  await p.open({...options,communication:{rules:[]}});
  assert.equal((await p.inspect(a,b)).actions.discover.path,false);
});

test("协作过程中查询不消耗额度或预留会话，核对真实回复、工作区和接力限制", async t => {
  const p = setup(t);
  const gate = join(p.directory,"relay");
  const set = await p.managed({ instances:{ peer, gated:{...peer,args:[...peer.args,gate]} },
    peerExecution:"all", peerTurns:2, acpIsolationVerified:true });
  const a = await p.create("A",true,"gated"), b = await p.create("B");
  assert.equal((await p.inspect(a,b)).actions.send.blocked,"outside_turn");
  const args = { to:b.session_id,content:"calculate" };
  const operation = p.invoke(a,"send",args,{ask:true,pause:true});
  try {
    await waitForPause(gate);
    const current = await p.inspect(a,b);
    assert.equal(current.actions.send.approval,"eligible");
    assert.equal(current.actions.send.blocked,null);
    assert.equal(current.actions.reply.blocked,null);
    assert.deepEqual(current.relay,{version:current.relay.version,peer_turns:2,blocked:null});
    assert.deepEqual(await p.inspect(a,b),current);
    assert.deepEqual(await p.history(b),[]);
  } finally { writeFileSync(gate,"go"); }
  assert.equal(await operation,"heard 42");
  const history = await p.history(b);
  assert.equal(history.length,2);
  assert.equal(history[1].reply_to,history[0].id);
  const saved = set(edit(await p.inspect(a,b)));
  assert.equal(await p.invoke(a,"send",args,{ask:true}),"action_denied");
  assert.deepEqual(await p.history(b),history);
  set(edit(saved));
  const path = join(p.directory,"workspaces",a.session_id);
  renameSync(path,path+"-moved");
  const unavailable = await p.inspect(a,b);
  assert.equal(unavailable.source.workspace_blocked,"workspace_unavailable");
  assert.equal(unavailable.actions.discover.blocked,"workspace_unavailable");
  assert.equal(unavailable.actions.send.blocked,"workspace_unavailable");
  assert.equal((await p.inspect(b,a)).relay.blocked,"workspace_unavailable");
});

test("自主发布、零接力，实际投递仍受相同限制，已到达不自动执行", async t => {
  const p = setup(t);
  const set = await p.managed({ publisher:"agent", acpIsolationVerified:true });
  const a = await p.create("A"), b = await p.create("B");
  const current = await p.inspect(a,b);
  assert.deepEqual(current.source.host_reply,{source:"disabled",allowed:false,blocked:"host_reply_disabled"});
  assert.equal(current.actions.send.approval,"eligible");
  assert.equal(current.relay.blocked,"peer_turn_limit");
  const forward = async () => {
    const request_id = randomUUID();
    for await (const e of p.events({signal:AbortSignal.timeout(10000)})) {
      if (e.type === "ready") await p.call({action:"send",target:target(a),request_id,content:"forward B"});
      if (e.type === "turn" && e.turn.request_id === request_id && e.turn.status === "completed") return;
    }
    assert.fail("disconnected");
  };
  const saved = set(edit(current));
  await forward();
  assert.deepEqual(await p.history(b),[]);
  set(edit(saved));
  await forward();
  const [letter] = await p.history(b);
  assert.equal(letter.peer.from,a.session_id);
  assert.equal(letter.peer.to,b.session_id);
  assert.equal((await p.call({action:"inspect",session_id:b.session_id})).last_run,undefined);
});

test("获准后暂停网关写入，新增单向限制不取消在途投递和反向回复，下一次授权拒绝", async t => {
  const p = setup(t);
  const set = await p.managed({ peerExecution:"all", peerTurns:2, acpIsolationVerified:true });
  const a = await p.create("First"), b = await p.create("Second");
  const paused = Promise.withResolvers<() => void>();
  const transmit = WebSocket.prototype.send;
  let submissions = 0;
  t.mock.method(WebSocket.prototype,"send",function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    if (frame.type === "send" && frame.from === a.session_id && frame.to === b.session_id && ++submissions === 1) {
      paused.resolve(() => Reflect.apply(transmit,this,args));
      return;
    }
    return Reflect.apply(transmit,this,args);
  });
  const send = () => p.invoke(a,"send",{to:b.session_id,content:"calculate"},{ask:true});
  const pending = send();
  const resume = await Promise.race([paused.promise,pending.then(() => assert.fail("missing gateway submission"))]);
  try {
    assert.deepEqual(await p.history(b),[]);
    set(edit(await p.inspect(a,b)));
    assert.equal((await p.inspect(a,b)).actions.send.blocked,"direction_restricted");
    assert.equal((await p.inspect(b,a)).restricted,false);
  } finally { resume(); }
  assert.equal(await pending,"heard 42");
  const history = await p.history(b);
  const [original,reply] = history;
  assert.equal(history.length,2);
  assert.deepEqual([original.peer.from,original.peer.to,reply.peer.from,reply.peer.to,reply.reply_to],
    [a.session_id,b.session_id,b.session_id,a.session_id,original.id]);
  const receiver = async () => (await p.call({action:"inspect",session_id:b.session_id})).last_run;
  const prior = await receiver();
  assert.equal(prior.status,"completed");
  assert.equal(await send(),"action_denied");
  assert.equal(submissions,1);
  assert.deepEqual(await p.history(b),history);
  assert.deepEqual(await receiver(),prior);
});

test("独立通知只开放指定会话的 send，代答保留原请求发布权，用户去程不依赖代答", async t=>{
  const p=setup(t);
  await p.open();
  const a=await p.create("A"),b=await p.create("B");
  const interactionRules={ notify_sessions:[a.session_id] };
  await p.open({interactionRules});
  for(const actor of [a,b])await p.call({action:"start",session_id:actor.session_id});
  const send={to:"me",content:"note"};
  assert.equal(JSON.parse(await p.invoke(a,"send",send)).to,"me");
  const original=(await p.history(a))[0];
  assert.equal(await p.invoke(a,"reply",{reply_to:original.id,content:"duplicate"}),"action_denied");
  assert.equal((await p.history(a)).filter((x:{reply_to:string})=>x.reply_to===original.id).length,1);
  assert.equal(await p.invoke(b,"send",send),"action_denied");
  await p.open({interactionRules,replySessions:[],communication:{rules:[
    {from:"me",discover:[],send:[a.session_id]},
  ]}});
  const info=await p.inspect(a,b);
  assert.equal(info.source.host_reply.allowed,false);
  assert.equal(info.source.user_delivery_allowed,true);
  assert.equal(info.source.notifications_allowed,false);
  assert.equal(info.target.user_delivery_allowed,false);
});

test("额外注册地址仅投递，禁止把隐藏会话、只读订阅和用户地址当作外部收件人", async t => {
  const p = setup(t);
  const external = "integration";
  const clients = [{address:external,token:randomUUID()},{read:["monitor"],token:randomUUID()}];
  await p.open({communication:{clients}});
  const a = await p.create("Writer"), b = await p.create("Internal");
  const send = (to:string,ask = true) => p.invoke(a,"send",{to,content:"report"},{ask});
  assert.equal(JSON.parse(await send(external,false)).to,external);
  assert.equal(await send("monitor"),"action_denied");
  assert.equal(await send("me"),"action_denied");
  await p.open({communication:{clients},peerTurns:1,peerExecution:"all",acpIsolationVerified:true,sessions:[a.session_id]});
  await p.call({action:"start",session_id:a.session_id});
  assert.equal(JSON.parse(await send(external)).to,external);
  assert.equal(await send(b.session_id),"action_denied");
  await p.open({communication:{ clients, rules:[
    {from:"me",discover:[],send:[a.session_id]},
    {from:a.session_id,discover:[external],send:["me"]},
  ] }});
  await p.call({action:"start",session_id:a.session_id});
  assert.equal(await send(external),"action_denied");
});

test("已连接的接收方目录失效，允许保存并明确受阻，不安排执行", async t => {
  const p = setup(t);
  await p.open({peerTurns:1,peerExecution:"all",acpIsolationVerified:true});
  const a = await p.create("A"), b = await p.create("B");
  const path = join(p.directory, "workspaces", b.session_id);
  renameSync(path,path+"-moved");
  const request_id = randomUUID();
  const content = JSON.stringify({action:"send",args:{to:b.session_id,content:"note"},ask:true});
  for await (const e of p.events({signal:AbortSignal.timeout(10000)})) {
    if (e.type === "ready") await p.call({action:"send",target:target(a),content,request_id});
    if (e.type !== "turn" || e.turn.request_id !== request_id || e.turn.status!=="replied") continue;
    const {attempts:[item]} = await p.call({action:"request_activity",view:"session",request_id});
    assert.deepEqual([item.delivery,item.received,item.relay,item.reason,item.run],
      ["stored",true,"blocked","workspace_unavailable",null]);
    assert.equal(e.turn.notice,"workspace_unavailable");
    return;
  }
  assert.fail("no reply");
});

test("ACP 审批额外通信工具的参数必须合法，显式 null 不是空对象", async t=>{
  const p = setup(t);
  await p.open();
  const a = await p.create("A");
  const start = async (enabled:string[]) => {
    await p.open({grants:{sessions:[{session_id:a.session_id,enabled}]}});
    await p.call({action:"start",session_id:a.session_id});
  };
  const ask = (name:string,args:unknown) => p.invoke(a,name,args as object,{ask:true});
  await start(["discover","reply"]);
  assert.equal(await ask("search_tools",{query:"presence"}),"approval_denied");
  await start(["discover","reply","presence"]);
  assert.equal(await ask("search_tools",{bad:true}),"approval_denied");
  assert.equal(await ask("call_tool",{name:"presence",extra:1}),"approval_denied");
  assert.equal(await ask("call_tool",{name:"presence",arguments:null}),"approval_denied");
  assert.equal(await ask("discover",null),"approval_denied");
  assert.ok(Array.isArray(JSON.parse(await ask("call_tool",{name:"presence",arguments:{}})).result.sessions));
});
