import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { WebSocket } from "ws";
import { AgentRuntime } from "../agent/runtime.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { migrateProduct } from "../tools/migrate-product.ts";
import { key, ProductStore } from "./store.ts";

const instances = { local: { adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] } };

async function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "p06-"));
  const { call } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive: true, force: true }); });
  async function open(options: Partial<Parameters<typeof serveProduct>[0]> = {}) {
    await stop?.();
    stop = await serveProduct({ directory, instances, ...options });
  }
  await open();
  async function create(title: string, instance_id = "local") {
    const { session_id, contact_id } = await call({ action: "create", instance_id, title, request_id: title });
    const target = { contact_id };
    await call({ action: "join", session_id });
    await call({ action: "start", session_id });
    return {
      session_id, target,
      send: (request_id: string, content: string, flags: object = {}) =>
        call({ action: "send", request_id, target, content, ...flags }),
      pending: (page: object = {}) => call({ action: "pending_requests", session_id, ...page }),
      recover: (request_id: string, operation = "check", content?: string) =>
        call({ action: "recover_request", session_id, request_id, operation, content }),
      inspect: () => call({ action: "inspect", session_id }),
      history: async () => (await call({ action: "history", target })).messages,
    };
  }
  const turn = (request_id: string) => call({ action: "turn", request_id });
  const activity = (request_id: string) => call({ action: "request_activity", request_id, view: "session" });
  async function audit() {
    await stop?.();
    const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
    try { return db.prepare("SELECT run_id, session_id, status, released_at FROM runs ORDER BY rowid").all(); }
    finally { db.close(); }
  }
  return { directory, call, open, create, turn, activity, audit, close: () => stop!() };
}

async function until(check: () => Promise<boolean>) {
  const signal = AbortSignal.timeout(10000);
  while (!await check()) await setTimeout(20, undefined, { signal });
}

// Faults stay at the transport boundary. The product must perform all
// authorization, reconciliation, resubmission and model dispatch itself.
type Frame = { type: string; id: string; requestId: string; reply_to?: string; message?: { id: string; reply_to: string | null } };
function intercept(t: TestContext, fault: (frame: Frame) => "before" | "after" | Promise<void> | undefined) {
  const transmit = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    const mode = fault(frame);
    if (mode instanceof Promise) { void mode.then(() => Reflect.apply(transmit, this, args)); return; }
    if (mode === "before") throw new Error("unconfirmed");
    if (mode === "after") args[0] = JSON.stringify({ type: "error", requestId: frame.requestId, code: "unconfirmed" });
    return Reflect.apply(transmit, this, args);
  });
}

test("原消息尚未保存时按可见会话找回请求，分页核对、隐藏、原文重交及并发去重", async t => {
  const p = await setup(t), a = await p.create("A"), b = await p.create("B");
  let block = true;
  intercept(t, f => block && f.type === "send" ? "before" : undefined);
  await a.send("first", "earlier");
  await b.send("hidden", "private");
  const initial = await a.send("next", "exact body");
  assert.deepEqual([initial.status, initial.stored], ["unconfirmed", false]);
  assert.deepEqual(await a.history(), []);
  assert.deepEqual((await p.call({ action: "recent" })).conversations, []);
  block = false;
  const other = productClient(p.directory);
  const page = await other.call({ action: "pending_requests", session_id: a.session_id, limit: 1 });
  assert.equal(page.requests.length, 1);
  assert.deepEqual(page.requests[0], { turn: initial, intent: {
    wake: false, queue: true, read_workspace: false, delivery_only: false }, retry: "send", blocked: null });
  assert.doesNotMatch(JSON.stringify(page), /exact body|hidden|private|fingerprint|run_id/);
  await assert.rejects(b.pending({ cursor: page.next_cursor }), /invalid_cursor/);
  await assert.rejects(a.pending({ owner: "other" }), /invalid_request/);
  await assert.rejects(a.recover("next", "send"), /invalid_request/);
  await assert.rejects(a.recover("next", "check", "bogus"), /invalid_request/);
  await assert.rejects(a.recover("next", "send", "exact body "), /id_conflict/);
  await assert.rejects(b.recover("next", "send", "exact body"), /not_found/);
  await assert.rejects(other.call({ action: "recover_request", session_id: a.session_id, operation: "send",
    request_id: "next", content: "exact body", wake: true }), /invalid_request/);
  assert.deepEqual((await a.recover("next")).turn, initial);
  assert.deepEqual((await a.recover("next", "reply")).turn, initial);
  assert.equal((await a.inspect()).last_run, undefined);
  await p.open({ sessions: [a.session_id] });
  await assert.rejects(b.pending(), /not_found/);
  await assert.rejects(b.recover("hidden"), /not_found/);
  await assert.rejects(b.recover("hidden", "send", "private"), /not_found/);
  for (const request of ["hidden", "absent"]) {
    await assert.rejects(a.recover(request), /not_found/);
    await assert.rejects(p.turn(request), /not_found/);
  }
  assert.equal((await a.recover("next")).blocked, "offline");
  for (const flags of [{ wake: true }, { queue: false }, { read_workspace: true }, { delivery_only: true }]) {
    await assert.rejects(a.send("next", "exact body", flags), /id_conflict/);
  }
  await assert.rejects(a.send("next", "exact body"), /offline/);
  assert.equal((await a.inspect()).state, "offline");
  await p.call({ action: "start", session_id: a.session_id });
  const replies = await Promise.all([a.recover("next", "send", "exact body"),
    a.recover("next", "send", "exact body"), a.send("next", "exact body")]);
  assert.ok(replies.every(row => (row.turn ?? row).message_id === initial.message_id));
  await until(async () => (await p.turn("next")).status === "replied");
  const end = await a.recover("next", "send", "exact body");
  assert.equal(end.retry, null);
  assert.deepEqual(await a.send("next", "exact body", { wake: true }), end.turn);
  const history = await a.history();
  assert.deepEqual(history.map((m: { id: string }) => m.id), [initial.message_id, end.turn.reply_id]);
  assert.equal(history[1].reply_to, initial.message_id);
  const older = await a.pending({ cursor: page.next_cursor });
  assert.equal(older.requests[0].turn.request_id, "first");
  assert.equal(older.next_cursor, null);
  assert.equal((await p.audit()).length, 1);
});

test("仅保存按去程授权，撤权、重启、回执丢失和重复提交均不能发起执行", async t=>{
  const p=await setup(t), a=await p.create("A");
  const base={replySessions:[]};
  await p.open(base);
  for(const flags of [{wake:true},{queue:true},{read_workspace:true}]){
    await assert.rejects(a.send("blocked","payload",{delivery_only:true,...flags}),/invalid_request/);
  }
  await assert.rejects(a.send("regular","payload"),/forbidden/);
  let lost=true;
  intercept(t, f=>lost && f.type==="send"?"before":undefined);
  const send=()=>a.send("note","payload",{delivery_only:true});
  const first=await send();
  assert.equal(first.status,"unconfirmed");
  lost=false;
  await p.open({...base,communication:{rules:[]}});
  await assert.rejects(a.recover("note","send","payload"),/forbidden/);
  assert.deepEqual(await a.history(),[]);
  await p.open(base);
  assert.equal((await a.recover("note")).retry,"send");
  const retry=await a.recover("note","send","payload");
  assert.deepEqual([retry.turn.status,retry.turn.message_id],["stored_only",first.message_id]);
  assert.deepEqual(await send(),retry.turn);
  assert.equal((await a.history()).length,1);
  assert.equal((await a.inspect()).state,"offline");
  await p.open(base);
  assert.deepEqual(await send(),retry.turn);
  assert.deepEqual(await p.audit(),[]);
});

for(const online of [false,true]) test(`提示变化不改变未确认请求的执行范围 · ${online?"可执行":"仅保存"}`,async t=>{
  const p=await setup(t),a=await p.create("A");
  const config={publisher:"agent",acpIsolationVerified:true};
  const start=()=>p.call({action:"start",session_id:a.session_id});
  await p.open(config);
  if(online)await start();
  let drop=true;
  intercept(t, f=>drop && f.type==="send"?"before":undefined);
  assert.equal((await a.send("lost","hello",{wake:false})).status,"unconfirmed");
  drop=false;
  await p.close();
  const db=new DatabaseSync(join(p.directory,"product.sqlite3"));
  try { db.prepare("UPDATE turns SET notice=? WHERE request_id='lost'").run(online?"offline":null); }
  finally { db.close(); }
  await p.open(config);
  await start();
  const retry=await a.recover("lost","send","hello");
  assert.equal(retry.turn.stored,true);
  if(online){
    await until(async()=>(await p.turn("lost")).status==="completed");
    assert.equal((await p.turn("lost")).notice,null);
  } else assert.equal(retry.turn.status,"stored_only");
  assert.equal((await p.audit()).length,online?1:0);
});

test("重交时从可执行收紧到仅保存，再丢回执、重启、上线也不会升级",async t=>{
  const p=await setup(t),a=await p.create("A");
  const config={publisher:"agent",acpIsolationVerified:true};
  await p.open(config);
  await p.call({action:"start",session_id:a.session_id});
  let lost=true;
  intercept(t, f=>lost && f.type==="send"?"before":undefined);
  const initial=await a.send("twice","body");
  assert.equal(initial.status,"unconfirmed");
  await p.open(config);
  const second=await a.recover("twice","send","body");
  assert.equal(second.turn.status,"unconfirmed");
  assert.equal(second.storage_only,true);
  assert.equal(second.intent.delivery_only,false);
  lost=false;
  await p.open(config);
  await p.call({action:"start",session_id:a.session_id});
  const confirmed=await a.send("twice","body",{wake:true});
  assert.deepEqual([confirmed.status,confirmed.message_id],["stored_only",initial.message_id]);
  assert.equal((await a.history()).length,1);
  assert.deepEqual(await p.audit(),[]);
});

test("未记录实际执行范围的自主请求只核对，明确选择仅保存的原始记录可安全重交",async t=>{
  const p=await setup(t),a=await p.create("A");
  const config={publisher:"agent",acpIsolationVerified:true};
  await p.open(config);
  let drop=true;
  intercept(t,f=>drop && f.type==="send"?"before":undefined);
  for (const id of ["auto","note"]) assert.equal((await a.send(id,"x",{delivery_only:id==="note"})).status,"unconfirmed");
  drop=false;
  await p.close();
  const db=new DatabaseSync(join(p.directory,"product.sqlite3"));
  try {
    for (const row of db.prepare("SELECT * FROM turns").all()) {
      const flags={queue:row.request_id==="auto",wake:false,read_workspace:false,delivery_only:row.request_id==="note"};
      const tag=key("send-intent",String(row.message_id),String(row.fingerprint),"agent",JSON.stringify(flags));
      db.prepare("UPDATE turns SET intent=?, notice=NULL WHERE request_id=?").run(JSON.stringify([flags,tag]),row.request_id);
    }
  } finally { db.close(); }
  await p.open(config);
  await p.call({action:"start",session_id:a.session_id});
  assert.equal((await a.recover("auto")).blocked,"intent_unavailable");
  await assert.rejects(a.send("auto","x"),/intent_unavailable/);
  assert.equal((await a.send("note","x")).status,"stored_only");
  assert.equal((await a.history()).length,1);
  assert.deepEqual(await p.audit(),[]);
});

test("重交沿用原唤醒意图，发布方式变化、撤权和目录失效均不可升级", async t => {
  const p = await setup(t), a = await p.create("A");
  let block = true;
  intercept(t, f => block && f.type === "send" ? "before" : undefined);
  const original = await a.send("wake", "again", { wake: true, queue: false });
  block = false;
  await assert.rejects(a.send("wake", "again", { wake: false }), /id_conflict/);
  await assert.rejects(a.send("wake", "again", { queue: true }), /id_conflict/);
  await assert.rejects(a.send("wake", "again", { delivery_only: true }), /id_conflict/);
  const submit = () => a.recover("wake", "send", "again");
  for (const [options, reason] of [
    [{ publisher: "agent", acpIsolationVerified: true }, "publisher_changed"],
    [{ replySessions: [] }, "forbidden"], [{ communication: { rules: [] } }, "forbidden"],
  ] satisfies [Parameters<typeof p.open>[0], string][]) {
    await p.open(options);
    const view = await a.recover("wake");
    assert.deepEqual([view.intent.wake, view.retry, view.blocked], [true, null, reason]);
    await assert.rejects(submit(), new RegExp(reason));
    assert.equal((await a.inspect()).state, "offline");
    assert.deepEqual(await a.history(), []);
  }
  await p.open();
  const path = join(p.directory, "workspaces", a.session_id);
  renameSync(path, path + ".away");
  assert.equal((await a.recover("wake")).blocked, "workspace_unavailable");
  await assert.rejects(submit(), /workspace_unavailable/);
  assert.deepEqual(await a.history(), []);
  renameSync(path + ".away", path);
  assert.equal((await submit()).turn.message_id, original.message_id);
  await until(async () => (await p.turn("wake")).status === "replied");
  assert.deepEqual((await p.audit()).map(r => r.status), ["completed"]);
});

test("网关已保存原消息，发送回执和当次回读同时丢失。核对和两种重交均不发起执行", async t => {
  const p = await setup(t), a = await p.create("A");
  let loseRead = false, sent = 0;
  intercept(t, f => {
    if (f.type === "send") sent++;
    if (f.type === "stored") { loseRead = true; return "after"; }
    if (f.type === "read" && loseRead) { loseRead = false; return "before"; }
  });
  for (const mode of ["check", "send", "repeat-send"]) {
    const ack = await a.send(mode, "lost");
    assert.equal(ack.status, "unconfirmed");
    const result = mode === "repeat-send" ? await a.send(mode, "lost") :
      (await a.recover(mode, mode, mode === "send" ? "lost" : undefined)).turn;
    assert.deepEqual([result.stored, result.status, result.error, result.message_id],
      [true, "failed", "not_started", ack.message_id]);
    assert.equal((await p.activity(mode)).root_run, null);
    assert.equal((await a.recover(mode, "send", "lost")).retry, null);
  }
  assert.equal(sent, 3);
  assert.deepEqual((await a.history()).map((m: { seq: number }) => m.seq), [1, 2, 3]);
  assert.deepEqual((await a.pending()).requests, []);
  assert.deepEqual(await p.audit(), []);
});

for (const stage of ["before", "after"] as const) {
  const interruption = stage === "before" ? "代答发布前中断" : "代答保存后丢失回执";
  test(interruption + "，核对或补交同一正式回复，原执行始终只有一次", async t => {
    const p = await setup(t), a = await p.create("A");
    let block = true;
    const attempts: string[] = [];
    intercept(t, f => {
      if (f.type === "send" && f.reply_to) {
        attempts.push(f.id);
        if (block && stage === "before") return stage;
      }
      if (block && stage === "after" && f.type === "stored" && f.message?.reply_to) return stage;
    });
    const ack = await a.send("host", "exact answer");
    await until(async () => (await a.pending()).requests[0]?.retry === "reply");
    assert.equal(attempts.length, 2);
    block = false;
    const before = (await p.activity("host")).root_run;
    assert.equal(before.status, "completed");
    await p.call({ action: "stop", session_id: a.session_id });
    const checked = await a.recover("host");
    assert.equal(attempts.length, 2);
    assert.equal(checked.turn.status, stage === "before" ? "reply_pending" : "replied");
    await assert.rejects(a.recover("host", "reply", "replacement"), /invalid_request/);
    await Promise.all([a.recover("host", "reply"), a.recover("host", "reply")]);
    await until(async () => (await p.turn("host")).status === "replied");
    const final = await p.turn("host");
    assert.equal((await a.recover("host", "reply")).turn.reply_id, final.reply_id);
    assert.deepEqual(attempts, Array(stage === "before" ? 3 : 2).fill(final.reply_id));
    assert.equal((await a.inspect()).state, "offline");
    assert.deepEqual((await p.activity("host")).root_run, before);
    const history = await a.history();
    assert.equal(history.length, 2);
    assert.deepEqual([history[1].id, history[1].reply_to, history[1].content, history[1].seq],
      [final.reply_id, ack.message_id, "exact answer", ack.seq + 1]);
    assert.deepEqual((await p.audit()).map(r => r.run_id), [before.run_id]);
  });
}

test("旧库和损坏意图仅能核对。原请求指纹不足以证明发送意图", async t => {
  const p = await setup(t), a = await p.create("A");
  intercept(t, f => f.type === "send" ? "before" : undefined);
  const initial = await a.send("no-flags", "original");
  for (const sql of ["UPDATE turns SET intent = replace(intent, 'false', 'true')", "ALTER TABLE turns DROP COLUMN intent"]) {
    await p.close();
    const db = new DatabaseSync(join(p.directory, "product.sqlite3"));
    try { db.exec(sql); } finally { db.close(); }
    if (sql.startsWith("ALTER")) {
      await assert.rejects(p.open(), /unsupported_schema/);
      assert.deepEqual(migrateProduct(p.directory, false), ["turns.intent"]);
      migrateProduct(p.directory, true);
      assert.deepEqual(migrateProduct(p.directory, false), []);
    }
    await p.open();
    const entry = await a.recover("no-flags");
    assert.deepEqual([entry.intent, entry.retry, entry.blocked], [null, null, "intent_unavailable"]);
    assert.equal(entry.turn.message_id, initial.message_id);
    await assert.rejects(a.recover("no-flags", "send", "original"), /intent_unavailable/);
    assert.deepEqual(await a.history(), []);
  }
  assert.deepEqual(await p.audit(), []);
});

test("代答待补交时原执行记录缺失，重开和显式补交都不能投递或重跑", async t => {
  const p = await setup(t), a = await p.create("A");
  let writes = 0;
  intercept(t, f => {
    if (f.type === "send" && f.reply_to) { writes++; return "before"; }
  });
  const ack = await a.send("orphaned", "original");
  await until(async () => (await a.pending()).requests[0]?.retry === "reply");
  await p.close();
  const db = new DatabaseSync(join(p.directory, "runtime.sqlite3"));
  try { db.exec("UPDATE runs SET run_id='unrelated'"); }
  finally { db.close(); }
  await p.open();
  const checked = await a.recover("orphaned");
  assert.deepEqual([checked.turn.message_id, checked.turn.status, checked.retry, checked.blocked],
    [ack.message_id, "reply_pending", null, "run_missing"]);
  await assert.rejects(a.recover("orphaned", "reply"), /run_missing/);
  assert.equal(writes, 2);
  assert.equal((await a.history()).length, 1);
  assert.deepEqual((await p.audit()).map(r => r.run_id), ["unrelated"]);
});

test("代答生成后撤权，重开、旧发送入口和补交均不能越权投递。活动库不可用仍可读回执", async t => {
  const p = await setup(t), a = await p.create("A");
  let writes = 0;
  intercept(t, f => {
    if (f.type === "send" && f.reply_to) { writes++; return "before"; }
  });
  const ack = await a.send("revoked", "original");
  await until(async () => (await a.pending()).requests[0]?.retry === "reply");
  await p.close();
  const activity = join(p.directory, "activity.sqlite3");
  renameSync(activity, activity + ".saved");
  mkdirSync(activity);
  await p.open({ replySessions: [] });
  assert.equal((await p.activity("revoked")).state, "unavailable");
  const checked = await a.recover("revoked");
  assert.deepEqual([checked.turn.message_id, checked.turn.status, checked.retry, checked.blocked],
    [ack.message_id, "reply_pending", null, "forbidden"]);
  await assert.rejects(a.recover("revoked", "reply"), /forbidden/);
  await assert.rejects(a.send("revoked", "original"), /forbidden/);
  assert.equal(writes, 2);
  assert.equal((await a.history()).length, 1);
  assert.deepEqual((await p.audit()).map(r => r.status), ["completed"]);
});

test("根执行已结束时取消接力，区分仍运行、未核实占用和独立会话。重开不释放也不重跑", async t => {
  const p = await setup(t);
  const gate = join(p.directory, "unacknowledged");
  const options = { peerExecution:"all", peerTurns: 2, acpIsolationVerified: true, runTimeoutMs: 15000, instances: {
    author: { ...instances.local, args: [join(import.meta.dirname, "fixtures/peer-acp.ts"), "participant"] },
    worker: { ...instances.local, args: [join(import.meta.dirname, "fixtures/interaction-controls.ts"), gate] },
  } };
  await p.open(options);
  const a = await p.create("A", "author"), b = await p.create("B", "worker"), c = await p.create("C", "author");
  await a.send("relay", "ask B");
  await until(async () => (await a.inspect()).state === "idle" && (await b.inspect()).state === "running");
  assert.equal((await p.call({ action: "cancel", request_id: "relay" })).requested, true);
  await until(async () => existsSync(gate + ".requested"));
  const live = await p.activity("relay");
  const { run_id } = live.attempts[0].run;
  assert.equal(live.root_run.status, "completed");
  assert.ok(live.root_run.released_at);
  assert.deepEqual([live.attempts[0].run.status, live.attempts[0].run.released_at], ["running", null]);
  assert.equal((await a.recover("relay")).retry, null);
  await c.send("independent", "own");
  await until(async () => (await p.turn("independent")).status === "replied");
  await until(async () => (await b.inspect()).state === "unknown");
  await p.open(options);
  const after = await p.activity("relay");
  assert.deepEqual(after.root_run, live.root_run);
  const peer = after.attempts[0].run;
  assert.deepEqual([peer.session_id, peer.run_id, peer.status, peer.released_at], [b.session_id, run_id, "unknown", null]);
  const evidence = { session_id: b.session_id, run_id, verified_stopped: true, evidence: "unverified" };
  await assert.rejects(p.call({ action: "confirm_stopped", ...evidence }), /forbidden/);
  await assert.rejects(p.call({ action: "recover_request", ...evidence, operation: "check", request_id: "relay" }),
    /invalid_request/);
  assert.equal((await b.inspect()).last_run.released_at, null);
  assert.equal((await a.recover("relay", "send", "ask B")).turn.status, "unknown");
  await p.open({ ...options, sessions: [a.session_id, c.session_id] });
  assert.deepEqual((await p.activity("relay")).attempts, []);
  await assert.rejects(b.pending(), /not_found/);
  assert.deepEqual((await p.audit()).map(row => row.status), ["completed", "unknown", "completed"]);
});

for (const operation of ["send", "reply"] as const) {
  test("同号重交之间插入核对，失败时只产生一批写入 · " + operation, async t => {
    const p = await setup(t), a = await p.create("A");
    const gate = Promise.withResolvers<void>();
    let pause = false, waiting = false;
    const attempts: string[] = [];
    intercept(t, f => {
      if (f.type === "send" && !!f.reply_to === (operation === "reply")) {
        attempts.push(f.id);
        return "before";
      }
      if (pause && !waiting && f.type === "read" && f.id) { waiting = true; return gate.promise; }
    });
    await a.send("repeat", "original");
    await until(async () => (await a.pending()).requests[0]?.retry === operation);
    const batch = attempts.splice(0);
    // Host publication already retries once on a lost acknowledgment.
    assert.equal(batch.length, operation === "send" ? 1 : 2);
    const submit = () => a.recover("repeat", operation, operation === "send" ? "original" : undefined);
    pause = true;
    const first = submit();
    await until(async () => waiting);
    const check = a.recover("repeat");
    await p.turn("repeat");
    const duplicate = submit();
    try { await p.turn("repeat"); } finally { gate.resolve(); }
    const results = await Promise.all([first, check, duplicate]);
    assert.ok(results.every(r => r.turn.status === (operation === "send" ? "unconfirmed" : "reply_pending")));
    assert.deepEqual(attempts, batch);
    // After the batch has settled a later explicit retry must be independent.
    await submit();
    assert.deepEqual(attempts, [...batch, ...batch]);
    assert.equal((await p.audit()).length, operation === "send" ? 0 : 1);
  });

  test("核对未返回时显式重交不能丢失 · " + operation, async t => {
    const p = await setup(t), a = await p.create("A");
    const gate = Promise.withResolvers<void>();
    let block = true, waiting = false;
    intercept(t, f => {
      if (block && f.type === "send" && !!f.reply_to === (operation === "reply")) return "before";
      if (!block && !waiting && f.type === "read" && f.id) { waiting = true; return gate.promise; }
    });
    await a.send("overlap", "original");
    await until(async () => (await a.pending()).requests[0]?.retry === operation);
    block = false;
    const check = a.recover("overlap");
    await until(async () => waiting);
    const submit = a.recover("overlap", operation, operation === "send" ? "original" : undefined);
    await p.turn("overlap");
    const afterSubmit = a.recover("overlap");
    try { await p.turn("overlap"); } finally { gate.resolve(); }
    await check;
    const result = await submit;
    assert.ok(result.turn.stored && result.turn.status !== "unconfirmed");
    assert.equal((await afterSubmit).turn.stored, true); // Must not join the earlier check ahead of the write.
    await until(async () => (await p.turn("overlap")).status === "replied");
    assert.equal((await a.history()).length, 2);
    assert.equal((await p.audit()).length, 1);
  });
}

for (const reason of ["session_busy", "publisher_changed"]) {
  test("只有核对在途时，原发送入口仍按同号返回原回执 · " + reason, async t => {
    const p = await setup(t), a = await p.create("A");
    const gate = Promise.withResolvers<void>();
    let drop = true, pause = false, waiting = false;
    intercept(t, f => {
      if (drop && f.type === "send") return "before";
      if (pause && !waiting && f.type === "read" && f.id) { waiting = true; return gate.promise; }
    });
    const send = () => a.send("original", "body");
    assert.equal((await send()).status, "unconfirmed");
    drop = false;
    if (reason === "publisher_changed") await p.open({ publisher: "agent", acpIsolationVerified: true });
    else await a.send("busy", "stop");
    try {
      const prior = await p.turn("original");
      assert.deepEqual(await send(), prior);
      pause = true;
      const check = a.recover("original");
      await until(async () => waiting);
      const results = Promise.all([check, send()]);
      try { await p.turn("original"); } finally { gate.resolve(); }
      const [checked, retried] = await results;
      assert.equal(checked.blocked, reason);
      assert.deepEqual(retried, prior);
    } finally {
      if (reason === "session_busy") await p.call({ action: "cancel", request_id: "busy" });
    }
    assert.equal((await p.audit()).length, reason === "session_busy" ? 1 : 0);
  });
}

test("同号重交被拒绝时并发核对不继承写操作的异常", async t => {
  const p = await setup(t), a = await p.create("A");
  const gate = Promise.withResolvers<void>();
  let blocked = true, waiting = false;
  intercept(t, f => {
    if (f.type === "send") return "before";
    if (!blocked && !waiting && f.type === "read" && f.id) { waiting = true; return gate.promise; }
  });
  await a.send("denied", "original");
  await p.open({ replySessions: [] });
  blocked = false;
  const submit = a.recover("denied", "send", "original");
  await until(async () => waiting);
  const checked = a.recover("denied");
  const results = Promise.allSettled([submit, checked]);
  try { await p.turn("denied"); } finally { gate.resolve(); }
  const [write, read] = await results;
  assert.equal(write.status, "rejected");
  assert.equal(read.status, "fulfilled");
  assert.equal(read.value.blocked, "forbidden");
  assert.deepEqual(await p.audit(), []);
});

test("同会话忙时仍核对早先已保存的回复，缺失回复的补交必须明确拒绝", async t => {
  const p = await setup(t), a = await p.create("A");
  let committed = false;
  intercept(t, f => {
    if (!committed && f.type === "send" && f.reply_to) return "before";
    if (committed && f.type === "stored" && f.message?.reply_to) return "after";
  });
  await a.send("absent", "one");
  await until(async () => (await a.pending()).requests[0]?.retry === "reply");
  committed = true;
  await a.send("saved", "two");
  await until(async () => (await a.pending()).requests[0]?.turn.request_id === "saved" &&
    (await a.pending()).requests[0]?.retry === "reply");
  await a.send("active", "stop");
  try {
    await until(async () => (await a.inspect()).state === "running");
    assert.equal((await a.recover("saved")).turn.status, "replied");
    await assert.rejects(a.recover("absent", "reply"), /session_busy/);
    assert.equal((await a.recover("absent")).blocked, "session_busy");
  } finally { await p.call({ action: "cancel", request_id: "active" }); }
  assert.equal((await p.audit()).length, 3);
});

test("重开时收件补齐了回复确认，稍后失败的核对不得把终态覆盖回待发布", async t => {
  const p = await setup(t), a = await p.create("A");
  let restoring = false, request = "", injected = false;
  let release: (() => void) | undefined;
  const transmit = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    if (frame.type === "message" && frame.message.reply_to) {
      if (restoring) release = () => Reflect.apply(transmit, this, args);
      return;
    }
    if (release && frame.type === "read" && frame.id) {
      request = frame.requestId;
      release();
      release = undefined;
    }
    if (request && frame.type === "history" && frame.requestId === request) {
      injected = true;
      args[0] = JSON.stringify({ type: "error", requestId: request, code: "unconfirmed" });
    }
    return Reflect.apply(transmit, this, args);
  });
  await a.send("overlap", "original");
  await until(async () => (await a.pending()).requests[0]?.blocked === "delivery_unconfirmed");
  restoring = true;
  await p.open();
  assert.ok(injected);
  assert.equal((await p.turn("overlap")).status, "replied");
  assert.equal((await a.history()).length, 2);
  assert.equal((await p.audit()).length, 1);
});

test("在线核对原消息遇到一次查询故障，能够再次核对，不能重跑", async t => {
  const p = await setup(t), a = await p.create("A");
  let loseRead = false;
  intercept(t, f => {
    if (f.type === "stored") { loseRead = true; return "after"; }
    if (f.type === "read" && loseRead) { loseRead = false; return "before"; }
  });
  assert.equal((await a.send("lookup", "original")).status, "unconfirmed");
  t.mock.method(AgentRuntime.prototype, "inspect", () => { throw new Error("temporary read failure"); }, {times:1});
  await assert.rejects(a.recover("lookup"), /unavailable/);
  assert.equal((await a.pending()).requests.length, 1);
  const { turn } = await a.recover("lookup");
  assert.deepEqual([turn.stored, turn.status, turn.error], [true, "failed", "not_started"]);
  assert.equal((await a.history()).length, 1);
  assert.deepEqual(await p.audit(), []);
});

test("恢复时单次执行查询失效，保留未知结果，不影响其他会话核对与后续工作", async t => {
  const p = await setup(t), a = await p.create("A"), b = await p.create("B");
  let loseRead = false, drop = true;
  intercept(t, f => {
    if (drop && f.type === "stored") { loseRead = true; return "after"; }
    if (f.type === "read" && loseRead) { loseRead = false; return "before"; }
  });
  assert.equal((await a.send("uncertain", "one")).status, "unconfirmed");
  assert.equal((await b.send("unrelated", "two")).status, "unconfirmed");
  drop = false;
  await p.close();
  const db = new DatabaseSync(join(p.directory, "product.sqlite3"), { readOnly:true });
  let run: unknown;
  try { run = db.prepare("SELECT run_id FROM turns WHERE request_id=?").get("uncertain")?.run_id; }
  finally { db.close(); }
  const inspect = AgentRuntime.prototype.inspect;
  let faults = 0;
  t.mock.method(AgentRuntime.prototype, "inspect", function(this: AgentRuntime, id: string) {
    if (id === run && faults === 0) {
      faults++;
      throw new Error("temporary read failure");
    }
    return inspect.call(this, id);
  });
  await p.open();
  assert.equal(faults, 1);
  const first = await p.turn("uncertain"), second = await p.turn("unrelated");
  assert.deepEqual([first.stored, first.status, first.error], [true, "unknown", "unavailable"]);
  assert.deepEqual([second.stored, second.status, second.error], [true, "failed", "not_started"]);
  assert.equal((await a.recover("uncertain", "send", "one")).turn.status, "unknown");
  await b.send("fresh", "new", { wake:true });
  await until(async () => (await p.turn("fresh")).status === "replied");
  assert.deepEqual((await p.audit()).map(row => row.session_id), [b.session_id]);
});

test("单条未确认请求与网关原消息冲突不会阻断其他会话恢复", async t => {
  const p = await setup(t), a = await p.create("A"), b = await p.create("B");
  await a.send("conflict", "original");
  await until(async () => (await p.turn("conflict")).status === "replied");
  await p.close();
  const db = new DatabaseSync(join(p.directory, "product.sqlite3"));
  try { db.exec("UPDATE turns SET status='unconfirmed',seq=NULL,created_at=NULL,fingerprint='mismatch'"); }
  finally { db.close(); }
  await p.open();
  const prior = await p.turn("conflict");
  assert.deepEqual([prior.status, prior.error], ["failed", "id_conflict"]);
  await b.send("independent", "new", { wake: true });
  await until(async () => (await p.turn("independent")).status === "replied");
  assert.deepEqual((await p.audit()).map(r => r.session_id), [a.session_id, b.session_id]);
});

test("相同编号指向另一会话时，可见正式消息不得附上隐藏回执", async t => {
  const p = await setup(t), a = await p.create("A"), b = await p.create("B");
  const ack = await a.send("hidden-request", "original");
  await until(async () => (await p.turn("hidden-request")).status === "replied");
  await p.close();
  const db = new DatabaseSync(join(p.directory, "product.sqlite3"));
  try { db.prepare("UPDATE turns SET peer=? WHERE message_id=?").run(b.session_id, ack.message_id); }
  finally { db.close(); }
  await p.open({ sessions: [a.session_id] });
  await assert.rejects(b.recover("hidden-request"), /not_found/);
  await assert.rejects(a.recover("hidden-request"), /not_found/);
  for (const view of [undefined, "session"]) {
    const { messages } = await p.call({ action: "history", target: a.target, view });
    assert.equal(messages[0].id, ack.message_id);
    assert.equal(messages[0].turn, undefined);
    assert.doesNotMatch(JSON.stringify(messages), /hidden-request/);
  }
});

test("未确认的目录读取授权被撤，省略选项和显式取消读取均不得执行", async t => {
  const p = await setup(t), a = await p.create("A");
  await p.close();
  // Simulate an interrupted prior submission whose workspace is no longer authorized.
  const store = new ProductStore(join(p.directory, "product.sqlite3"));
  try {
    store.begin("read", a.session_id, "review", "host", null,
      { read_workspace: true, wake: true, queue: false, delivery_only: false });
  } finally { store.close(); }
  await p.open();
  assert.equal((await a.recover("read")).blocked, "forbidden");
  await assert.rejects(a.send("read", "review", { read_workspace: false }), /id_conflict/);
  await assert.rejects(a.send("read", "review"), /forbidden/);
  assert.equal((await a.inspect()).state, "offline");
  assert.deepEqual(await p.audit(), []);
});
