import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { watch } from "node:fs/promises";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { test, type TestContext } from "node:test";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { launchHost } from "../application/daemon-fixture.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { startProduct } from "./service.ts";

const driver = (path: string, mode: string, agent = "fixture") =>
  ({ adapter: "acp" as const, agent, command: process.execPath, args: [join(import.meta.dirname, path), mode] });
const instances = {
  peer: driver("fixtures/peer-acp.ts", "participant"),
  std: driver("../agent/fixtures/acp-peer.ts", "application"),
  pool: driver("fixtures/peer-acp.ts", "pool", "codex"),
};
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ops-"));
  const options = { directory, instances };
  const { call, events } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive: true, force: true }); });
  async function open(extra: Partial<Parameters<typeof serveProduct>[0]> = {}) {
    await stop?.();
    stop = await serveProduct({ ...options, ...extra });
  }
  async function create(title: string, instance_id = "peer") {
    const { session_id, contact_id } = await call({ action: "create", instance_id, title, request_id: title });
    await call({ action: "join", session_id });
    const info = await call({ action: "start", session_id });
    return { session_id, target: { contact_id }, info };
  }
  async function finish(request_id: string, send: object) {
    for await (const event of events({ signal: AbortSignal.timeout(15000) })) {
      if (event.type === "ready") {
        const receipt = await call(send);
        if (receipt.status === "replied") return receipt;
      }
      if (event.type === "turn" && event.turn.request_id === request_id) {
        if (event.turn.error) assert.fail(event.turn.error);
        if (event.turn.status === "replied") return event.turn;
      }
    }
    assert.fail("disconnected");
  }
  async function ask(target: object, request_id: string, content: string) {
    await finish(request_id, { action: "send", target, content, request_id });
    return (await call({ action: "history", target })).messages.at(-1).content;
  }
  function rows(db: string, sql: string) {
    const file = new DatabaseSync(join(directory, db + ".sqlite3"), { readOnly: true });
    try { return file.prepare(sql).all(); } finally { file.close(); }
  }
  return { ...options, open, close: () => stop!(), create, ask, call, events, finish, rows };
}

test("启动配置编号相同仍核对已登记的品牌，启动失败保留原会话历史和执行编号", async t => {
  const p = setup(t);
  await p.open();
  const { session_id, target } = await p.create("A", "std");
  const request_id = "question";
  assert.equal(await p.ask(target, request_id, "hello"), "hello");
  const inspect = () => p.call({ action: "inspect", session_id });
  const { last_run } = await inspect();
  assert.equal(last_run.status, "completed");
  assert.ok(last_run.run_id && last_run.run_id !== request_id);

  await p.open({ instances: { std: { ...instances.std, agent: "different" } } });
  await assert.rejects(p.call({ action: "start", session_id }), /instance_mismatch/);
  assert.deepEqual((await inspect()).last_run, last_run);
  const { messages } = await p.call({ action: "history", target });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].turn.request_id, request_id);
  assert.equal(messages[1].reply_to, messages[0].id);
});

test("同一 ACP 程序从管理与产品入口请求通信，各自的授权只对本次调用生效", async t => {
  const p = setup(t);
  // Only an independently created session may execute through both hosts.
  const setupHost = await launchHost(p.directory, instances);
  const session_id = "independent";
  try {
    await setupHost.post("open", { session_id, instance_id:"peer", cwd:mkdtempSync(join(p.directory,"work-")) });
    await setupHost.post("configure", { session_id, settings:{title:"Editor",join_communication:true} });
  } finally { await setupHost.stop(); }
  await p.open();
  const info = await p.call({action:"start",session_id});
  const a = {session_id, info, target:{contact_id:info.contact_id}}, b = await p.create("Reviewer");
  assert.equal(a.info.connected, true);
  assert.equal(a.info.state, "idle");
  assert.equal(new Set([a.info.contact_id, a.info.conversation_id, a.session_id]).size, 3);
  const input = "ask Reviewer";
  // The peer also asks with a wrong title and server, and fails if either is approved.
  assert.equal(await p.ask(a.target, "direct", input), "sent");
  assert.equal((await p.call({ action:"inspect", session_id:b.session_id })).last_run, undefined);
  await p.close();
  const deliveries = () => p.rows("messages", `SELECT "from", "to" FROM messages WHERE content='calculate'`)
    .map(r => [r.from, r.to]);
  assert.deepEqual(deliveries(), [[a.session_id, b.session_id]]);

  const host = await launchHost(p.directory, instances);
  try {
    await assert.rejects(host.post("start", {session_id:b.session_id}), /permission_denied/);
    await assert.rejects(host.post("run", {session_id:b.session_id, run_id:"denied", input,
      allow_communication:true}), /offline/);
    await assert.rejects(host.post("inspect", {session_id:b.session_id, run_id:"denied"}), /run_missing/);
    await host.post("start", { session_id: a.session_id });
    for (const [run_id, allow, expected] of [["grant", true, "sent"], ["default", false, "unavailable"]] as const) {
      const result = await host.post("run", { session_id: a.session_id, run_id, input,
        ...(allow && { allow_communication: true }) });
      assert.equal(result.type, "finished");
      assert.equal(result.text, expected);
    }
  } finally { await host.stop(); }
  assert.deepEqual(deliveries(), Array(2).fill([a.session_id, b.session_id]));

  // Returning to a product that denies send must not inherit the management grant.
  await p.open({grants:{sessions:[a,b].map(({session_id}) => ({session_id,enabled:["discover","reply"]}))}});
  for (const { session_id } of [a, b]) await p.call({ action: "start", session_id });
  assert.equal(await p.ask(a.target, "after-management", input), "unavailable");
  await p.close();
  assert.deepEqual(deliveries(), Array(2).fill([a.session_id, b.session_id]));

  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 });
  for (const { session_id } of [a, b]) await p.call({ action: "start", session_id });
  assert.equal(await p.ask(a.target, "collaboration", input), "heard 42");
  await p.close();
  assert.deepEqual(deliveries(), Array(3).fill([a.session_id, b.session_id]));
});

test("产品公开入口 · 三名新联系人双向通信，实际执行与两端收件，重启零重跑", async t => {
  const p = setup(t);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 4 });
  const [a, b, c] = await Promise.all(["Editor", "Reviewer", "Other"].map(s => p.create(s)));
  assert.ok([a, b, c].every(x => x.info.can_send));
  assert.equal(await p.ask(a.target, "a", "ask Reviewer"), "heard 42");
  assert.equal(await p.ask(b.target, "b", "ask Editor"), "heard 42");
  assert.equal(await p.ask(c.target, "c", "ask Reviewer"), "heard 42");
  assert.equal((await p.call({ action: "recent" })).conversations.length, 3);
  for (const { target } of [a, b, c]) assert.equal((await p.call({ action: "history", target })).messages.length, 2);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 4 });
  assert.equal(await p.ask(a.target, "a", "ask Reviewer"), "heard 42");
  await p.close();
  const rows = p.rows("messages", 'SELECT id, seq, "from", "to", reply_to FROM messages ORDER BY seq');
  assert.equal(rows.length, 12);
  for (const [i, [from, to]] of [[a,b], [b,a], [c,b]].entries()) {
    const [q, r] = rows.slice(i * 4 + 1);
    assert.deepEqual([q.from, q.to, q.reply_to, r.from, r.to, r.reply_to],
      [from.session_id, to.session_id, null, to.session_id, from.session_id, q.id]);
    assert.ok(Number(q.seq) < Number(r.seq));
  }
  assert.equal(p.rows("runtime", "SELECT status FROM runs").length, 9);
});

test("完整会话 · 两端投影与用户索引分离，翻页、切换和重启保留原消息，收窄权限立即生效", async t => {
  const p = setup(t);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 4 });
  const [a, b, c] = await Promise.all(["Blue", "Green", "Red"].map(name => p.create(name)));
  const history = (target: object, cursor?: string, limit = 25) =>
    p.call({ action: "history", view: "session", target, limit, cursor });
  const seq = (page: any) => page.messages.map((m: any) => m.seq);
  assert.deepEqual(seq(await history(b.target)), []);
  const seen = [];
  for await (const e of p.events({ view: "session", signal: AbortSignal.timeout(10000) })) {
    if (e.type === "ready") await p.ask(a.target, "one", "ask Green");
    if (e.type === "peer_message") seen.push(e.message);
    if (seen.length === 4) break;
  }
  const x = await history(a.target), y = await history({ conversation_id: b.info.conversation_id });
  assert.deepEqual(seq(x), [1,2,3,4]);
  assert.deepEqual(seq(y), [2,3]);
  assert.equal(x.messages[0].turn.status, "replied");
  assert.equal(x.messages[3].reply_to, x.messages[0].id);
  assert.equal(y.messages[1].reply_to, y.messages[0].id);
  for (const [i, m] of y.messages.entries()) {
    assert.equal(m.id, x.messages[i+1].id);
    assert.equal(m.mine, false);
    assert.deepEqual(m.peer, { from: (i ? b : a).session_id, to: (i ? a : b).session_id,
      direction: i ? "outgoing" : "incoming" });
    for (const side of [m, x.messages[i+1]]) assert.ok(seen.some(item => {
      if (item.id !== m.id || item.conversation_id !== side.conversation_id) return false;
      assert.deepEqual(item, side);
      return true;
    }));
  }
  assert.deepEqual(seq(await p.call({ action: "history", target: b.target })), []);
  assert.deepEqual((await p.call({ action: "recent" })).conversations.map((v: any)=>v.last.seq), [4]);
  const page = await history(b.target, undefined, 1);
  assert.deepEqual(seq(page), [3]);
  assert.ok(page.next_cursor);
  await assert.rejects(history(a.target, page.next_cursor), /invalid_cursor/);
  await p.ask(c.target, "two", "ask Green");
  assert.deepEqual(seq(await history(b.target, page.next_cursor)), [2]);
  const all = await history(b.target);
  assert.deepEqual(seq(all), [2,3,6,7]);
  await p.open();
  assert.deepEqual(await history(b.target), all);
  assert.deepEqual(await history(a.target), x);
  await p.open({ sessions: [a.session_id, b.session_id] });
  assert.deepEqual(await history(b.target), y);
  await assert.rejects(history(c.target), /not_found/);
  await p.close();
  assert.equal(p.rows("product", "SELECT seq FROM letters").length, 4);
  assert.equal(p.rows("messages", "SELECT seq FROM messages").length, 8);
  assert.equal(p.rows("runtime", "SELECT status FROM runs").length, 6);
});

test("完整会话 · 断开产品客户端后按游标补收，两种订阅互不透传", async t => {
  const p = setup(t);
  await p.open({ acpIsolationVerified:true, peerExecution:"all", peerTurns:4 });
  const a = await p.create("First");
  await p.create("Second");
  async function replay(view?: "session", after?: string) {
    const result = [];
    for await (const e of p.events({ view, after, signal:AbortSignal.timeout(5000) })) {
      result.push(e);
      if (e.type === "ready") return result;
    }
    assert.fail("disconnected");
  }
  const old = (await replay()).at(-1).cursor, full = (await replay("session")).at(-1).cursor;
  await p.ask(a.target, "disconnected", "ask Second");
  const personal = await replay(undefined, old);
  assert.equal(personal.some(e => e.type === "peer_message" || e.type === "reset"), false);
  const resumed = await replay("session", full);
  assert.deepEqual(resumed.filter(e => e.type === "peer_message").map(e=>e.message.seq).sort(), [2,2,3,3]);
  assert.deepEqual((await replay("session", old)).map(e => e.type), ["reset","ready"]);
  assert.deepEqual((await replay(undefined, full)).map(e => e.type), ["reset","ready"]);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT status FROM runs").length, 3);
});

test("代答授权不放开清单外第三人", async t => {
   const p = setup(t);
  await p.open({ replySessions: ["a","b"], grants: { sessions: [] } });
  const c = await p.create("third", "std");
  assert.equal(c.info.blocked, "forbidden");
  assert.equal((await p.call({ action: "contacts" })).policy.mode, "direct");
  assert.equal(c.info.reply_allowed, false);
  await assert.rejects(p.call({ action: "send", target: c.target, content: "x", request_id: "1" }), /forbidden/);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT * FROM runs").length, 0);
});

test("后台代答与协作方独立通知分别授权，发布选择不改变消息和执行", async t => {
  const p=setup(t);
  const options={ owner:"me", instances:{ ...instances, notify:driver("fixtures/peer-acp.ts","notify") },
    acpIsolationVerified:true, peerExecution:"all", peerTurns:2 };
  await p.open(options);
  const a=await p.create("Writer"), b=await p.create("Reader","notify");
  for(const [n,allowed,initial] of [[1,true,false],[2,true,true],[3,false,false]] as const){
    const interactionRules={notify_sessions:allowed?[b.session_id]:[], host_output:initial?"initial":"last_nonempty"};
    await p.open({...options,interactionRules});
    for (const row of [a,b]) await p.call({action:"start",session_id:row.session_id});
    const request_id="notice-"+n;
    const cmd={action:"send",target:a.target,request_id,content:"ask Reader"};
    const turn=await p.finish(request_id,cmd);
    assert.deepEqual(await p.call(cmd),turn);
    const user=await p.call({action:"history",target:a.target});
    assert.equal(user.messages.at(-1).content,initial?"sent":"heard 42");
    assert.equal(user.messages.at(-1).reply_to,turn.message_id);
    assert.equal(user.messages.length,2*n);
    const notices=(await p.call({action:"history",target:b.target})).messages;
    assert.equal(notices.length,Math.min(n,2));
    assert.ok(notices.every((m:LetterView)=>m.content==="separate notice" && m.reply_to===null));
    const activity=await readActivity(p,request_id);
    assert.equal(activity.attempts.filter((x:{run:unknown})=>x.run).length,2);
    assert.equal(activity.attempts.filter((x:{to:string})=>x.to==="me").length,Number(allowed));
  }
});

type LetterView = { content:string; reply_to:string|null };

test("跨请求忙碌时可按规则等候释放，原消息不重发且允许撤销触发资格", async t => {
  async function waitUntil(check:()=>Promise<boolean>){
    const deadline=Date.now()+8000;
    while(!await check()){
      assert.ok(Date.now()<deadline,"condition not observed");
      await new Promise(resolve=>setTimeout(resolve,20));
    }
  }
  for(const revoke of [false,true]){
    const p=setup(t);
    let set!:Parameters<import("./relay-policy.ts").RelayManagement["manage"]>[0];
    const interactionRules={busy_peer_wait_ms:5000};
    await p.open({interactionRules,acpIsolationVerified:true,
      relayManagement:{binding:"a".repeat(64),manage(fn){set=fn;}},
      instances:{...instances,hold:driver("fixtures/peer-acp.ts","gated-cancel")}});
    const a=await p.create("A"),b=await p.create("B","hold");
    const pair={session_id:a.session_id,target_session_id:b.session_id};
    const current=async()=> (await p.call({action:"permissions",...pair})).execution;
    const budget=(await p.call({action:"contacts"})).policy;
    set({peer_turns:1,expected:{version:budget.version,peer_turns:0}});
    set({...pair,allowed:true,expected:await current()});
    await p.call({action:"send",target:b.target,request_id:"other",content:"hold"});
    try {
      await p.call({action:"send",request_id:"origin",target:a.target,content:"ask B"});
      await waitUntil(async()=> (await readActivity(p,"origin")).attempts[0]?.received);
      if(revoke)set({...pair,allowed:false,expected:await current()});
    } finally { await p.call({action:"cancel",request_id:"other"}); }
    await waitUntil(async()=> (await p.call({action:"turn",request_id:"origin"})).status==="replied");
    const result=await readActivity(p,"origin");
    const action=result.attempts[0];
    assert.deepEqual([action.delivery,action.received,action.relay,action.reason],
      ["stored",true,revoke?"blocked":"scheduled",revoke?"peer_execution_denied":null]);
    assert.equal(result.attempts.length,revoke?1:2);
    assert.equal(result.attempts.filter((x:{run:unknown})=>x.run).length,revoke?0:1);
    await p.close();
  }
});

test("收件方在发送方结束前执行并回复，同一会话串行处理", async t => {
  const p = setup(t);
  const proof = join(p.directory,"peer-ran");
  const peer = { ...instances.peer,args:[...instances.peer.args,proof] };
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 4, instances:{peer} });
  const a = await p.create("Writer");
  await p.create("Reader");
  assert.equal(await p.ask(a.target,"slow","ask Reader"),"heard 42");
  assert.equal(readFileSync(proof,"utf8"),"answered");
});

test("混合并发：用户追加先写入，原请求的接力先执行，独立会话不等待", async t => {
  const p = setup(t);
  const gate = join(p.directory, "release-peer");
  const peer = { ...instances.peer, args: [...instances.peer.args, join(p.directory,"answered"), gate] };
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 2, instances: { peer } });
  const a = await p.create("Writer"), b = await p.create("Reader"), c = await p.create("Other");
  const first = { action: "send", target: a.target, request_id: "root", content: "ask Reader" };
  const next = { ...first, request_id: "next", content: "next question" };
  let received = false, running = false, checked = false;
  for await (const e of p.events({ view:"session", signal: AbortSignal.timeout(15_000) })) {
    if (e.type === "ready") await p.call(first);
    if (e.type === "peer_message" && e.message.peer.to === b.session_id && e.message.peer.direction === "incoming") received = true;
    // Incoming messages can precede the sender's receipt. Wait for actual occupation too.
    if (e.type === "contact" && e.contact.session_id === b.session_id && e.contact.state === "running") running = true;
    if (received && running && !checked) {
      checked = true;
      try {
        const contacts = (await p.call({action:"contacts"})).contacts;
        const root = contacts.find((row: any) => row.session_id === a.session_id);
        const borrowed = contacts.find((row: any) => row.session_id === b.session_id);
        assert.deepEqual([root.can_queue,root.can_send,root.can_stop,root.execution_blocked], [true,true,false,"session_busy"]);
        assert.deepEqual([borrowed.can_queue,borrowed.can_send],[false,false]);
        await assert.rejects(p.call({ ...next, target:b.target, request_id:"borrowed", queue:true }), /session_busy/);
        const waiting = await p.call(next);
        assert.equal(waiting.status,"queued");
        assert.deepEqual(await p.call(next),waiting);
        assert.equal((await p.ask(c.target,"independent","parallel")).split("\n")[0],"parallel");
        assert.equal((await p.call({ action:"turn", request_id:"root" })).status,"running");
      } finally {
        writeFileSync(gate,"continue");
      }
    }
    if (e.type === "turn" && e.turn.request_id === "next" && e.turn.status === "replied") break;
  }
  const { messages } = await p.call({ action:"history", target:a.target, view:"session" });
  assert.ok(checked);
  assert.deepEqual(messages.map((m:any)=>m.content),
    ["ask Reader","calculate","next question","42","heard 42","next question"]);
  for (const [reply, original] of [[3,1],[4,0],[5,2]]) {
    assert.equal(messages[reply].reply_to,messages[original].id);
  }
  await p.close();
  const runs = p.rows("runtime","SELECT session_id, status FROM runs ORDER BY rowid");
  assert.deepEqual(runs.map(row=>row.session_id),[a,b,c,a,a].map(x=>x.session_id));
  assert.ok(runs.every(row=>row.status==="completed"));
});

test("后台代答零额度也保留双方可核对的收件活动，提示与重试不改变原回复", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("First"), b = await p.create("Second");
  const turn = await post(p,a.target,"ask Second","zero");
  const report = await readActivity(p,"zero");
  const [item] = report.attempts;
  assert.deepEqual([item.delivery,item.received,item.relay,item.reason,item.run],
    ["stored",true,"blocked","peer_turn_limit",null]);
  assert.deepEqual([turn.status,turn.notice,turn.error],["replied","peer_turn_limit",null]);
  await p.open({peerExecution:"all",peerTurns:2,acpIsolationVerified:true});
  for (const {session_id} of [a,b]) await p.call({ action:"start",session_id });
  assert.deepEqual(await p.call({action:"send",request_id:"zero",target:a.target,content:"ask Second"}),turn);
  assert.deepEqual(await readActivity(p,"zero"),report);
  await p.close();
  assert.equal(p.rows("messages","SELECT id FROM messages").length,3);
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,1);
});

test("后台代答的同伴没有发回消息，只发布原始回答一次，沉默不产生警告", async t => {
  const p = setup(t);
  await p.open({peerExecution:"all",peerTurns:2,acpIsolationVerified:true});
  const a = await p.create("Editor"), b = await p.create("Silent");
  await p.open({peerExecution:"all",peerTurns:2,acpIsolationVerified:true,
    grants:{sessions:[{session_id:a.session_id,enabled:["discover","send","reply"]},
      {session_id:b.session_id,enabled:["discover","send"]}]}});
  for (const {session_id} of [a,b]) await p.call({action:"start",session_id});
  const turn = await post(p,a.target,"ask Silent","quiet");
  assert.deepEqual([turn.status,turn.notice,turn.error],["replied",undefined,null]);
  assert.deepEqual((await readActivity(p,"quiet")).attempts.map((a:any)=>[a.delivery,a.received,a.relay]),
    [["stored",true,"scheduled"]]);
  const {messages} = await p.call({action:"history",target:a.target});
  assert.deepEqual(messages.map((m:{content:string})=>m.content),["ask Silent","sent"]);
  assert.equal((await readActivity(p,"quiet")).attempts[0].run.status,"completed");
});

test("额度、消息触发执行许可与发送方向各自独立，回复同样要检查反向", async t => {
  const p = setup(t);
  const positive = { peerTurns: 2, acpIsolationVerified: true };
  await p.open(positive);
  const a = await p.create("甲"), b = await p.create("乙");
  const from = a.session_id, to = b.session_id;
  const dir = () => p.call({ action:"permissions", session_id:from, target_session_id:to });
  const reopen = async (cfg: object) => {
    await p.open({ ...positive, ...cfg });
    for (const session_id of [from,to]) await p.call({ action:"start",session_id });
  };
  const noGrant = await post(p,a.target,"ask 乙","no-grant");
  assert.equal((await p.call({action:"inspect", session_id:to})).last_run,undefined);
  assert.equal((await dir()).execution.allowed,false);
  assert.equal((await dir()).relay.blocked,"peer_execution_denied");
  const [attempt] = (await readActivity(p,"no-grant")).attempts;
  assert.deepEqual([attempt.delivery,attempt.reason,attempt.run],["stored","peer_execution_denied",null]);
  assert.deepEqual([noGrant.status,noGrant.notice,attempt.received],["replied","peer_execution_denied",true]);
  await reopen({peerExecution:[{from,to}]});
  assert.equal((await dir()).execution.allowed,true);
  const oneWay = await post(p,a.target,"ask 乙","one-way");
  assert.deepEqual([oneWay.status,oneWay.notice],["replied","peer_execution_denied"]);
  const [first,reply] = (await readActivity(p,"one-way")).attempts;
  assert.equal(first.run.session_id,to);
  assert.deepEqual([reply.reply_to,reply.delivery,reply.reason,reply.run],
    [first.message_id,"stored","peer_execution_denied",null]);
  await reopen({peerExecution:"all",peerTurns:0});
  assert.equal((await dir()).execution.allowed,true);
  assert.equal((await dir()).relay.blocked,"peer_turn_limit");
  assert.equal(await p.ask(a.target,"no-budget","ask 乙"),"sent");
  await reopen({peerExecution:"all"});
  assert.equal(await p.ask(a.target,"full","ask 乙"),"heard 42");
  assert.deepEqual(await p.call({action:"send",target:a.target,content:"ask 乙",request_id:"no-grant"}),noGrant);
  await p.close();
  const rows = p.rows("runtime","SELECT session_id FROM runs ORDER BY rowid");
  assert.deepEqual(rows.map(r=>r.session_id),[from,from,to,from,from,to,from]);
  assert.equal(p.rows("messages","SELECT id FROM messages").length,14);
});

test("默认配置可聊第三人。未授权协作、越界读取、超额轮次均有反例", async t => {
  const p = setup(t);
  await p.open();
  const a = await p.create("A"), b = await p.create("B"), c = await p.create("Third");
  assert.equal(await p.ask(c.target, "third", "ordinary"), "ordinary");
  assert.equal(await p.ask(a.target, "no-peer", "ask B"), "sent");
  assert.equal((await p.call({action:"inspect",session_id:b.session_id})).last_run,undefined);
  await assert.rejects(p.call({ action:"send", target:a.target, content:"open", read_workspace:true,
    request_id:"read" }), /forbidden/);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 1 });
  for (const x of [a,b]) await p.call({ action:"start",session_id:x.session_id });
  assert.equal(await p.ask(a.target,"limit","ask B"),"sent");
  const last = (await readActivity(p,"limit")).attempts.at(-1);
  assert.deepEqual([last.delivery,last.reason,last.run],["stored","peer_turn_limit",null]);
  await p.close();
  const letters = p.rows("messages", 'SELECT "from", "to" FROM messages');
  assert.equal(letters.filter(x=>x.from===a.session_id && x.to===b.session_id).length, 2);
  assert.equal(letters.filter(x=>x.from===b.session_id).length, 1);
  assert.equal(p.rows("runtime","SELECT * FROM runs").length, 4);
});

test("两个独立用户请求同时尝试借用对方，互不等待或抢占，随后都能正常处理新请求", async t => {
  const p = setup(t);
  const mutual = (from:string,to:string) => ({ ...instances.peer,
    args:[instances.peer.args[0],"mutual",join(p.directory,from),join(p.directory,to)] });
  await p.open({instances:{a:mutual("a","b"),b:mutual("b","a")},peerExecution:"all", peerTurns:2,acpIsolationVerified:true});
  const a = await p.create("Alice","a"), b = await p.create("Bob","b");
  const sent = await Promise.all([post(p,a.target,"ask Bob","a1"),post(p,b.target,"ask Alice","b1")]);
  assert.deepEqual(sent.map(x=>x.status),["replied","replied"]);
  for (const request of ["a1","b1"]) {
    const [item] = (await readActivity(p,request)).attempts;
    assert.deepEqual([item.delivery,item.reason,item.run],["stored","peer_busy",null]);
  }
  for (const [name,session] of [["a",a],["b",b]] as const) {
    assert.equal(readFileSync(join(p.directory,name+".done"),"utf8"),"sent");
    assert.equal((await p.ask(session.target,name,"next")).split("\n")[0],"next");
  }
  await p.close();
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,4);
  assert.equal(p.rows("messages","SELECT id FROM messages").length,10);
});

test("首条写入未核实时不开排队入口，取消不能提前承诺，后续独立提交仍可执行", async t => {
  const p = setup(t);
  await p.open({owner:"user"});
  const {target} = await p.create("A","std");
  const paused = Promise.withResolvers<() => void>();
  const transmit = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype,"send",function(this: WebSocket,...args:Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    if (frame.type === "stored" && frame.message.from === "user" && frame.message.content === "first") {
      paused.resolve(() => Reflect.apply(transmit,this,args));
      return;
    }
    return Reflect.apply(transmit,this,args);
  });
  const command = {action:"send",target,content:"first",request_id:"pending"};
  const stored = p.call(command);
  const resume = await paused.promise;
  try {
    assert.equal((await p.call({action:"contacts"})).contacts[0].can_queue,false);
    await assert.rejects(p.call({...command,request_id:"later",content:"later"}), /session_busy/);
    assert.equal((await p.call({action:"cancel",request_id:"pending"})).requested,false);
  } finally { resume(); }
  await stored;
  await p.finish("pending",command);
  assert.equal(await p.ask(target,"later","later"),"later");
  await p.close();
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,2);
});

test("等待停止确认时重复立即发送不打断两次，其他目标和管理操作不得抢占", async t => {
  const p = setup(t);
  const gate = join(p.directory,"ack");
  const peer = {...instances.peer,args:[instances.peer.args[0],"gated-cancel",gate]};
  await p.open({instances:{peer},peerExecution:"all", peerTurns:2,acpIsolationVerified:true});
  const {target,session_id} = await p.create("A");
  const send = (request_id:string) => p.call({action:"send",target,request_id,content:request_id});
  await send("hold");
  const first = await send("ordinary");
  const selected = await send("priority");
  const last = await send("tail");
  const command = {action:"send_now",request_id:"priority",interrupt_request_id:"hold"};
  try {
    assert.equal((await p.call(command)).requested,true);
    assert.equal((await p.call(command)).requested,true);
    const row = (await p.call({action:"contacts"})).contacts[0];
    assert.deepEqual([row.running_request_id,row.interrupting_for,row.can_stop],["hold","priority",false]);
    await assert.rejects(p.call({...command,request_id:"ordinary"}), /interrupt_pending/);
    await assert.rejects(p.call({action:"stop",session_id}), /session_busy/);
    await assert.rejects(p.call({action:"control",control:"compact",session_id,request_id:"x"}), /session_busy/);
    await assert.rejects(p.call({action:"confirm_stopped",session_id,run_id:"x",verified_stopped:true,evidence:"x"}), /session_busy/);
    assert.deepEqual(await send("priority"),selected);
  } finally { writeFileSync(gate,"ok"); }
  await p.finish("tail",{action:"send",target,request_id:"tail",content:"tail"});
  const interrupted = await p.call({action:"turn",request_id:"hold"});
  assert.deepEqual([interrupted.status,interrupted.error],["unknown","cancelled"]);
  const {messages} = await p.call({action:"history",target});
  assert.deepEqual(messages.slice(1,4).map((m:{seq:number})=>m.seq),[first.seq,selected.seq,last.seq]);
  assert.deepEqual(messages.slice(4).map((m:{reply_to:string})=>m.reply_to),
    [selected.message_id,first.message_id,last.message_id]);
  await p.close();
  const runs = p.rows("runtime","SELECT status,released_at FROM runs ORDER BY rowid");
  assert.deepEqual(runs.map(r => r.status),["cancelled","completed","completed","completed"]);
  assert.ok(runs.every(r=>r.released_at));
});

test("打断正在接力的请求，发起方与接力方都停止，独立请求继续，优先项只执行一次", async t => {
  const p = setup(t);
  const peer = {...instances.peer,args:[instances.peer.args[0],"hold-relay"]};
  await p.open({instances:{peer},peerExecution:"all", peerTurns:2,acpIsolationVerified:true,runTimeoutMs:6000});
  const a = await p.create("A"), b = await p.create("B"), c = await p.create("C");
  const send = (request_id:string, content:string) => p.call({action:"send",target:a.target,request_id,content});
  for await (const e of p.events({signal:AbortSignal.timeout(9000)})) {
    if (e.type === "ready") await send("root","ask B");
    if (e.type === "contact" && e.contact.session_id === b.session_id && e.contact.state === "running") {
      assert.equal((await send("ordinary","later")).status,"queued");
      assert.equal((await send("priority","now")).status,"queued");
      await p.ask(c.target,"other","independent");
      const command = {action:"send_now",request_id:"priority",interrupt_request_id:"other"};
      await assert.rejects(p.call(command),/request_changed/);
      assert.equal((await p.call({...command,interrupt_request_id:"root"})).requested,true);
      break;
    }
  }
  await p.finish("ordinary",{action:"send",target:a.target,request_id:"ordinary",content:"later"});
  assert.equal((await p.call({action:"turn",request_id:"root"})).error,"cancelled");
  const rows = (await p.call({action:"history",target:a.target})).messages;
  assert.deepEqual(rows.slice(3).map((m:{content:string})=>m.content.split("\n")[0]),["now","later"]);
  await p.ask(b.target,"free","new");
  await p.close();
  const runs = p.rows("runtime","SELECT session_id,status,released_at FROM runs ORDER BY rowid");
  assert.deepEqual(runs.map(r=>r.session_id),[a,b,c,a,a,b].map(x=>x.session_id));
  assert.deepEqual(runs.map(r=>r.status),["cancelled","cancelled","completed","completed","completed","completed"]);
  assert.ok(runs.every(r=>r.released_at));
});

test("底层超时已请求停止，再打断未获受理时不改变排队顺序", async t => {
  const p = setup(t);
  const gate = join(p.directory,"ack");
  const peer = {...instances.peer,args:[instances.peer.args[0],"gated-cancel",gate]};
  await p.open({instances:{peer},peerExecution:"all", peerTurns:2,acpIsolationVerified:true,runTimeoutMs:1200});
  const {target} = await p.create("A");
  const send = (request_id:string) => p.call({action:"send",target,request_id,content:request_id});
  const changes = watch(p.directory,{signal:AbortSignal.timeout(6000)});
  try {
    const stopped = (async () => {
      for await (const e of changes) if (e.filename === "ack.requested") return;
      assert.fail("未收到底层超时取消");
    })();
    await send("hold");
    await send("ordinary");
    await send("priority");
    await stopped;
    await assert.rejects(p.call({action:"send_now",request_id:"priority",interrupt_request_id:"hold"}),/interrupt_unavailable/);
    assert.equal((await p.call({action:"contacts"})).contacts[0].interrupting_for,null);
  } finally { writeFileSync(gate,"ok"); }
  await p.finish("priority",{action:"send",target,request_id:"priority",content:"priority"});
  const {messages} = await p.call({action:"history",target});
  assert.deepEqual(messages.slice(3).map((m:{content:string})=>m.content.split("\n")[0]),["ordinary","priority"]);
});

test("自主发布下撤销优先项，立即清理优先标记，保留已存消息并跳过执行", async t => {
  const p = setup(t);
  const gate = join(p.directory,"ack");
  const peer = {...instances.peer,args:[instances.peer.args[0],"gated-cancel",gate]};
  await p.open({...autonomous,instances:{peer}});
  const {target} = await p.create("A");
  const send = (request_id:string) => p.call({action:"send",target,request_id,content:request_id});
  await send("hold");
  await send("ordinary");
  await send("priority");
  try {
    const command = {action:"send_now",request_id:"priority",interrupt_request_id:"hold"};
    assert.equal((await p.call(command)).requested,true);
    assert.equal((await p.call({action:"cancel",request_id:"priority"})).requested,true);
    assert.equal((await p.call({action:"contacts"})).contacts[0].interrupting_for,null);
    await assert.rejects(p.call(command),/not_queued/);
  } finally { writeFileSync(gate,"ok"); }
  await p.close();
  assert.equal(p.rows("messages","SELECT id FROM messages").length,3);
  assert.deepEqual(p.rows("runtime","SELECT status FROM runs ORDER BY rowid").map(r=>r.status),
    ["cancelled","completed"]);
});

test("自主发布打断后连接丢失，等待项仅保存，重开不补执行", async t => {
  const p = setup(t);
  const peer = {...instances.peer,args:[instances.peer.args[0],"drop-on-cancel"]};
  const options = {...autonomous,instances:{peer}};
  await p.open(options);
  const {target} = await p.create("A");
  const wait = {action:"send",target,request_id:"next",content:"next"};
  await p.call({...wait,request_id:"previous",content:"hold"});
  assert.equal((await p.call(wait)).status,"queued");
  assert.equal((await p.call({action:"send_now",request_id:"next",interrupt_request_id:"previous"})).requested,true);
  await p.open(options);
  const recovered = await p.call(wait);
  assert.equal(recovered.status,"stored_only");
  assert.ok(["session_uncertain","not_started","offline"].includes(recovered.notice));
  await p.close();
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,1);
  assert.equal(p.rows("messages","SELECT id FROM messages").length,2);
});

test("故障注入：自主发布的等待项在占用复核后、建立运行记录前断开，不能误报已有执行", async t => {
  const p = setup(t);
  const gate = join(p.directory,"ack");
  const peer = {...instances.peer,args:[instances.peer.args[0],"gated-cancel",gate]};
  const options = {...autonomous,instances:{peer}};
  await p.open(options);
  const {target} = await p.create("A");
  const next = {action:"send",target,request_id:"next",content:"next"};
  await p.call({...next,request_id:"previous",content:"hold"});
  assert.equal((await p.call(next)).status,"queued");
  try {
    await p.call({action:"cancel",request_id:"previous"});
    // Only inject a refusal before the run has started. The product handles
    // the real queue, receipts, restart and idempotency checks.
    t.mock.method(AgentRuntime.prototype,"run",async () => {throw new Error("offline");},{times:1});
  } finally { writeFileSync(gate,"ok"); }
  await p.open(options);
  const recovered = await p.call(next);
  assert.deepEqual([recovered.status,recovered.notice,recovered.stored],["stored_only","offline",true]);
  await p.close();
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,1);
  assert.equal(p.rows("messages","SELECT id FROM messages").length,2);
});

test("进程内同一时刻的模型控制和普通发送，在写入前互斥", async t => {
  const p = setup(t);
  const service = await startProduct({directory:p.directory,instances,allowControl:()=>true},()=>{});
  const dispatch = service.dispatch;
  try {
    const {session_id,contact_id} = await dispatch({action:"create",instance_id:"std",title:"A",request_id:"a"}) as
      {session_id:string;contact_id:string};
    await dispatch({action:"join",session_id});
    await dispatch({action:"start",session_id});
    const results = await Promise.allSettled([
      dispatch({action:"control",control:"model",session_id,request_id:"m",value:"two"}),
      dispatch({action:"send",target:{contact_id},request_id:"x",content:"x"}),
    ]);
    assert.equal(results[0].status,"fulfilled");
    assert.equal(results[1].status,"rejected");
    assert.equal(results[1].reason.message,"session_busy");
  } finally { await service.close(); }
  assert.equal(p.rows("messages","SELECT id FROM messages").length,0);
});

test("立即发送打断当前请求，优先执行已存项，另一等待项保持原顺序", async t => {
  const p = setup(t);
  await p.open({runTimeoutMs:5000});
  const {target,session_id} = await p.create("A","std");
  const send = (request_id:string, content:string) => p.call({action:"send",target,request_id,content});
  const first = await send("first","stop");
  const waiting = await send("waiting","ordinary");
  const urgent = await send("urgent","urgent message");
  assert.deepEqual([waiting.status,urgent.status],["queued","queued"]);
  const command = {action:"send_now",request_id:"urgent",interrupt_request_id:"first"};
  await assert.rejects(p.call({...command,interrupt_request_id:"stale"}),/request_changed/);
  assert.equal((await p.call({action:"turn",request_id:"first"})).status,"running");
  await p.finish("waiting",command);
  assert.equal((await p.call({action:"turn",request_id:"first"})).error,"cancelled");
  assert.equal((await p.call({action:"turn",request_id:"urgent"})).message_id,urgent.message_id);
  await assert.rejects(p.call(command),/not_queued/);
  const {messages} = await p.call({action:"history",target});
  assert.deepEqual(messages.map((m:any)=>m.content),["stop","ordinary","urgent message","urgent message","ordinary"]);
  assert.deepEqual(messages.slice(3).map((m:any)=>m.reply_to),[urgent.message_id,waiting.message_id]);
  const contacts = (await p.call({action:"contacts"})).contacts;
  assert.equal(contacts.find((c:any)=>c.session_id===session_id).can_queue,false);
  await p.close();
  const runs = p.rows("runtime","SELECT status, released_at FROM runs ORDER BY rowid");
  assert.deepEqual(runs.map(r=>r.status),["cancelled","completed","completed"]);
  assert.ok(runs.every(r=>r.released_at));
  assert.ok(first.seq < waiting.seq && waiting.seq < urgent.seq);
});

test("队列取消和重复请求都不导致执行", async t => {
  const p = setup(t);
  await p.open({ runTimeoutMs:5000 });
  const {target} = await p.create("stop","std");
  const first = { action:"send",target, content:"stop",request_id:"run" };
  await p.call(first);
  const next = { ...first,content:"never", request_id:"wait",queue:true };
  await p.call(next);
  assert.equal((await p.call({action:"cancel",request_id:"wait"})).requested,true);
  assert.equal((await p.call(next)).error,"cancelled");
  assert.equal((await p.call({action:"cancel",request_id:"run"})).requested,true);
  await p.close();
  assert.equal(p.rows("runtime","SELECT * FROM runs").length, 1);
});

test("大回复只存一封正式回信，重启后原文一致，受限联系人不能读取", async t => {
  const p = setup(t);
  await p.open();
  const { target } = await p.create("large");
  const expected = ('文"\\').repeat(360000);
  assert.equal((await p.ask(target, "big", "large")) === expected, true);
  assert.equal(await p.ask(target, "literal", "long-answer:hello"), "long-answer:hello");
  await p.open();
  assert.equal((await p.call({ action:"send", request_id:"big", target, content:"large" })).status, "replied");
  assert.equal((await p.call({ action:"history", target })).messages[1].content === expected, true);
  assert.equal((await p.call({ action:"history", view:"session", target })).messages[1].content === expected, true);
  await p.open({ sessions: [] });
  await assert.rejects(p.call({ action: "history", target }), /not_found/);
  await p.close();
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 4);
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 2);
});

test("忙时明确排队、取消后续跑，禁止唤醒时拒绝待机执行，普通发送按需连接", async t => {
  const p = setup(t);
  await p.open({ runTimeoutMs: 5000 });
  const { target, session_id } = await p.create("queue", "std");
  const send = { action: "send", target, content: "stop", request_id: "a" };
  await p.call(send);
  await assert.rejects(p.call({ ...send, request_id: "x", queue:false }), /session_busy/);
  const queued = { ...send, request_id: "b", content: "second", queue: true };
  const requests = [queued, { ...queued, request_id: "c", content: "third" }];
  const receipts = await Promise.all(requests.map(r=>p.call(r)));
  assert.deepEqual(receipts.map(r => r.status), ["queued", "queued"]);
  assert.equal((await p.call(queued)).status, "queued");
  const order = (await p.call({ action:"history", target })).messages.slice(1).map((m:any) => m.content);
  assert.deepEqual([...order].sort(), ["second", "third"]);
  const lastRequest = requests.find(r=>r.content === order.at(-1))!;
  await p.finish(lastRequest.request_id, { action: "cancel", request_id: "a" });
  const contents = (await p.call({ action: "history", target })).messages.map((x: any) => x.content);
  assert.deepEqual(contents, ["stop", ...order, ...order]);
  await p.call({ action: "stop", session_id });
  const last = { ...send, content: "up", request_id: "d" };
  await assert.rejects(p.call({ ...last, wake:false }), /offline/);
  await p.finish("d", last);
  assert.equal((await p.call({ action: "turn", request_id: "a" })).error, "cancelled");
});

test("经产品创建，同目录才共享。控制显式授权，日志不含文本", async t => {
  const p = setup(t);
  const logDirectory = join(p.directory, "logs");
  const workspace = mkdtempSync(join(tmpdir(), "shared-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  await p.open({ workspaces: { pool: workspace }, logDirectory, allowControl: () => true });
  const a = await p.create("codex1", "pool"), b = await p.create("codex2", "pool");
  assert.equal(await p.ask(a.target, "a", "pid"), await p.ask(b.target, "b", "pid"));
  const control = { action: "control", session_id: a.session_id, request_id: "model", control: "model", value: "two" };
  assert.equal((await p.call(control)).status, "completed");
  await p.ask(b.target, "secret", "private-log-marker");
  await p.open();
  const c = await p.create("codex3", "pool"), d = await p.create("codex4", "pool");
  assert.notEqual(await p.ask(c.target, "c", "pid"), await p.ask(d.target, "d", "pid"));
  await assert.rejects(p.call({ ...control, session_id: c.session_id }), /forbidden/);
  const logs = readdirSync(logDirectory).map(f => readFileSync(join(logDirectory,f), "utf8")).join("");
  assert.match(logs, /agent.run/);
  assert.doesNotMatch(logs, /private-log-marker/);
});

test("独立产品进程执行中被杀，核验后仅解除占用", { timeout: 25000 }, async t => {
  const p = setup(t);
  async function launch(allow: boolean) {
    const child = spawn(process.execPath, [join(import.meta.dirname,"server.ts")], {
      cwd: p.directory, env: childEnvironment({ HUBDEK_HOME: p.directory, HUBDEK_INSTANCES: JSON.stringify(instances),
        HUBDEK_ALLOW_RECOVERY: allow ? "1" : "0" }), stdio: ["ignore","pipe","inherit"],
    });
    const done = once(child,"exit");
    t.after(async () => { if (!child.exitCode && !child.signalCode) child.kill(); await done; });
    assert.equal(String((await Promise.race([once(child.stdout,"data"),done]))[0]).trim(), '{"status":"ready"}');
    return async (signal: NodeJS.Signals) => { child.kill(signal); await done; };
  }
  const kill = await launch(false);
  const { target, session_id } = await p.create("recover","std");
  let fixture = 0;
  const command = { action:"send", target, request_id:"old", content:"report-pid" };
  for await (const e of p.events({ signal: AbortSignal.timeout(6000) })) {
    if (e.type === "ready") await p.call(command);
    if (e.type === "preview") { fixture = Number(e.text); break; }
  }
  const pending = { ...command, content: "do not run", request_id: "waiting", queue:true };
  assert.equal((await p.call(pending)).status,"queued");
  await kill("SIGKILL");
  assert.ok(Number.isSafeInteger(fixture) && fixture > 1);
  const stop = await launch(false);
  // The isolated peer terminates when its stdio closes. Never attest based on
  // the death of the host alone, and never kill a possibly reassigned PID.
  assert.throws(() => process.kill(fixture, 0), { code: "ESRCH" });
  const info = await p.call({ action: "inspect", session_id });
  assert.equal(info.state, "unknown");
  assert.equal((await p.call(pending)).error,"not_started");
  const release = { action: "confirm_stopped", session_id, run_id: info.last_run.run_id, verified_stopped: true, evidence: "exit-observed" };
  await assert.rejects(p.call(release), /forbidden/);
  await stop("SIGTERM");
  const end = await launch(true);
  await assert.rejects(p.call({ ...release, run_id: "other" }), /recovery_conflict/);
  await assert.rejects(p.call({ ...release, verified_stopped: false }), /invalid_request/);
  assert.equal((await p.call(release)).status, "unknown");
  await assert.rejects(p.call(release), /recovery_conflict/);
  assert.equal((await p.call(command)).status, "unknown");
  await p.call({ action: "start", session_id });
  assert.equal(await p.ask(target, "next", "after"), "after");
  await end("SIGTERM");
  assert.deepEqual(p.rows("runtime","SELECT status FROM runs ORDER BY rowid").map(x => x.status), ["unknown","completed"]);
});

test("模型与压缩只接受显式管理命令，拒绝不支持的值和跨会话复用", async t => {
  const p = setup(t);
  const compact = driver("../agent/fixtures/acp-peer.ts","compact");
  await p.open({ instances: {compact}, allowControl:()=>true });
  const { session_id } = await p.call({ action:"create",instance_id:"compact",title:"managed",request_id:"open" });
  await p.call({action:"start",session_id});
  const info = () => p.call({action:"inspect",session_id});
  assert.deepEqual((await info()).actions.map((a:{name:string})=>a.name), ["model","compact"]);
  const change = { action:"control",session_id,control:"model",request_id:"m",value:"two" };
  assert.equal((await p.call(change)).status,"completed");
  assert.equal((await info()).actions[0].current,"two");
  const op = { action:"control",session_id,control:"compact",request_id:"c" };
  assert.equal((await p.call(op)).status,"completed");
  assert.equal((await p.call(op)).type,"duplicate");
  await assert.rejects(p.call({ ...op, session_id:"hidden" }),/not_found/);
  assert.equal((await p.call({...change, request_id:"unknown", value:"not-a-model"})).code,"unsupported");
  assert.deepEqual((await p.call({action:"recent"})).conversations, []);
});

test("协作授权数值和宿主工作目录错误不会回退到放开权限", async t => {
  const p = setup(t);
  for (const peerTurns of [-1, 1.5, 33]) await assert.rejects(p.open({peerTurns}),/invalid_peer_turns/);
  const invalid: Record<string,string>[] = [{std:p.directory},{std:"/"},{std:"."},{other:p.directory}];
  for (const workspaces of invalid) {
    await assert.rejects(p.open({workspaces}),/invalid_workspace/);
  }
});

test("重启保留私聊、联系人和请求去重，收紧授权后拒绝新请求", async t => {
  const p = setup(t);
  await p.open();
  const { session_id, target } = await p.create("previous","std");
  await p.call({action:"star",...target,starred:true});
  assert.equal(await p.ask(target,"existing","original"),"original");
  const before = await p.call({action:"history",target});
  await p.close();
  await p.open({replySessions:[]});
  const previous = (await p.call({action:"contacts"})).contacts[0];
  assert.equal(previous.session_id,session_id);
  assert.ok(previous.starred);
  assert.equal(previous.reply_allowed,false);
  assert.equal((await p.call({action:"send",target,request_id:"existing",content:"original"})).status,"replied");
  assert.deepEqual(await p.call({action:"history",target}),before);
  await assert.rejects(p.call({action:"send",target,request_id:"other",content:"denied"}),/forbidden/);
  await p.close();
  assert.equal(p.rows("runtime","SELECT * FROM runs").length,1);
});

test("协作启动前核验 ACP 隔离声明，缺失目录必须明确拒绝", async t => {
  const p = setup(t);
  await assert.rejects(p.open({ peerTurns: 3 }), /acp_isolation_required/);
  await assert.rejects(p.open({ workspaces:{std:join(p.directory,"missing")} }), /invalid_workspace/);
});

test("即使工作目录已受信，协作也不能同时授权读取", async t => {
  const p = setup(t);
  const workspace = mkdtempSync(join(tmpdir(), "review-read-"));
  t.after(() => rmSync(workspace, { recursive:true, force:true }));
  const options = { workspaces:{local:workspace}, instances:{
    local:{ adapter:"claude-sdk" as const, native_tools:["Read" as const] },
  }};
  await p.open(options);
  const {session_id,contact_id} = await p.call({action:"create", instance_id:"local", title:"local", request_id:"local"});
  assert.equal((await p.call({action:"inspect",session_id})).can_read_workspace,true);
  await p.open({...options,peerExecution:"all", peerTurns:2});
  assert.equal((await p.call({action:"inspect",session_id})).can_read_workspace,false);
  await assert.rejects(p.call({action:"send",target:{contact_id},read_workspace:true,
    request_id:"read",content:"read"}),/forbidden/);
  assert.equal((await p.call({action:"history",target:{contact_id}})).messages.length,0);
});

test("发现可见但拒绝发送，不能占用收件方或吞掉原会话的回答", async t => {
  const p = setup(t);
  await p.open({ owner:"owner" });
  const a = await p.create("Writer"), b = await p.create("Reader");
  await p.open({ owner:"owner", peerExecution:"all", peerTurns:2, acpIsolationVerified:true, communication:{rules:[
    { from:"owner", discover:[], send:[a.session_id,b.session_id] },
    { from:a.session_id, discover:[b.session_id], send:["owner"] },
    { from:b.session_id, discover:[a.session_id], send:["owner",a.session_id] },
  ]} });
  for (const x of [a,b]) await p.call({action:"start",session_id:x.session_id});
  for await (const e of p.events({signal:AbortSignal.timeout(10000)})) {
    if (e.type === "ready") await p.call({action:"send", target:a.target, request_id:"attempt", content:"ask Reader"});
    if (e.type === "contact" && e.contact.session_id===b.session_id) assert.ok(e.contact.can_send);
    if (e.type === "turn" && e.turn.error) assert.fail(e.turn.error);
    if (e.type === "turn" && e.turn.status==="replied") break;
  }
  assert.equal((await p.call({action:"history",target:a.target})).messages.at(-1).content, "unavailable");
  await p.close();
  assert.equal(p.rows("messages","SELECT seq FROM messages").length,2);
  assert.equal(p.rows("runtime","SELECT * FROM runs").length,1);
});

const autonomous = { publisher: "agent" as const, acpIsolationVerified: true };
async function post(p: ReturnType<typeof setup>, target: object, content: string, request_id = content) {
  for await (const e of p.events({signal:AbortSignal.timeout(12000)})) {
    if (e.type === "ready") await p.call({action:"send",target,content,request_id});
    if (e.type === "turn" && e.turn.request_id === request_id &&
        ["replied","stored_only","completed","unknown","failed"].includes(e.turn.status)) return e.turn;
  }
  assert.fail("missing turn");
}

test("自主发布 · 禁止唤醒或明确不排队时仅存储，普通追加默认排队，越权零写入", async t => {
  const p=setup(t);
  await p.open({ ...autonomous, owner:"me",replySessions:[] });
  const a=await p.create("A"), b=await p.create("B");
  await p.open({ ...autonomous,owner:"me",replySessions:[], communication:{ rules:[
    {from:"me",discover:[],send:[a.session_id]},
  ] } });
  const send={ action:"send",target:a.target,content:"silent",request_id:"stopped" };
  const first=await p.call({...send,wake:false});
  assert.deepEqual([first.status, first.notice, first.stored],["stored_only","offline",true]);
  await assert.rejects(p.call({...send,request_id:"denied",target:b.target}),/forbidden/);
  const online=await p.call({action:"start",session_id:a.session_id});
  assert.equal(online.can_send,true);
  assert.equal(online.reply_allowed,false);
  assert.deepEqual(await p.call(send),first);
  await p.call({...send,content:"slow",request_id:"busy"});
  const busy=await p.call({...send,request_id:"another",queue:false});
  assert.deepEqual([busy.status,busy.notice],["stored_only","session_busy"]);
  assert.equal((await p.call({...send,request_id:"more"})).status,"queued");
  const saved = await p.call({...send,request_id:"only",delivery_only:true});
  assert.deepEqual([saved.status,saved.notice],["stored_only","session_busy"]);
  await p.close();
  assert.equal(p.rows("messages","SELECT id FROM messages").length,5);
  assert.equal(p.rows("runtime","SELECT run_id FROM runs").length,2);
});

test("自主发布 · 零额度允许发送，有额度允许按需连接并双向接力", async t => {
  for (const limit of [0,2,1]) {
    const p=setup(t);
    await p.open({...autonomous,peerExecution:"all", peerTurns:limit,replySessions:[]});
    const a=await p.create("A"), b=await p.create("B");
    if (limit===2) await p.call({action:"stop", session_id:b.session_id});
    const result=await post(p,a.target,"forward B");
    assert.equal(result.notice,limit===2?null:"peer_turn_limit");
    const history=await p.call({action:"history",target:b.target,view:"session"});
    const peer=history.messages.filter((m:any)=>m.peer);
    assert.equal(peer.length,limit ? 2 : 1);
    assert.equal(peer[0].peer.from,a.session_id);
    if (limit) {
      assert.equal(peer[1].reply_to,peer[0].id);
      assert.deepEqual(history.messages.map((m:any)=>m.content),["question","greeting","answer"]);
    }
    await p.close();
    assert.equal(p.rows("runtime","SELECT status FROM runs").length,limit+1);
  }
});

test("自主投信 · 其他请求占用收件人不抢占，撤销发信后不可绕过",async t=>{
  const p=setup(t);
  await assert.rejects(p.open({publisher:"on"}), /invalid_publisher/);
  await assert.rejects(p.open({publisher:"agent"}), /acp_isolation_required/);
  await p.open({...autonomous,peerExecution:"all", peerTurns:3});
  const a=await p.create("A"), b=await p.create("B");
  await p.call({action:"send",target:b.target,content:"slow",request_id:"other"});
  const sent=await post(p,a.target,"forward B");
  assert.equal(sent.notice,"peer_busy");
  await p.open({...autonomous,peerExecution:"all", peerTurns:3,grants:{sessions:[{session_id:a.session_id,enabled:["discover","reply"]}]}});
  for(const who of [a,b]) await p.call({action:"start",session_id:who.session_id});
  await post(p,a.target,"forward B","revoked");
  await p.close();
  assert.equal(p.rows("messages",'SELECT "from" FROM messages').filter(row=>row.from===a.session_id).length,1);
  assert.equal(p.rows("runtime","SELECT status FROM runs").length,3);
});

test("自主发布 · 自发两封、静默、普通输出、主动回复和重复提交，不产生后台代答", async t => {
  const p=setup(t);
  await p.open(autonomous);
  const a=await p.create("A");
  for (const content of ["two","silent","ordinary"]) {
    const turn=await post(p,a.target,content);
    assert.deepEqual([turn.publisher,turn.status,turn.reply_id], ["agent","completed",null]);
  }
  const command={action:"send",target:a.target,content:"echo",request_id:"echo"};
  const done=await post(p,a.target,"echo");
  assert.equal(done.status,"replied");
  const history=await p.call({action:"history",target:a.target});
  assert.deepEqual(history.messages.map((m:any)=>m.content),["two","one","two","silent","ordinary","echo","echo"]);
  assert.equal(history.messages.at(-1).id,done.reply_id);
  assert.equal(history.messages.at(-1).reply_to,done.message_id);
  await p.open();
  assert.deepEqual(await p.call(command),done);
  assert.deepEqual(await p.call({action:"history",target:a.target}),history);
  await p.close();
  assert.equal(p.rows("runtime","SELECT status FROM runs").length,4);
});

test("自主发布 · 跨会话自主问候、回复原信、向原用户回信，重启保留完整关联",async t=>{
  const p=setup(t);
  await p.open({...autonomous,peerExecution:"all", peerTurns:2});
  const a=await p.create("A"), b=await p.create("B");
  const turn=await post(p,a.target,"forward B");
  assert.equal(turn.status,"replied");
  const user=await p.call({action:"history",target:a.target});
  assert.deepEqual(user.messages.map((m:any)=>m.content),["forward B","heard"]);
  const timeline=await p.call({action:"history",target:b.target,view:"session"});
  assert.deepEqual(timeline.messages.map((m:any)=>m.content),["question","greeting","answer"]);
  assert.equal(timeline.messages[2].reply_to,timeline.messages[0].id);
  assert.equal(user.messages[1].reply_to,user.messages[0].id);
  await p.open({...autonomous,peerTurns:0});
  assert.deepEqual(await p.call({action:"turn",request_id:"forward B"}),turn);
  await p.close();
  assert.equal(p.rows("runtime","SELECT status FROM runs").length,3);
});

test("自主发布 · 仅投信不自动执行，即使目标已空闲。重提同号不改变意图", async t => {
  const p=setup(t);
  await p.open(autonomous);
  const a=await p.create("A");
  const command={action:"send",target:a.target,content:"echo",request_id:"once"};
  await assert.rejects(p.call({...command,delivery_only:true,wake:true}),/invalid_request/);
  const first=await p.call({...command,delivery_only:true});
  assert.deepEqual([first.status,first.notice],["stored_only","delivery_only"]);
  assert.deepEqual(await p.call(command),first);
  await p.close();
  assert.equal(p.rows("runtime","SELECT status FROM runs").length,0);
});

test("自主发布 · 丢失发送确认不会代答或重跑，真实收件与执行结果分别保留", async t => {
  const p=setup(t);
  await p.open({...autonomous, owner:"me"});
  const a=await p.create("A");
  let dropped=0;
  const transmit=WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype,"send",function(this: WebSocket,...args:Parameters<typeof transmit>){
    const packet=JSON.parse(String(args[0]));
    if(packet.type==="stored" && packet.message.to==="me" && !dropped++){
      this.terminate();
      return;
    }
    return Reflect.apply(transmit,this,args);
  });
  const result=await post(p,a.target,"echo");
  assert.equal(result.notice,"delivery_unconfirmed");
  assert.equal(dropped,1);
  await p.open({...autonomous,owner:"me"});
  const turn=await p.call({action:"send",target:a.target,content:"echo",request_id:"echo"});
  const {messages}=await p.call({action:"history",target:a.target});
  assert.equal(messages.length,2);
  assert.deepEqual([turn.status,turn.reply_id,messages[1].reply_to],["replied",messages[1].id,messages[0].id]);
  await p.close();
  assert.equal(p.rows("runtime","SELECT status FROM runs").length,1);
});

test("自主通信 · 只撤掉 send 仍能回旧信，撤掉目标授权同时阻断新信和旧信回复", async t => {
  const p = setup(t);
  const options = { ...autonomous, owner: "me", peerTurns: 0 };
  await p.open(options);
  const a = await p.create("A"), b = await p.create("B");
  const start = async () => {
    for (const { session_id } of [a, b]) await p.call({ action: "start", session_id });
  };
  const letters = async () => (await p.call({ action: "history", target: b.target, view: "session" }))
    .messages.filter((m: { peer?: unknown }) => m.peer);
  await post(p, a.target, "forward B");
  const [original] = await letters();
  assert.equal(original.peer.from, a.session_id);
  const answer = "answer-old " + original.id;

  await p.open({ ...options, grants: { sessions: [{ session_id: b.session_id, enabled: ["discover", "reply"] }] } });
  await start();
  await post(p, b.target, "forward A", "no-send");
  assert.equal((await letters()).length, 1);
  await post(p, b.target, answer, "allowed");
  const permitted = await letters();
  assert.equal(permitted.length, 2);
  assert.equal(permitted[1].reply_to, original.id);
  assert.equal(permitted[1].peer.to, a.session_id);

  await p.open({ ...options, communication: { rules: [
    { from: "me", discover: [], send: [a.session_id, b.session_id] },
    { from: a.session_id, discover: [], send: ["me", b.session_id] },
    { from: b.session_id, discover: ["me", a.session_id], send: ["me"] },
  ] } });
  await start();
  for (const content of [answer, "forward A"]) {
    const turn = await post(p, b.target, content, "blocked-" + content);
    assert.equal(turn.status, "completed");
  }
  assert.deepEqual(await letters(), permitted);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 5);
});

test("请求活动 · 后台代答按原请求关联两次通信和三次执行，重复查询、重启和重复提交均不触发新执行", async t => {
  const p = setup(t);
  const options = { acpIsolationVerified: true, peerExecution:"all", peerTurns: 4 };
  await p.open(options);
  const a = await p.create("Editor"), b = await p.create("Reviewer");
  const request_id = "activity-roundtrip";
  const send = { action: "send", target: a.target, request_id, content: "ask Reviewer" };
  const read = () => p.call({ action: "request_activity", request_id, view: "session" });
  await p.finish(request_id, send);
  const turn = await p.call({ action: "turn", request_id });
  const { messages } = await p.call({ action: "history", target: a.target, view: "session" });
  assert.equal(messages.length, 4);
  const [input, question, answer, output] = messages;
  assert.deepEqual([turn.status, turn.message_id, turn.reply_id, output.reply_to],
    ["replied", input.id, output.id, input.id]);
  assert.deepEqual([question.reply_to, answer.reply_to], [null, question.id]);

  const activity = await read();
  assert.deepEqual([activity.request_id, activity.state, activity.attempts.length], [request_id, "closed", 2]);
  const [first, second] = activity.attempts;
  for (const item of activity.attempts) assert.ok(typeof item.id === "string" && item.id.length);
  assert.notEqual(first.id, second.id);
  assert.deepEqual([first.parent_id, second.parent_id], [null, first.id]);
  for (const [item, letter, action] of [[first, question, "send"], [second, answer, "reply"]]) {
    assert.deepEqual([item.action, item.from, item.to, item.message_id, item.reply_to],
      [action, letter.peer.from, letter.peer.to, letter.id, letter.reply_to]);
    assert.deepEqual([item.delivery, item.received, item.relay, item.reason], ["stored", true, "scheduled", null]);
  }

  for (let i = 1; i < 10; ++i) assert.deepEqual(await read(), activity);
  await p.open(options);
  assert.deepEqual(await read(), activity);
  assert.deepEqual(await p.call(send), turn);
  assert.deepEqual(await read(), activity);
  await p.close();
  assert.deepEqual(p.rows("messages", "SELECT id FROM messages ORDER BY seq").map(r => r.id),
    [input.id, question.id, answer.id, output.id]);
  const runs = p.rows("runtime", "SELECT run_id, session_id, status FROM runs ORDER BY rowid");
  assert.deepEqual(runs.map(r => r.session_id), [a.session_id, b.session_id, a.session_id]);
  assert.deepEqual(runs.map(r => r.status), ["completed", "completed", "completed"]);
  assert.deepEqual([activity.root_run, first.run, second.run].map(r => [r.run_id, r.session_id, r.status]),
    runs.map(r => [r.run_id, r.session_id, r.status]));
});

function readActivity(p: ReturnType<typeof setup>, request_id: string) {
  return p.call({ action: "request_activity", request_id, view: "session" });
}

test("工具经历 · 逐轮核对普通输出、审批、MCP 动作与保存证据，重启不串号", async t => {
  const p = setup(t);
  const options = { acpIsolationVerified:true, peerExecution:"all", peerTurns:2 };
  const logDirectory = join(p.directory,"logs");
  await p.open({...options,logDirectory});
  const a = await p.create("Editor"), b = await p.create("Reviewer");
  const request_id = "observe-roundtrip";
  await p.ask(a.target,request_id,"ask Reviewer");
  const before = await readActivity(p,request_id);
  const [sent,replied] = before.attempts;
  assert.equal(before.tool_activity?.state,"closed");
  const [first,peer,followup] = before.tool_activity.runs;
  assert.deepEqual([first.run_id,peer.run_id,followup.run_id],
    [before.root_run.run_id,sent.run.run_id,replied.run.run_id]);
  assert.equal(peer.session_id,b.session_id);
  assert.deepEqual([first.output,peer.output,followup.output],[true,true,true]);
  assert.deepEqual(peer.tools.map((x:{approval:string})=>x.approval),["denied","denied","allowed"]);
  assert.equal(peer.tools.at(-1).name,"reply");
  assert.equal(peer.actions.length,1);
  const [action] = peer.actions;
  assert.deepEqual([action.name,action.status,action.attempt_id],["reply","completed",replied.id]);
  assert.equal(first.actions.at(-1).attempt_id,sent.id);
  assert.notEqual(action.id,peer.tools.at(-1).id);
  assert.doesNotMatch(JSON.stringify(before.tool_activity),/calculate|answered|permission-|Bash|ask Reviewer/);
  await p.open(options);
  const logs = readdirSync(logDirectory).flatMap(f=>readFileSync(join(logDirectory,f),"utf8")
    .trim().split("\n").map(line=>JSON.parse(line)));
  const logged = logs.filter(r=>r.operation === "action.reply" && r.requestId === action.id);
  assert.equal(logged.length,1);
  assert.deepEqual([logged[0].sessionId,logged[0].status],[b.session_id,"completed"]);
  assert.doesNotMatch(JSON.stringify(logged),/calculate|answered|permission-|Bash|ask Reviewer/);
  assert.deepEqual(await readActivity(p,request_id),before);
  await p.open({sessions:[a.session_id]});
  const hidden = await readActivity(p,request_id);
  assert.equal(hidden.tool_activity,undefined);
  assert.doesNotMatch(JSON.stringify(hidden),new RegExp(b.session_id));
});

test("工具经历 · 未申请审批、审批被拒、参数错误、找不到原消息和仅输出文字分别记录", async t => {
  const p = setup(t);
  await p.open({instances:{ inspect: driver("fixtures/peer-acp.ts","permissions") }});
  const a = await p.create("Editor","inspect");
  for (const [request,content] of [
    ["plain","local text"],
    ["denied",JSON.stringify({action:"reply",args:{content:"sensitive-value"},ask:true})],
    ["invalid",JSON.stringify({action:"reply",args:{content:"sensitive-value"}})],
    ["missing",JSON.stringify({action:"reply",args:{content:"sensitive-value",reply_to:"missing-reference"}})],
  ]) {
    await p.ask(a.target,request,content);
    const result = await readActivity(p,request);
    assert.equal(result.tool_activity?.state,"closed");
    assert.deepEqual(result.attempts,[]);
    const [run] = result.tool_activity.runs;
    assert.equal(run.output,true);
    if(request === "denied") {
      assert.equal(run.tools[0].approval,"denied");
      assert.equal(run.actions.length,0);
    } else if (request === "plain") {
      assert.deepEqual([run.tools,run.actions],[[],[]]);
    } else {
      assert.equal(run.tools.length,0);
      const [action] = run.actions;
      assert.deepEqual([action.name,action.stage,action.status],["reply","prepare","rejected"]);
      if (request === "invalid") assert.equal(action.error,"invalid_request");
      else assert.equal(action.error,"message_unavailable");
    }
    assert.doesNotMatch(JSON.stringify(result),/sensitive-value|missing-reference|local text/);
  }
});

test("请求活动 · 同向同文和反向请求各自关联原执行，撤销发送权限后保留历史，隐藏会话后不展示关联", async t => {
  const p = setup(t);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 });
  const a = await p.create("Blue"), b = await p.create("Green"), c = await p.create("Red");
  const request_id = "first";
  await p.ask(a.target, request_id, "ask Green");
  const original = await readActivity(p, request_id);
  await p.ask(a.target, "again", "ask Green");
  await p.ask(b.target, "reverse", "ask Blue");
  await p.ask(c.target, "other", "ask Blue");
  const timeline = await p.call({ action: "history", target: a.target, view: "session" });
  const peers = timeline.messages.filter((m: { peer?: unknown }) => m.peer);
  assert.equal(peers.length, 8);
  const ids = new Set<string>();
  for (const [index, id] of [request_id, "again", "reverse", "other"].entries()) {
    const { attempts, root_run } = await readActivity(p, id);
    assert.deepEqual(attempts.map((x: { message_id: string | null }) => x.message_id),
      peers.slice(index * 2, index * 2 + 2).map((m: { id: string }) => m.id));
    for (const run of [root_run, attempts[0].run, attempts[1].run]) ids.add(run.run_id);
  }
  assert.equal(ids.size, 12);
  assert.deepEqual(await readActivity(p, request_id), original);
  await assert.rejects(p.call({ action: "request_activity", request_id }), /invalid_request/);
  await assert.rejects(p.call({ action: "request_activity", request_id, view: "personal" }), /invalid_request/);
  await assert.rejects(readActivity(p, "no-such-request"), /not_found/);

  await p.open({ communication: { rules: [] } });
  assert.deepEqual(await readActivity(p, request_id), original);
  const retained = await readActivity(p, "other");
  await p.open({ sessions: [a.session_id, c.session_id] });
  assert.deepEqual(await readActivity(p, request_id),
    { request_id, state: "closed", root_run: original.root_run, attempts: [] });
  assert.deepEqual(await readActivity(p, "other"), retained);
  await assert.rejects(readActivity(p, "reverse"), /not_found/);
  await assert.rejects(readActivity(p, "no-such-request"), /not_found/);
  await p.open();
  assert.deepEqual(await readActivity(p, request_id), original);
  await p.close();
  assert.deepEqual(new Set(p.rows("runtime", "SELECT run_id FROM runs").map(r => r.run_id)), ids);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 16);
});

test("请求活动 · 活动库损坏不影响协作，使用空库时不从历史推断或重放活动", async t => {
  const p = setup(t);
  const path = join(p.directory, "activity.sqlite3");
  const marker = "not an activity database";
  writeFileSync(path, marker);
  const options = { acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 };
  await p.open(options);
  const a = await p.create("Writer");
  await p.create("Reader");
  const request_id = "no-ledger";
  const send = { action: "send", request_id, target: a.target, content: "ask Reader" };
  const turn = await p.finish(request_id, send);
  assert.equal(turn.status, "replied");
  const history = () => p.call({ action: "history", target: a.target, view: "session" });
  const before = await history();
  assert.equal(before.messages.length, 4);
  const failed = await readActivity(p, request_id);
  assert.deepEqual([failed.state, failed.attempts], ["unavailable", []]);
  await p.close();
  assert.equal(readFileSync(path, "utf8"), marker);
  const { rename } = await import("node:fs/promises");
  await rename(path, path + ".damaged");
  await p.open(options);
  const old = await readActivity(p, request_id);
  assert.deepEqual([old.state, old.attempts], ["untracked", []]);
  assert.deepEqual(await p.call(send), turn);
  assert.deepEqual(await history(), before);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 3);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 4);
});

test("请求活动 · 不同用户请求复用工具发送编号时，后续请求不关联此前的收件、执行或回复", async t => {
  const p = setup(t);
  const sender = driver("fixtures/peer-acp.ts", "repeat-send");
  const options = { ...autonomous, owner: "me", peerExecution:"all", peerTurns: 2, instances: { ...instances, sender } };
  await p.open(options);
  const a = await p.create("Author", "sender"), b = await p.create("Reader");
  const one = await post(p, a.target, "forward Reader", "one");
  assert.equal(one.status, "replied");
  const original = await readActivity(p, "one");
  const again = await post(p, a.target, "forward Reader", "two");
  assert.equal(again.reply_id, null);
  const { messages } = await p.call({ action: "history", target: b.target, view: "session" });
  const peers = messages.filter((m: { peer?: unknown }) => m.peer);
  assert.equal(peers.length, 2);
  assert.equal(peers[1].reply_to, peers[0].id);
  const notices = (await p.call({ action: "history", target: b.target })).messages;
  assert.deepEqual(notices.map((m: { content: string }) => m.content), ["greeting"]);
  const { messages: personal } = await p.call({ action: "history", target: a.target });
  assert.deepEqual(personal.map((m: { id: string }) => m.id), [one.message_id, one.reply_id, again.message_id]);
  assert.equal(personal[1].reply_to, one.message_id);
  assert.equal(original.attempts.length, 4);
  const [sent, greeting, reply, published] = original.attempts;
  assert.deepEqual([sent.message_id, sent.received, reply.message_id], [peers[0].id, true, peers[1].id]);
  assert.deepEqual([sent.run.session_id, reply.run.session_id, reply.parent_id, reply.reply_to],
    [b.session_id, a.session_id, sent.id, sent.message_id]);
  assert.deepEqual([greeting.action, greeting.from, greeting.parent_id, greeting.message_id, greeting.reply_to],
    ["send", b.session_id, sent.id, notices[0].id, null]);
  assert.deepEqual([published.action, published.from, published.parent_id, published.message_id, published.reply_to],
    ["reply", a.session_id, reply.id, one.reply_id, one.message_id]);
  for (const message of [greeting, published]) {
    assert.deepEqual([message.to, message.delivery, message.received, message.relay, message.run],
      ["me", "stored", null, "not_requested", null]);
  }
  const duplicate = await readActivity(p, "two");
  assert.notEqual(duplicate.root_run.run_id, original.root_run.run_id);
  assert.equal(duplicate.attempts.length, 1);
  const [item] = duplicate.attempts;
  assert.deepEqual([item.delivery, item.message_id, item.parent_id, item.received, item.run],
    ["stored", sent.message_id, null, null, null]);
  assert.notEqual(item.relay, "scheduled");
  // 发起会话给用户的回复仍在个人历史中。隐藏中间会话后，相关的下游活动也应隐藏。
  await p.open({ ...options, sessions: [a.session_id] });
  assert.deepEqual(await readActivity(p, "one"),
    { request_id: "one", state: original.state, root_run: original.root_run, attempts: [] });
  assert.deepEqual((await p.call({ action: "history", target: a.target })).messages, personal);
  await p.open(options);
  assert.deepEqual(await readActivity(p, "one"), original);
  assert.deepEqual(await readActivity(p, "two"), duplicate);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 4);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 6);
});

for (const publisher of ["host", "agent"] as const) {
  for (const reason of ["peer_busy", "peer_offline", "peer_turn_limit"] as const) {
    test(`请求活动 · ${publisher} 在 ${reason} 时允许保存，单独核对接力受阻的方向与原因`, async t => {
      const p = setup(t);
      const blocker = driver("fixtures/peer-acp.ts", "gated-cancel");
      const limited = reason === "peer_turn_limit";
      await p.open({ publisher, owner: "me", acpIsolationVerified: true, peerExecution:"all", peerTurns: limited ? 1 : 2,
        runTimeoutMs: 8000, instances: { ...instances, blocker } });
      const a = await p.create("Source"), b = await p.create("Target", "blocker");
      if (reason === "peer_offline") {
        await p.call({ action: "stop", session_id: b.session_id });
        // Cold alone is recoverable. A corrupt checkpoint really prevents receiving.
        const cursor = createHash("sha256").update(b.session_id).digest("hex") + ".cursor";
        writeFileSync(join(p.directory,cursor), "invalid");
      }
      if (reason === "peer_busy") {
        await p.call({ action: "send", request_id: "occupied", target: b.target, content: "hold" });
      }
      const agent = publisher === "agent";
      const request_id = "attempt";
      try {
        const turn = await post(p, a.target, agent ? "forward Target" : "ask Target", request_id);
        assert.equal(turn.status,agent ? "completed" : "replied");
        assert.equal(turn.notice, reason);
        const { attempts } = await readActivity(p, request_id);
        const { messages } = await p.call({ action: "history", target: b.target, view: "session" });
        const peers = messages.filter((m: { peer?: unknown }) => m.peer);
        assert.equal(peers.length, Number(limited) + 1);
        assert.equal(attempts.length, limited ? (agent ? 3 : 2) : 1);
        if (limited) {
          const [first] = attempts;
          assert.deepEqual([first.message_id, first.received, first.relay, first.run.session_id],
            [peers[0].id, true, "scheduled", b.session_id]);
          if (agent) {
            const [question, greeting, answer] = messages;
            assert.equal(greeting.content, "greeting");
            assert.equal(answer.reply_to, question.id);
            const notice = attempts[1];
            assert.deepEqual([notice.action, notice.parent_id, notice.from, notice.to, notice.message_id],
              ["send", first.id, b.session_id, "me", greeting.id]);
            assert.deepEqual([notice.delivery, notice.relay, notice.run], ["stored", "not_requested", null]);
          }
        }
        const last = attempts.at(-1);
        assert.deepEqual([last.from, last.to, last.action, last.parent_id],
          limited ? [b.session_id, a.session_id, "reply", attempts[0].id] :
            [a.session_id, b.session_id, "send", null]);
        assert.deepEqual([last.delivery, last.message_id, last.received, last.relay, last.reason, last.run],
          ["stored", peers.at(-1).id, reason === "peer_offline" ? null : true, "blocked", reason, null]);
      } finally {
        if (reason === "peer_busy") await p.call({ action: "cancel", request_id: "occupied" });
      }
      await p.close();
      assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, reason === "peer_offline" ? 1 : 2);
    });
  }
}

test("请求活动 · 零额度只阻止追加执行，跨请求回复保留对原消息的引用并归入当前请求", async t => {
  const p = setup(t);
  await p.open({ ...autonomous, peerTurns: 0 });
  const a = await p.create("Desk"), b = await p.create("Lab");
  await post(p, a.target, "forward Lab", "send-once");
  const history = async () => (await p.call({ action: "history", target: a.target, view: "session" }))
    .messages.filter((m: { peer?: unknown }) => m.peer);
  const [question] = await history();
  const first = await readActivity(p, "send-once");
  await post(p, b.target, "answer-old " + question.id, "later-reply");
  const peers = await history();
  assert.equal(peers.length, 2);
  assert.equal(peers[1].reply_to, peers[0].id);
  const second = await readActivity(p, "later-reply");
  for (const [i, report] of [first, second].entries()) {
    assert.equal(report.attempts.length, 1);
    const [attempt] = report.attempts;
    assert.deepEqual([attempt.action, attempt.parent_id, attempt.message_id, attempt.reply_to],
      [i ? "reply" : "send", null, peers[i].id, peers[i].reply_to]);
    assert.deepEqual([attempt.delivery, attempt.relay, attempt.reason, attempt.run],
      ["stored", "blocked", "peer_turn_limit", null]);
  }
  assert.deepEqual(await readActivity(p, "send-once"), first);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 2);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 4);
});

test("请求活动 · 网关已保存但回执丢失，历史和补收不能替代确认或授权执行", async t => {
  const p = setup(t);
  const options = { ...autonomous, peerExecution:"all", peerTurns: 2 };
  await p.open(options);
  const a = await p.create("Source"), b = await p.create("Target");
  let dropped = 0;
  const transmit = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    if (frame.type === "stored" && frame.message.to === b.session_id && !dropped++) {
      this.terminate();
      return;
    }
    return Reflect.apply(transmit, this, args);
  });
  const request_id = "ack-lost";
  const turn = await post(p, a.target, "forward Target", request_id);
  assert.equal(dropped, 1);
  assert.equal(turn.notice, "delivery_unconfirmed");
  const { messages } = await p.call({ action: "history", target: b.target, view: "session" });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].peer.from, a.session_id);
  const activity = await readActivity(p, request_id);
  assert.equal(activity.attempts.length, 1);
  const [item] = activity.attempts;
  assert.deepEqual([item.delivery, item.message_id, item.received, item.run], ["unconfirmed", null, null, null]);
  await p.open(options);
  await p.call({ action: "start", session_id: b.session_id });
  assert.deepEqual(await readActivity(p, request_id), activity);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 1);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 2);
});

test("请求活动 · 消息先于回执到达，待确认期间查询不能误报收件或重复接力", async t => {
  const p = setup(t);
  await p.open({ acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 });
  const a = await p.create("Writer"), b = await p.create("Reader");
  const transmit = WebSocket.prototype.send;
  let release: (() => void) | undefined;
  t.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof transmit>) {
    const frame = JSON.parse(String(args[0]));
    if (frame.type === "stored" && frame.message.to === b.session_id && !release) {
      release = () => Reflect.apply(transmit, this, args);
      return;
    }
    return Reflect.apply(transmit, this, args);
  });
  const request_id = "delayed";
  const command = { action: "send", request_id, target: a.target, content: "ask Reader" };
  let attemptId: string | undefined, letterId: string | undefined;
  try {
    for await (const e of p.events({ view: "session", signal: AbortSignal.timeout(8000) })) {
      if (e.type === "ready") await p.call(command);
      if (e.type !== "peer_message" || e.message.peer.direction !== "incoming") continue;
      const pending = await readActivity(p, request_id);
      assert.deepEqual([pending.state, pending.attempts.length], ["recording", 1]);
      const [item] = pending.attempts;
      assert.deepEqual([item.delivery, item.message_id, item.received, item.run], ["pending", null, null, null]);
      attemptId = item.id;
      letterId = e.message.id;
      break;
    }
  } finally { release?.(); }
  assert.ok(attemptId && letterId);
  await p.finish(request_id, command);
  const { attempts } = await readActivity(p, request_id);
  assert.equal(attempts.length, 2);
  assert.deepEqual([attempts[0].id, attempts[0].message_id, attempts[0].received, attempts[1].parent_id],
    [attemptId, letterId, true, attemptId]);
  await p.close();
  assert.equal(p.rows("runtime", "SELECT run_id FROM runs").length, 3);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 4);
});

test("请求活动 · 中断已开始的接力后提示记录不完整，保留原执行的未知状态且不重复执行", async t => {
  const p = setup(t);
  const peer = driver("fixtures/peer-acp.ts", "hold-relay");
  const child = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
    cwd: p.directory, stdio: ["ignore", "pipe", "inherit"],
    env: childEnvironment({ HUBDEK_HOME: p.directory, HUBDEK_INSTANCES: JSON.stringify({ peer }),
      PRODUCT_ACP_ISOLATION_VERIFIED: "1", PRODUCT_PEER_EXECUTION: JSON.stringify("all"), PRODUCT_PEER_TURNS: "2" }),
  });
  const done = once(child, "exit");
  const request_id = "interrupted";
  let command: object, messageId: string | undefined;
  let witness: { session_id: string, run_id: string } | undefined;
  try {
    assert.equal(String((await Promise.race([once(child.stdout, "data"), done]))[0]).trim(), '{"status":"ready"}');
    const a = await p.create("Writer"), b = await p.create("Reader");
    command = { action: "send", request_id, target: a.target, content: "ask Reader" };
    for await (const e of p.events({ signal: AbortSignal.timeout(10000) })) {
      if (e.type === "ready") await p.call(command);
      if (e.type !== "contact" || e.contact.session_id !== b.session_id || e.contact.state !== "running") continue;
      const live = await readActivity(p, request_id);
      const [sent] = live.attempts;
      assert.deepEqual([live.state, sent.delivery, sent.received, sent.relay],
        ["recording", "stored", true, "scheduled"]);
      const { last_run } = await p.call({ action: "inspect", session_id: b.session_id });
      assert.equal(last_run.status, "running");
      witness = { session_id: b.session_id, run_id: last_run.run_id };
      messageId = sent.message_id;
      break;
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await done;
  }
  assert.ok(messageId && witness);
  await p.open({ instances: { peer }, acpIsolationVerified: true, peerExecution:"all", peerTurns: 2 });
  const recovered = await readActivity(p, request_id);
  assert.deepEqual([recovered.state, recovered.root_run.status, recovered.attempts.length], ["partial", "unknown", 1]);
  const [sent] = recovered.attempts;
  assert.deepEqual([sent.message_id, sent.received, sent.relay], [messageId, true, "scheduled"]);
  assert.equal((await p.call(command)).status, "unknown");
  assert.deepEqual(await readActivity(p, request_id), recovered);
  await p.close();
  assert.deepEqual(p.rows("runtime", "SELECT status FROM runs").map(r => r.status), ["unknown", "unknown"]);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 2);
  const childRun = p.rows("runtime", "SELECT run_id, session_id, status FROM runs ORDER BY rowid")[1];
  assert.deepEqual([childRun.run_id, childRun.session_id, childRun.status], [witness.run_id, witness.session_id, "unknown"]);
  assert.deepEqual([sent.run?.run_id, sent.run?.session_id, sent.run?.status],
    [childRun.run_id, childRun.session_id, childRun.status]);
});

test("请求活动 · 仅保存时不执行，撤销发送工具权限后不虚构尝试，查询拒绝客户端指定的身份", async t => {
  const p = setup(t);
  const options = { ...autonomous, peerExecution:"all", peerTurns: 2 };
  await p.open(options);
  const a = await p.create("Author"), b = await p.create("Lab");
  const send = { action: "send", target: a.target, content: "forward Lab", request_id: "only" };
  assert.equal((await p.call({ ...send, delivery_only: true })).status, "stored_only");
  const stored = await readActivity(p, "only");
  assert.deepEqual([stored.root_run, stored.attempts], [null, []]);
  await p.open({ ...options, grants: { sessions: [{ session_id: a.session_id, enabled: ["discover", "reply"] }] } });
  for (const { session_id } of [a, b]) await p.call({ action: "start", session_id });
  const request_id = "revoked";
  const turn = await post(p, a.target, send.content, request_id);
  assert.deepEqual([turn.status, turn.reply_id], ["completed", null]);
  const report = await readActivity(p, request_id);
  assert.deepEqual([report.root_run.status, report.attempts], ["completed", []]);
  assert.doesNotMatch(JSON.stringify(report), /forward Lab|input_hash|release_ref/);
  const query = { action: "request_activity", request_id, view: "session" };
  for (const extra of [{ owner: "someone-else" }, { session_id: b.session_id }, { run_id: report.root_run.run_id }]) {
    await assert.rejects(p.call({ ...query, ...extra }), /invalid_request/);
  }
  assert.deepEqual((await p.call({ action: "history", target: b.target, view: "session" })).messages, []);
  assert.deepEqual(await readActivity(p, "only"), stored);
  assert.equal((await p.call(send)).status, "stored_only");
  await p.close();
  assert.deepEqual(p.rows("runtime", "SELECT run_id FROM runs").map(r => r.run_id), [report.root_run.run_id]);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 2);
});

async function pauseAfterGreeting(p: ReturnType<typeof setup>, request_id: string) {
  const a = await p.create("Author"), b = await p.create("Reader");
  const send = { action: "send", request_id, target: a.target, content: "forward Reader" };
  const sent = (async () => {
    for await (const change of watch(p.directory, { signal: AbortSignal.timeout(10000) })) {
      if (change.filename === "resume.sent") return;
    }
    assert.fail("未收到独立通知的发送回执");
  })();
  await p.call(send);
  await sent;
  const { messages } = await p.call({ action: "history", target: b.target, view: "session" });
  assert.deepEqual(messages.map((m: { content: string }) => m.content), ["question", "greeting"]);
  const { last_run } = await p.call({ action: "inspect", session_id: b.session_id });
  assert.equal(last_run.status, "running");
  return { a, b, send, messages, run_id: last_run.run_id };
}

test("请求活动 · 接力会话已向用户发送通知，执行中和进程中断后均保留该动作及执行依据", async t => {
  const p = setup(t);
  const peer = { ...instances.peer, args: [instances.peer.args[0], "pause-after-greeting", join(p.directory, "resume")] };
  const child = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
    cwd: p.directory, stdio: ["ignore", "pipe", "inherit"],
    env: childEnvironment({ HUBDEK_HOME: p.directory, HUBDEK_INSTANCES: JSON.stringify({ peer }),
      PRODUCT_ACP_ISOLATION_VERIFIED: "1", PRODUCT_PEER_EXECUTION: JSON.stringify("all"), PRODUCT_PEER_TURNS: "2", PRODUCT_PUBLISHER: "agent", PRODUCT_ADDRESS: "me" }),
  });
  const done = once(child, "exit");
  const request_id = "interrupt-after-notice";
  let observed: Awaited<ReturnType<typeof pauseAfterGreeting>>, live;
  try {
    assert.equal(String((await Promise.race([once(child.stdout, "data"), done]))[0]).trim(), '{"status":"ready"}');
    observed = await pauseAfterGreeting(p, request_id);
    live = await readActivity(p, request_id);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await done;
  }
  await p.open({ ...autonomous, owner: "me", instances: { peer }, peerExecution:"all", peerTurns: 2 });
  const restored = await readActivity(p, request_id);
  const { a, b, send, messages, run_id } = observed;
  const turn = await p.call({ action: "turn", request_id });
  assert.deepEqual(await p.call(send), turn);
  assert.deepEqual(await readActivity(p, request_id), restored);
  await p.close();
  assert.deepEqual(p.rows("messages", "SELECT id FROM messages ORDER BY seq").map(r => r.id),
    [turn.message_id, messages[0].id, messages[1].id]);
  const runs = p.rows("runtime", "SELECT run_id, status FROM runs ORDER BY rowid");
  assert.equal(runs.length, 2);
  assert.deepEqual([runs[1].run_id, runs[1].status], [run_id, "unknown"]);
  assert.deepEqual([live, restored].map(x => [x.state, x.attempts.length, x.attempts[0]?.run?.status]),
    [["recording", 2, "running"], ["partial", 2, "unknown"]]);
  assert.equal(restored.tool_activity.state,"partial");
  for (const report of [live, restored]) {
    const [question, greeting] = report.attempts;
    const peerRun = report.tool_activity.runs.find((r: {run_id:string})=>r.run_id === run_id);
    assert.equal(peerRun.output,null);
    assert.equal(peerRun.finished,false);
    assert.ok(peerRun.actions.some((a: {attempt_id?:string})=>a.attempt_id === greeting.id));
    assert.deepEqual([question.from, question.to, question.message_id, question.received, question.relay],
      [a.session_id, b.session_id, messages[0].id, true, "scheduled"]);
    assert.deepEqual([question.run.session_id, question.run.run_id], [b.session_id, run_id]);
    assert.deepEqual([greeting.parent_id, greeting.from, greeting.to, greeting.action, greeting.message_id],
      [question.id, b.session_id, "me", "send", messages[1].id]);
    assert.deepEqual([greeting.delivery, greeting.relay, greeting.run], ["stored", "not_requested", null]);
  }
});

test("请求活动 · 在途请求正常关闭时完成剩余接力，重启后保留收尾证据", async t => {
  const p = setup(t);
  const gate = join(p.directory, "resume");
  const peer = { ...instances.peer, args: [instances.peer.args[0], "pause-after-greeting", gate] };
  const options = { ...autonomous, owner: "me", instances: { peer }, peerExecution:"all", peerTurns: 2 };
  await p.open(options);
  const request_id = "drain-after-notice";
  const { a, b, send, messages, run_id } = await pauseAfterGreeting(p, request_id);
  assert.equal((await readActivity(p, request_id)).state, "recording");
  let closed = false;
  const closing = p.close().then(() => { closed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const closedBeforeReply = closed;
  writeFileSync(gate, "continue");
  await closing;
  assert.equal(closedBeforeReply, false);
  await p.open(options);
  const turn = await p.call({ action: "turn", request_id });
  assert.equal(turn.status, "replied");
  const history = await p.call({ action: "history", target: b.target, view: "session" });
  const [question, greeting, answer] = history.messages;
  assert.deepEqual([history.messages.length, question.id, greeting.id, answer.reply_to],
    [3, messages[0].id, messages[1].id, question.id]);
  const activity = await readActivity(p, request_id);
  assert.deepEqual([activity.state, activity.attempts.length], ["closed", 4]);
  const [sent, notice, reply, published] = activity.attempts;
  assert.deepEqual(activity.attempts.map((x: { message_id: string | null }) => x.message_id),
    [question.id, greeting.id, answer.id, turn.reply_id]);
  assert.deepEqual([sent.run.run_id, sent.run.status, reply.run.session_id, reply.run.status],
    [run_id, "completed", a.session_id, "completed"]);
  assert.deepEqual([notice.parent_id, reply.parent_id, published.parent_id, published.reply_to],
    [sent.id, sent.id, reply.id, turn.message_id]);
  assert.deepEqual(await p.call(send), turn);
  await p.close();
  assert.deepEqual(p.rows("runtime", "SELECT status FROM runs").map(r => r.status), ["completed", "completed", "completed"]);
  assert.equal(p.rows("messages", "SELECT id FROM messages").length, 5);
});

test("受管 ACP 不得用静态绑定绕过隔离，未核实正上限不得保存", async t => {
  const p = setup(t);
  const binding = "a".repeat(64);
  await assert.rejects(p.open({relayManagement:{binding,manage(){}}}),/acp_isolation_required/);
  let set!: Parameters<import("./relay-policy.ts").RelayManagement["manage"]>[0];
  await p.open({relayManagement:{binding,checkBinding:()=>true,manage(fn){set=fn;}}});
  const {version} = (await p.call({action:"contacts"})).policy;
  const edit = {expected:{version,peer_turns:0},peer_turns:1};
  assert.throws(()=>set(edit),/acp_isolation_required/);
  assert.equal((await p.call({action:"contacts"})).policy.peer_turns,0);
  set(edit,true);
  assert.equal((await p.call({action:"contacts"})).policy.peer_turns,1);
});

test("受管连接期间临时替换启动程序，恢复文件也不能让新连接继承旧确认", async t => {
  const p = setup(t);
  let set!: Parameters<import("./relay-policy.ts").RelayManagement["manage"]>[0];
  let trusted = true;
  await p.open({relayManagement:{binding:"b".repeat(64),checkBinding:()=>trusted,manage(fn){set=fn;}}});
  const {session_id} = await p.call({action:"create",title:"A",instance_id:"std",request_id:"A"});
  const budget = async () => (await p.call({action:"contacts"})).policy;
  const {version} = await budget();
  set({expected:{version,peer_turns:0},peer_turns:1},true);
  trusted = false;
  const status = await p.call({action:"start",session_id}).catch(() => null);
  trusted = true;
  assert.deepEqual([!!status?.connected,(await budget()).peer_turns],[false,0]);
  assert.equal((await p.call({action:"start",session_id})).connected,true);
});
