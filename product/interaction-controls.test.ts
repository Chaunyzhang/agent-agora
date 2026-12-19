import assert from "node:assert/strict";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { WebSocket } from "ws";
import { AgentRuntime } from "../agent/runtime.ts";
import type { ManageRestrictions } from "./permissions.ts";
import type { RelayManagement } from "./relay-policy.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

const peer = (file: string, ...args: string[]) => ({
  adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, file), ...args],
});
const instances = {
  mail: peer("fixtures/peer-acp.ts", "participant"),
  tools: peer("../agent/fixtures/acp-peer.ts", "compact"),
};

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ic-"));
  const { call } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive: true, force: true }); });
  async function open(options: Partial<Parameters<typeof serveProduct>[0]> = {}) {
    await stop?.();
    stop = await serveProduct({ directory, instances, ...options });
  }
  async function create(title: string, instance_id = "mail") {
    const item = await call({ action: "create", instance_id, title, request_id: title });
    const { session_id, contact_id } = item;
    const target = { contact_id };
    return {
      session_id, target,
      contact: async () => (await call({ action: "contacts" })).contacts
        .find((row: { session_id: string }) => row.session_id === session_id),
      inspect: () => call({ action: "inspect", session_id }),
      join: () => call({ action: "join", session_id }),
      start: () => call({ action: "start", session_id }),
      stop: () => call({ action: "stop", session_id }),
      send: (request_id: string, content: string, extra: object = {}) =>
        call({ action: "send", request_id, target, content, ...extra }),
      history: async () => (await call({ action: "history", target })).messages,
    };
  }
  const turn = (request_id: string) => call({ action: "turn", request_id });
  const cancel = (request_id: string) => call({ action: "cancel", request_id });
  async function runs() {
    await stop?.();
    const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
    try { return db.prepare("SELECT session_id,status,released_at FROM runs ORDER BY rowid").all(); }
    finally { db.close(); }
  }
  return { directory, call, turn, cancel, open, create, runs };
}

async function until(check: () => Promise<boolean>) {
  const signal = AbortSignal.timeout(8000);
  while (!await check()) await setTimeout(20, undefined, { signal });
}

function observeFrames(t: TestContext, observe: (frame: { type: string; to?: string }, socket: WebSocket) => void) {
  const transmit = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    observe(JSON.parse(String(args[0])), this);
    return Reflect.apply(transmit, this, args);
  });
}

for (const outcome of ["injected","promptRequired","indeterminate"]) {
  test("同一产品请求经 MCP 和 ACP 追加回复，重开后不重复执行 · "+outcome,async t=>{
    const p=setup(t);
    const options={acpIsolationVerified:true, peerTurns:2,peerExecution:"all",runTimeoutMs:4500,
      instances:{...instances, origin:{...peer("fixtures/peer-acp.ts","steer",outcome), agent:"codex"}}};
    await p.open(options);
    const a=await p.create("A","origin"), b=await p.create("B");
    await a.join(); await b.join();
    const send=()=>a.send("original","ask B");
    const trace=()=>p.call({action:"request_activity",request_id:"original",view:"session"});
    await send();
    await until(async()=>!["sending","stored","running","queued","reply_pending"].includes((await p.turn("original")).status));
    const activity=await trace();
    const [question,answer]=activity.attempts;
    const turn=await p.turn("original");
    assert.equal(turn.status,"replied");
    assert.equal(question.run.session_id,b.session_id);
    assert.equal(answer.received,true);
    assert.equal(answer.reply_to,question.message_id);
    assert.equal(activity.state,"closed");
    const relayed = outcome==="promptRequired";
    assert.equal(answer.relay,relayed?"scheduled":outcome==="injected"?"appended":"unconfirmed");
    assert.equal(answer.input_run_id,outcome==="injected"?activity.root_run.run_id:undefined);
    assert.equal(!!answer.run,relayed);
    if (outcome==="indeterminate") assert.equal(turn.notice,"input_unconfirmed");
    const replies=(await a.history()).filter((m:{reply_to:string})=>m.reply_to===turn.message_id);
    assert.equal(replies.length,1);
    assert.equal(replies[0].content,relayed?"heard 42":outcome==="injected"?"used 42":"no result");
    await p.open(options);
    assert.deepEqual(await send(),turn);
    assert.deepEqual(await trace(),activity);
    assert.deepEqual((await p.runs()).map(r=>r.session_id),relayed?[a.session_id,b.session_id,a.session_id]:[a.session_id,b.session_id]);
  });
}

test("关闭默认排队不关闭显式排队或立即发送",async t=>{
  const p=setup(t);
  const interactionRules={queue_by_default:false};
  await p.open({interactionRules,instances:{...instances,hold:peer("fixtures/peer-acp.ts","gated-cancel")}});
  const a=await p.create("A","hold");
  await a.join(); await a.start();
  try {
    await a.send("one","hold");
    await until(async()=>(await a.inspect()).state==="running");
    const row=await a.contact();
    assert.deepEqual([row.queue_by_default,row.can_queue,row.can_send],[false,true,false]);
    await assert.rejects(a.send("implicit","will not queue"),/session_busy/);
    assert.equal((await a.send("next","two",{queue:true})).status,"queued");
    assert.equal((await p.call({action:"send_now",request_id:"next",interrupt_request_id:"one"})).requested,true);
    await until(async()=>(await p.turn("next")).status==="replied");
    assert.equal((await a.history()).length,3);
  } finally { await p.cancel("one"); }
});

test("只允许新消息接力时，引用回复照常保存和接收，不再执行也不误报额度",async t=>{
  const p=setup(t);
  const interactionRules={relay_on:["send"]};
  await p.open({interactionRules,peerTurns:2,peerExecution:"all",acpIsolationVerified:true});
  const a=await p.create("A"),b=await p.create("B");
  for(const s of [a,b]){await s.join();await s.start();}
  await a.send("origin","ask B");
  await until(async()=>(await p.turn("origin")).status==="replied");
  const activity=await p.call({action:"request_activity",request_id:"origin",view:"session"});
  const [first,answer]=activity.attempts;
  assert.deepEqual([answer.reply_to,answer.delivery,answer.received,answer.relay,answer.run],
    [first.message_id,"stored",true,"not_requested",null]);
  assert.equal((await p.turn("origin")).notice,undefined);
  assert.deepEqual((await p.runs()).map(r=>r.session_id),[a.session_id,b.session_id]);
});

test("仅取消发起方时，正在执行的接收者可以完成并发送，禁止新接力",async t=>{
  const p=setup(t);
  const gate=join(p.directory,"resume");
  const interactionRules={cancel_scope:"origin"};
  await p.open({interactionRules,peerExecution:"all",peerTurns:2,acpIsolationVerified:true,instances:{
    ...instances,source:peer("fixtures/peer-acp.ts","hold-relay"),
    target:peer("fixtures/peer-acp.ts","participant",gate+".ack",gate),
  }});
  const a=await p.create("A","source"),b=await p.create("B","target");
  for (const item of [a,b]){await item.join(); await item.start();}
  try {
    await a.send("origin","ask B");
    await until(async()=>(await b.inspect()).state==="running" && (await a.inspect()).state==="running");
    assert.equal((await p.cancel("origin")).requested,true);
    await until(async()=>(await a.inspect()).state==="idle");
    assert.equal((await b.inspect()).state,"running");
  } finally { writeFileSync(gate,"go"); }
  await until(async()=>(await a.contact()).can_stop);
  const {attempts}=await p.call({action:"request_activity",request_id:"origin",view:"session"});
  assert.equal(attempts[1].delivery,"stored");
  assert.equal(attempts[1].run,null);
  assert.deepEqual((await p.runs()).map(r=>r.status),["cancelled","completed"]);
});

test("仅已加入、允许交付且需要准备的目标处于可唤醒状态", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A");
  assert.equal((await a.contact()).can_wake, false);
  assert.equal((await a.join()).can_wake, true);
  assert.equal((await a.contact()).can_wake, true);
  assert.equal((await a.start()).can_wake, false);
  assert.equal((await a.stop()).can_wake, true);
});

test("详情区分宿主开关、连接状态和实际提供的控制项", async t => {
  const p = setup(t);
  await p.open({ allowControl: () => true });
  const a = await p.create("A", "tools");
  const available = async () => {
    const { can_control, control_blocked } = await a.inspect();
    return [can_control, control_blocked];
  };
  assert.deepEqual(await available(), [false, "offline"]);
  await a.start();
  assert.deepEqual(await available(), [true, null]);
  const b = await p.create("B");
  await b.join();
  await b.start();
  assert.equal((await b.inspect()).control_blocked, "unsupported");
  await p.open();
  await a.start();
  assert.deepEqual(await available(), [false, "forbidden"]);
});

test("显式唤醒中收件刚接通时工作区失效，不得写入正式消息", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A");
  await a.join();
  const path = join(p.directory, "workspaces", a.session_id);
  // Invalidate the private directory during the real inbox handshake, after the agent started.
  let moved = false;
  observeFrames(t, frame => {
    if (!moved && frame.type === "subscribe" && frame.to === a.session_id) {
      renameSync(path, path + ".moved");
      moved = true;
    }
  });
  const result = await a.send("race", "echo", { wake: true });
  assert.ok(moved);
  assert.deepEqual([result.stored, result.status, result.error], [false, "failed", "workspace_unavailable"]);
  assert.deepEqual(await a.history(), []);
  assert.equal((await a.inspect()).last_run, undefined);
});

for (const publisher of ["host", "agent"] as const) {
  const options = { publisher, acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 };
  test(`${publisher} · 离线显式启动只作用于本次目标，重试、补收和撤权不启动`, async t => {
    const p = setup(t);
    await p.open(options);
    const a = await p.create("A"), b = await p.create("B");
    const wake = { wake: true };
    await assert.rejects(a.send("early", "echo", wake), /not_joined/);
    await a.join();
    await b.join();
    if (publisher === "agent") {
      const first = await a.send("store", "echo", { delivery_only: true });
      assert.equal(first.status, "stored_only");
      assert.deepEqual(await a.send("store", "echo", wake), first);
      assert.equal((await a.contact()).connected, false);
    } else await assert.rejects(a.send("offline", "echo", {wake:false}), /offline/);
    const sent = await a.send("new", "echo", wake);
    await until(async () => (await p.turn("new")).status === "replied" && (await a.contact()).can_stop);
    assert.equal((await a.contact()).can_wake, false);
    assert.equal((await b.contact()).connected, false);
    const history = await a.history();
    assert.deepEqual(history.filter((m: { mine: boolean }) => !m.mine).map((m: { reply_to: string }) => m.reply_to),
      [sent.message_id]);
    await a.stop();
    assert.equal((await a.send("new", "echo", wake)).status, "replied");
    assert.equal((await a.contact()).connected, false);
    await p.open({ ...options, ...(publisher === "host" ? { replySessions: [] } : { communication: { rules: [] } }) });
    assert.equal((await a.contact()).can_wake, false);
    await assert.rejects(a.send("blocked", "echo", wake), /forbidden/);
    assert.equal((await a.contact()).connected, false);
    assert.deepEqual(await a.history(), history);
    assert.deepEqual((await p.runs()).map(r => r.session_id), [a.session_id]);
  });

  test(`${publisher} · 发起方已结束时按原请求停止接力，旧取消和旧优先请求不能打断下一项`, async t => {
    const p = setup(t);
    const gate = join(p.directory, "ack");
    await p.open({ ...options, allowControl: () => true, runTimeoutMs: 12000, instances: {
      ...instances, sender: peer("fixtures/peer-acp.ts", "gated-cancel"),
      receiver: peer("fixtures/interaction-controls.ts", gate),
    } });
    const a = await p.create("A", "sender"), b = await p.create("B", "receiver"), c = await p.create("C");
    for (const item of [a, b, c]) { await item.join(); await item.start(); }
    const priority = { action: "send_now", request_id: "last", interrupt_request_id: "root" };
    try {
      await a.send("root", publisher === "host" ? "ask B" : "forward B");
      await until(async () => (await b.inspect()).state === "running" && (await a.inspect()).state === "idle");
      assert.equal((await a.inspect()).control_blocked, "session_busy");
      assert.equal((await b.contact()).can_queue, false);
      assert.equal((await b.contact()).can_wake, false);
      assert.equal((await a.send("skip", "echo")).status, "queued");
      assert.equal((await p.cancel("skip")).requested, true);
      assert.equal((await a.send("next", "hold")).status, "queued");
      assert.equal((await a.send("last", "echo")).status, "queued");
      await c.send("other", "echo");
      await until(async () => (await p.turn("other")).status === "replied");
      assert.equal((await p.cancel("root")).requested, true);
      await until(async () => existsSync(gate + ".requested"));
      assert.equal((await p.cancel("root")).requested, false);
      await assert.rejects(p.call(priority), /interrupt_unavailable/);
      assert.equal((await p.turn("root")).status, "running");
      assert.equal((await p.turn("next")).status, "queued");
      assert.equal((await b.inspect()).last_run.status, "running");
      await assert.rejects(b.stop(), /session_busy/);
    } finally { writeFileSync(gate, "release"); }
    await until(async () => (await p.turn("next")).status === "running");
    assert.equal((await p.turn("root")).error, "cancelled");
    const activity = await p.call({ action: "request_activity", request_id: "root", view: "session" });
    const relay = activity.attempts[0].run;
    assert.deepEqual([activity.root_run.status, relay.session_id, relay.status], ["completed", b.session_id, "cancelled"]);
    assert.ok(relay.released_at);
    assert.equal((await p.cancel("root")).requested, false);
    assert.equal((await p.cancel("skip")).requested, false);
    await assert.rejects(p.call(priority), /request_changed/);
    assert.equal((await a.contact()).running_request_id, "next");
    assert.equal((await p.call({ ...priority, interrupt_request_id: "next" })).requested, true);
    await until(async () => (await p.turn("last")).status === "replied");
    assert.equal((await p.turn("next")).error, "cancelled");
    assert.equal((await p.turn("skip")).error, "cancelled");
    assert.deepEqual((await a.history()).map((m: { turn?: { request_id: string } }) => m.turn?.request_id),
      ["root", "skip", "next", "last", undefined]);
    assert.equal((await c.history()).length, 2);
    const runs = await p.runs();
    assert.deepEqual(runs.map(r => r.session_id), [a, b, c, a, a].map(item => item.session_id));
    assert.deepEqual(runs.map(r => r.status), ["completed", "cancelled", "completed", "cancelled", "completed"]);
    assert.ok(runs.every(r => r.released_at));
  });
}

test("自主发布仅保存，发送结果未确认后重开再带 wake 重试也不升级执行", async t => {
  const p = setup(t);
  const options = { publisher: "agent", acpIsolationVerified: true };
  await p.open(options);
  const a = await p.create("A");
  await a.join();
  let dropped = false;
  observeFrames(t, frame => {
    if (!dropped && frame.type === "send" && frame.to === a.session_id) {
      dropped = true;
      throw new Error("unconfirmed");
    }
  });
  assert.equal((await a.send("fixed", "echo", { delivery_only: true })).status, "unconfirmed");
  assert.ok(dropped);
  await p.open(options);
  assert.equal((await a.send("fixed", "echo", { wake: true })).status, "stored_only");
  assert.equal((await a.contact()).connected, false);
  assert.equal((await a.history()).length, 1);
  assert.deepEqual(await p.runs(), []);
});

test("接力额度耗尽仍可请求停止在途执行，保留接力受阻记录和已结束轮次", async t => {
  const p = setup(t);
  await p.open({ peerExecution:"all", peerTurns: 1, acpIsolationVerified: true, runTimeoutMs: 8000,
    instances: { ...instances, sender: peer("fixtures/peer-acp.ts", "hold-relay") } });
  const a = await p.create("A", "sender"), b = await p.create("B");
  for (const item of [a, b]) { await item.join(); await item.start(); }
  await a.send("limited", "ask B");
  await until(async () => (await b.inspect()).last_run?.status === "completed");
  const report = await p.call({ action: "request_activity", request_id: "limited", view: "session" });
  assert.equal(report.attempts.at(-1).reason, "peer_turn_limit");
  assert.equal(report.root_run.status, "running");
  assert.equal((await p.cancel("limited")).requested, true);
  await until(async () => (await p.turn("limited")).error === "cancelled");
  assert.equal((await p.cancel("limited")).requested, false);
  assert.deepEqual((await p.runs()).map(r => r.status), ["cancelled", "completed"]);
});

test("收件连接断开但会话在线，联系人事件和快照均允许普通发送恢复收件", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A");
  await a.join();
  let inbox: WebSocket | undefined;
  observeFrames(t, (frame, socket) => {
    if (frame.type === "subscribe" && frame.to === a.session_id) inbox = socket;
  });
  await a.start();
  assert.ok(inbox);
  let observed = false;
  for await (const e of productClient(p.directory).events({ signal: AbortSignal.timeout(8000) })) {
    if (e.type === "ready") inbox.terminate();
    if (e.type === "contact" && e.contact.connected && !e.contact.receiving) {
      assert.equal(e.contact.execution_blocked,null);
      assert.equal(e.contact.can_wake, true);
      observed = true;
      break;
    }
  }
  assert.ok(observed);
  const row = await a.contact();
  assert.deepEqual([row.connected, row.receiving, row.can_wake], [true, false, true]);
  await a.send("reconnect", "echo");
  await until(async () => (await p.turn("reconnect")).status === "replied");
  assert.equal((await a.contact()).receiving, true);
  assert.equal((await p.runs()).length, 1);
});

test("控制在执行前复核权限与工作区，模型和压缩独立去重，未授权的重复请求仍拒绝", async t => {
  const p = setup(t);
  let allowed = true, checks = 0;
  await p.open({ allowControl: () => { checks++; return allowed; } });
  const a = await p.create("A", "tools");
  await a.start();
  const model = { action: "control", session_id: a.session_id, request_id: "m", control: "model", value: "two" };
  const compact = { action: "control", session_id: a.session_id, request_id: "c", control: "compact" };
  const info = await a.inspect();
  assert.deepEqual(info.actions.map((a: { name: string }) => a.name), ["model", "compact"]);
  assert.equal(info.can_control, true);
  assert.equal(checks, 0);
  allowed = false;
  await assert.rejects(p.call(model), /forbidden/);
  assert.equal((await a.inspect()).last_run, undefined);
  allowed = true;
  assert.equal((await p.call(model)).status, "completed");
  assert.equal((await a.inspect()).actions[0].current, "two");
  assert.equal((await p.call(compact)).status, "completed");
  const path = join(p.directory, "workspaces", a.session_id);
  renameSync(path, path + ".moved");
  const blocked = await a.inspect();
  assert.deepEqual([blocked.can_control, blocked.control_blocked], [false, "workspace_unavailable"]);
  await assert.rejects(p.call({ ...compact, request_id: "new" }), /workspace_unavailable/);
  assert.equal((await p.call(model)).type, "duplicate");
  await assert.rejects(p.call({ ...model, value: "one" }), /run_conflict/);
  await a.stop();
  assert.equal((await p.call(compact)).type, "duplicate");
  allowed = false;
  await assert.rejects(p.call(compact), /forbidden/);
  assert.deepEqual((await p.call({ action: "recent" })).conversations, []);
  assert.deepEqual((await p.runs()).map(r => r.status), ["completed", "completed"]);
});

test("控制请求换会话或值报冲突，占用中拒绝，离线与不支持的操作不能启动执行或改模型", async t => {
  const p = setup(t);
  await p.open({ allowControl: () => true, runTimeoutMs: 8000,
    instances: { model: peer("../agent/fixtures/acp-peer.ts", "application") } });
  const a = await p.create("A", "model"), b = await p.create("B", "model");
  for (const item of [a, b]) { await item.join(); await item.start(); }
  const command = { action: "control", control: "model", session_id: a.session_id, request_id: "switch", value: "two" };
  assert.equal((await p.call(command)).status, "completed");
  await assert.rejects(p.call({ ...command, session_id: b.session_id }), /run_conflict/);
  await assert.rejects(p.call({ ...command, value: "one" }), /run_conflict/);
  assert.equal((await b.inspect()).last_run, undefined);
  const unsupported = await p.call({ action: "control", session_id: b.session_id, request_id: "bad", control: "compact" });
  assert.deepEqual([unsupported.status, unsupported.code], ["failed", "unsupported"]);
  assert.equal((await b.inspect()).actions[0].current, "one");
  await a.send("in-flight", "stop");
  try {
    const info = await a.inspect();
    assert.deepEqual([info.can_control, info.control_blocked], [false, "session_busy"]);
    await assert.rejects(p.call(command), /session_busy/);
    await assert.rejects(p.call({ ...command, request_id: "other", value: "one" }), /session_busy/);
    assert.equal((await a.inspect()).last_run.status, "running");
  } finally { await p.cancel("in-flight"); }
  await until(async () => (await a.inspect()).can_control);
  assert.equal((await p.call(command)).type, "duplicate");
  assert.equal((await a.inspect()).actions[0].current, "two");
  await a.stop();
  const offline = await p.call({ ...command, request_id: "offline", value: "one" });
  assert.deepEqual([offline.status, offline.code], ["failed", "unavailable"]);
  assert.equal((await a.contact()).connected, false);
  assert.deepEqual((await p.runs()).map(r => r.status), ["completed", "failed", "cancelled", "failed"]);
});

test("受理取消后失去停止回执，重开仍不得唤醒、控制或补跑", async t => {
  const p = setup(t);
  const options = { publisher: "agent", acpIsolationVerified: true, allowControl: () => true, runTimeoutMs: 8000,
    instances: { mail: peer("fixtures/peer-acp.ts", "drop-on-cancel") } };
  await p.open(options);
  const a = await p.create("A");
  await a.join();
  await a.start();
  await a.send("first", "hold");
  assert.equal((await p.cancel("first")).requested, true);
  await until(async () => (await p.turn("first")).status === "unknown");
  await p.open(options);
  const info = await a.inspect();
  assert.deepEqual([info.state, info.can_control, info.control_blocked], ["unknown", false, "session_uncertain"]);
  assert.equal((await a.contact()).can_wake, false);
  const op = { action: "control", control: "compact", session_id: a.session_id, request_id: "blocked" };
  await assert.rejects(p.call(op), /session_uncertain/);
  const result = await a.send("second", "echo", { wake: true });
  assert.deepEqual([result.status, result.notice], ["stored_only", "session_uncertain"]);
  assert.deepEqual((await p.runs()).map(r => r.released_at), [null]);
});

for (const publisher of ["host","agent"] as const) {
  test(publisher + " · 待机普通发送自动准备，单独查看与旧请求不唤醒", async t => {
    const p = setup(t);
    await p.open({publisher,acpIsolationVerified:true});
    const a = await p.create("A"), b = await p.create("B");
    await a.join(); await b.join();
    for (const target of [a.target,b.target,a.target]) {
      assert.deepEqual((await p.call({ action:"history",view:"session",target })).messages,[]);
    }
    assert.equal((await a.contact()).connected,false);
    const first = await a.send("normal","echo");
    assert.notEqual(first.status,"stored_only");
    await until(async () => (await p.turn("normal")).status === "replied" && (await a.contact()).can_stop);
    await a.stop();
    const row = await a.contact();
    assert.deepEqual([row.can_send,row.can_wake,row.execution_blocked,row.preparing],[true,true,null,false]);
    assert.equal((await a.send("normal","echo")).status,"replied");
    assert.equal((await a.contact()).connected,false);
    assert.equal((await b.contact()).connected,false);
    assert.deepEqual((await p.runs()).map(run=>run.session_id),[a.session_id]);
  });
}

test("待机接力仅为本次实时消息准备目标，反向执行无授权仍可回复，重复与重启不执行",async t=>{
  const p=setup(t);
  await p.open();
  const a=await p.create("A"),b=await p.create("B"),c=await p.create("C");
  for (const who of [a,b,c]) await who.join();
  const options={acpIsolationVerified:true, peerTurns:2, peerExecution:[{from:a.session_id,to:b.session_id}]};
  await p.open(options);
  await a.start();
  const send = () => a.send("round","ask B");
  await send();
  await until(async ()=>(await p.turn("round")).status==="replied");
  const activity=()=>p.call({action:"request_activity",view:"session",request_id:"round"});
  const log=await activity();
  assert.deepEqual(log.attempts.map((r:{relay:string;received:boolean;reason:string})=>[r.received,r.relay,r.reason]),
    [[true,"scheduled",null],[true,"blocked","peer_execution_denied"]]);
  assert.equal(log.attempts[0].run.session_id,b.session_id);
  assert.equal(log.attempts[1].reply_to,log.attempts[0].message_id);
  assert.equal((await c.contact()).connected,false);
  await p.open(options);
  assert.equal((await send()).status,"replied");
  assert.deepEqual(await activity(),log);
  assert.equal((await b.contact()).connected,false);
  assert.deepEqual((await p.runs()).map(r=>r.session_id),[a.session_id,b.session_id]);
});

for (const point of ["write", "subscribe", "connect"] as const) {
  test("待机准备期间撤权再授权不复用原授权 · " + point, async t => {
    const p = setup(t);
    let policy!: Parameters<RelayManagement["manage"]>[0];
    let restrict!: Parameters<ManageRestrictions>[0];
    await p.open({ acpIsolationVerified:true, manageRestrictions:set => {restrict=set;},
      relayManagement:{binding:"c".repeat(64),manage:set => {policy=set;}} });
    const a=await p.create("A"), b=await p.create("B");
    await a.join(); await b.join();
    const pair = {session_id:a.session_id,target_session_id:b.session_id};
    const permission = () => p.call({action:"permissions",...pair});
    const before = await permission();
    policy({...pair,expected:before.execution,allowed:true});
    policy({peer_turns:2,expected:{peer_turns:0,version:before.relay.version}});
    const current = await permission();
    let changed = false;
    function revoke() {
      if (changed) return;
      if (point === "write") {
        const {version,restricted}=restrict({...pair,expected:{version:current.version,restricted:false},restricted:true});
        restrict({...pair,expected:{version,restricted},restricted:false});
      } else {
        const {version}=policy({...pair,expected:current.execution,allowed:false});
        policy({...pair,expected:{version,allowed:false},allowed:true});
      }
      changed=true;
    }
    if (point === "connect") {
      const start = AgentRuntime.prototype.start;
      t.mock.method(AgentRuntime.prototype,"start",async function(this:AgentRuntime,id:string){
        if (id === b.session_id) revoke();
        return start.call(this,id);
      });
    } else observeFrames(t, frame => {
      if (frame.type === "subscribe" && frame.to === b.session_id) revoke();
    });
    await a.send("race","ask B");
    await until(async () => (await p.turn("race")).status==="replied");
    assert.ok(changed);
    const log=await p.call({ action:"request_activity",view:"session",request_id:"race" });
    const [attempt]=log.attempts;
    assert.equal(attempt.run,null);
    assert.equal(attempt.delivery,point==="write" ? "rejected":"stored");
    if(point!=="write") assert.equal(attempt.reason,"peer_execution_denied");
    const history=await p.call({action:"history",target:b.target,view:"session"});
    assert.equal(history.messages.length,point==="write" ? 0:1);
    assert.equal((await b.contact()).connected,point==="connect");
    assert.deepEqual((await p.runs()).map(row=>row.session_id),[a.session_id]);
  });
}

test("待机 · 延迟授权、重启和独立收件补收都不能追溯执行历史消息",async t=>{
  const p = setup(t);
  const options={acpIsolationVerified:true,peerTurns:2};
  await p.open(options);
  const a=await p.create("A"), b=await p.create("B");
  await a.join(); await b.join();
  await a.send("old","ask B");
  await until(async ()=>(await p.turn("old")).status==="replied");
  const old = await p.turn("old");
  assert.equal(old.notice,"peer_execution_denied");
  assert.equal((await b.contact()).connected,false);
  const full=async()=>(await p.call({action:"history",view:"session",target:b.target})).messages;
  const [prior] = await full();
  await p.open({...options,peerExecution:"all"});
  assert.deepEqual(await a.send("old","ask B"),old);
  await a.send("fresh","ask B");
  await until(async ()=>(await p.turn("fresh")).status==="replied");
  const messages = await full();
  assert.equal(messages.length,3);
  assert.equal(messages[0].id,prior.id);
  assert.equal(messages[2].reply_to,messages[1].id);
  const runs = await p.runs();
  assert.equal(runs.filter(row=>row.session_id===b.session_id).length,1);
});
