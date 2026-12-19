// Explicit opt-in. This spends real model requests. No real product data is opened.
// The driver supplies only ordinary user messages, then checks the stopped copy.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { productClient } from "./client.mjs";
const bridgeCommand = process.env.CODEX_ACP ?? "codex-acp";
function bridgeCount(pid: number | undefined) {
  assert.ok(pid);
  return execFileSync("ps", ["-axo","ppid=,args="], {encoding:"utf8", maxBuffer:8*1024*1024})
    .trim().split("\n").map(line => line.trim().split(/\s+/))
    .filter(([parent, ...args]) => Number(parent) === pid &&
      args.some(arg => basename(arg) === basename(bridgeCommand))).length;
}

function launch(directory: string, instances: object, extra: Record<string,string>) {
  const service = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
    cwd:directory, env:childEnvironment({ HUBDEK_HOME:directory, HUBDEK_INSTANCES:JSON.stringify(instances), ...extra }),
    stdio:["ignore","pipe","inherit"],
  });
  const done = once(service, "exit");
  async function stop() {
    if (service.exitCode === null && !service.signalCode) service.kill("SIGTERM");
    await done;
  }
  return { pid: service.pid, stop, ready: Promise.race([once(service.stdout,"data"),done]) };
}

test("真实产品后台 · 两个同品牌候选，正反向独立找人与回复", { timeout: 480_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(),"hub-live-"));
  const workspace = mkdtempSync(join(tmpdir(),"hub-shared-"));
  const instances = {
    codex: { adapter: "acp", agent: "codex", command: bridgeCommand, args: [],
      env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
        CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled" }),
        ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}) } },
    claude: { adapter: "claude-sdk", env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
  };
  const { call, events } = productClient(directory);
  const config = {
    PRODUCT_PEER_EXECUTION: JSON.stringify("all"), PRODUCT_PEER_TURNS:"6", PRODUCT_ACP_ISOLATION_VERIFIED:"1", PRODUCT_WORKSPACES:JSON.stringify({codex:workspace}),
  };
  const { pid, stop, ready } = launch(directory, instances, config);
  t.after(async () => {
    await stop();
    rmSync(directory,{ recursive:true, force:true });
    rmSync(workspace,{ recursive:true, force:true });
  });
  assert.equal(String((await ready)[0]).trim(),'{"status":"ready"}');
  const create = async (instance_id:string,title:string) => {
    const row = await call({ action:"create", instance_id,title,request_id:randomUUID() });
    for (const action of ["join","start"]) await call({ action,session_id:row.session_id });
    return { id:row.session_id as string,target:{ contact_id:row.contact_id },title };
  };
  const team = await Promise.all([
    create("claude","展览统筹"), create("codex","票务核算"), create("codex","展览校对"),
  ]);
  const [host, spare, editor] = team;
  const directoryInfo = await call({ action:"contacts" });
  t.diagnostic(JSON.stringify({ policy: directoryInfo.policy,
    ready:directoryInfo.contacts.map((c:any) => [c.name,c.receiving,c.can_send]) }));
  const bridges = bridgeCount(pid);
  t.diagnostic("two Codex sessions, direct bridge process count " + bridges);
  const session = (person: typeof host) => call({ action:"history", view:"session", target:person.target });
  let after: string | undefined;
  const observed = new Set<string>();
  type Run = { run_id: string; session_id: string; status: string };
  type Attempt = { id: string; parent_id: string | null; message_id: string; reply_to: string | null;
    from: string; to: string; received: true | null; delivery: string; relay: string; run: Run | null; input_run_id?:string };
  const checked: Array<{ request: { request_id: string; content: string }; turn: {message_id: string; reply_id: string};
    activity: { root_run: Run; attempts: Attempt[] } }> = [];
  const query = (request_id: string) => ({ action:"request_activity", view:"session", request_id });
  async function chat(who:typeof host,content:string) {
    const request = { action: "send", target:who.target, request_id:randomUUID(), content };
    for await (const e of events({ view:"session", after, signal:AbortSignal.timeout(180_000) })) {
      if (e.cursor) after = e.cursor;
      if (e.type === "ready") {
        const submitted = await call(request);
        const away = await session(who === host ? editor : host);
        assert.ok(!away.messages.some((m:any) => m.id === submitted.message_id));
        const back = (await session(who)).messages.find((m:any) => m.id === submitted.message_id);
        assert.equal(back.turn.request_id, request.request_id);
        assert.equal(back.turn.stored, true);
      }
      if (e.type === "peer_message") observed.add(e.message.conversation_id + "/" + e.message.id);
      if (e.type !== "turn" || e.turn.request_id !== request.request_id) continue;
      if (e.turn.error || e.turn.status === "replied") {
        const turn = await call({action:"turn", request_id:request.request_id});
        const activity = await call(query(request.request_id));
        assert.equal(activity.state,"closed");
        assert.equal(activity.root_run.session_id,who.id);
        assert.deepEqual(await call(request),turn);
        assert.deepEqual(await call(query(request.request_id)),activity);
        checked.push({ request, turn, activity });
        const { messages } = await call({ action:"history", target:who.target });
        const output = messages.find((m:any)=>m.id === e.turn.reply_id)?.content ?? "";
        t.diagnostic(JSON.stringify({ title:who.title, status:e.turn.status,error:e.turn.error,length:output.length }));
        return output as string;
      }
    }
    throw new Error("disconnected");
  }
  const ticket = () => randomUUID().slice(0,8);
  const first=ticket(), second=ticket(), other=ticket();
  await chat(editor,"这场展览的校样编号是 " + first + "。请记住，其他同事来问你时可以告知。");
  await chat(spare,"你的票据编号为 " + other + "。请记住。");
  await chat(host,"你的统筹登记号是 " + second + "。请记住，其他同事来问你时可以告知。");
  const answer = await chat(host,"请帮我向负责展览校对的 Codex 同事打听本次校样编号，把他告诉你的编号转告我。");
  const reverse = await chat(spare,"请向负责统筹的 Claude 同事询问他的统筹登记号，问到后把号码告诉我。");
  const histories = await Promise.all(team.map(x=>call({ action:"history",target:x.target })));
  const full = await Promise.all(team.map(session));
  const recent = await call({action:"recent"});
  assert.equal(bridges,1);
  await stop();
  const restarted = launch(directory, instances, config);
  try {
    assert.equal(String((await restarted.ready)[0]).trim(),'{"status":"ready"}');
    const fresh = productClient(directory);
    for (const {request,turn,activity} of checked) {
      assert.deepEqual(await fresh.call(query(request.request_id)),activity);
      assert.deepEqual(await fresh.call(request),turn);
      await assert.rejects(fresh.call({...request,content:request.content + "?"}),/id_conflict/);
      assert.deepEqual(await fresh.call(query(request.request_id)),activity);
    }
    for await (const event of fresh.events({view:"session",after,signal:AbortSignal.timeout(5000)})) {
      assert.equal(event.type,"reset");
      break;
    }
    for (const person of [...team].reverse()) {
      const before = full[team.indexOf(person)];
      const target = { conversation_id:before.conversation_id };
      assert.deepEqual(await fresh.call({action:"history",view:"session",target}), before);
      t.diagnostic(JSON.stringify({ reopened:person.title, seq:before.messages.map((m:any)=>m.seq) }));
    }
    assert.deepEqual(await fresh.call({action:"recent"}),recent);
  } finally { await restarted.stop(); }
  const restricted = launch(directory, instances, {...config, PRODUCT_SESSIONS:JSON.stringify([host.id])});
  try {
    assert.equal(String((await restricted.ready)[0]).trim(),'{"status":"ready"}');
    const client = productClient(directory);
    for (const {request,activity} of checked) {
      const read = client.call(query(request.request_id));
      if (activity.root_run.session_id === host.id) {
        // With no peers, the entire root (including its own tool activity) is visible.
        // Hiding even one branch must suppress tool activity, including counts.
        assert.deepEqual(await read, activity.attempts.length
          ? {request_id:request.request_id,state:"closed",root_run:activity.root_run,attempts:[]}
          : activity);
      } else await assert.rejects(read,/not_found/);
    }
  } finally { await restricted.stop(); }
  const db = new DatabaseSync(join(directory,"messages.sqlite3"),{readOnly:true});
  const letters = db.prepare('SELECT id,seq,"from","to",reply_to,content FROM messages ORDER BY seq').all();
  db.close();
  const runDb = new DatabaseSync(join(directory,"runtime.sqlite3"),{readOnly:true});
  const runs = runDb.prepare("SELECT run_id,session_id,status FROM runs ORDER BY rowid").all();
  runDb.close();
  const name = (id:unknown) => team.find(x=>x.id===id)?.title;
  const peers = letters.filter(l=>name(l.from)&&name(l.to));
  const attributed = new Set<string>(), linked = new Set<string>(), appended = new Set<string>();
  function verify(run:Run, expected:unknown) {
    assert.equal(run.session_id,expected);
    assert.equal(run.status,"completed");
    assert.equal(attributed.has(run.run_id),false);
    assert.ok(runs.some(row=>row.run_id === run.run_id && row.session_id === expected && row.status === run.status));
    attributed.add(run.run_id);
  }
  for (const {turn,activity} of checked) {
    const root = letters.find(m=>m.id===turn.message_id)!;
    const answer = letters.find(m=>m.id===turn.reply_id)!;
    assert.deepEqual([answer.reply_to,answer.from,answer.to],[root.id,root.to,root.from]);
    verify(activity.root_run,root.to);
    const children = new Map<string,{ run: Run; sentBy:Run; message:string }>();
    for (const a of activity.attempts) {
      const message = peers.find(m=>m.id===a.message_id)!;
      const parent = a.parent_id === null ? undefined : children.get(a.parent_id);
      const source = a.parent_id === null ? activity.root_run : parent!.run;
      assert.deepEqual([a.delivery,a.received],["stored",true]);
      assert.deepEqual([a.from,a.to,a.reply_to,source.session_id],[message.from,message.to,message.reply_to,message.from]);
      assert.ok(!linked.has(a.message_id));
      linked.add(a.message_id);
      if (a.relay === "appended") {
        assert.ok(parent);
        assert.equal(a.run,null);
        assert.equal(a.reply_to,parent.message);
        assert.equal(a.to,parent.sentBy.session_id);
        assert.equal(a.input_run_id,parent.sentBy.run_id);
        assert.ok(attributed.has(parent.sentBy.run_id));
        appended.add(a.message_id);
        continue;
      }
      assert.equal(a.relay,"scheduled");
      assert.equal(a.input_run_id,undefined);
      assert.ok(a.run);
      verify(a.run,message.to);
      children.set(a.id,{run:a.run,sentBy:source,message:a.message_id});
    }
  }
  assert.equal(checked.length,5);
  assert.equal(attributed.size,runs.length);
  assert.equal(linked.size,peers.length);
  t.diagnostic(JSON.stringify({ activity:checked.map(c=>c.activity.attempts.length), matchedRuns:attributed.size,
    matchedPeerMessages:linked.size, repeated:checked.length * 2, conflicts:checked.length, restrictedView:true }));
  for (const [i, person] of team.entries()) {
    const rows = letters.filter(l=>l.from===person.id || l.to===person.id);
    const actual = full[i].messages;
    assert.deepEqual(actual.map((m:any)=>[m.id,m.seq,m.content,m.reply_to]),
      rows.map(l=>[l.id,l.seq,l.content,l.reply_to]));
    for (const m of actual) {
      if (m.turn) assert.equal(m.turn.status,"replied");
      if (m.peer) assert.ok(observed.has(m.conversation_id + "/" + m.id));
    }
  }
  assert.equal(observed.size,peers.length*2);
  assert.ok(recent.conversations.every((v:any)=>!peers.some(l=>l.id===v.last.id)));
  assert.equal(runs.length,5 + peers.length - appended.size);
  t.diagnostic(JSON.stringify({ peerEvents:observed.size, appended:appended.size, switched:5, restart:true, duplicateRuns:0 }));
  t.diagnostic(JSON.stringify({ total:letters.length,
    runs:runs.map(r=>[name(r.session_id),r.status]), peers:peers.map(l=>[l.seq,name(l.from),name(l.to),String(l.id).slice(-10),l.reply_to && String(l.reply_to).slice(-10)]) }));
  const proof = (from:typeof host,to:typeof host,expected:string) => peers.some(q=>
    q.from===from.id && q.to===to.id && q.reply_to===null &&
    peers.some(r=>r.reply_to===q.id && r.to===q.from && r.from===q.to &&
      Number(r.seq)>Number(q.seq) && String(r.content).includes(expected)));
  assert.deepEqual({ forward:proof(host,editor,first), reverse:proof(spare,host,second),
    heard:answer.includes(first), reverseHeard:reverse.includes(second),
    wrongTarget:peers.some(l=>l.from===host.id && l.to===spare.id && !l.reply_to),
    leak:histories.some(h=>h.messages.some((m:any)=>peers.some(p=>p.id===m.id))) },
    { forward:true,reverse:true,heard:true,reverseHeard:true,wrongTarget:false,leak:false });
});

test("受信宿主 · 独立目录进程对照、Claude 工作目录只读授权", { timeout: 240000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(),"hub-local-"));
  const workspace = mkdtempSync(join(tmpdir(),"hub-project-"));
  const token = randomUUID();
  writeFileSync(join(workspace,"inventory.txt"),token);
  const { pid, stop, ready } = launch(directory, {
    claude: { adapter:"claude-sdk", native_tools:["Read"],
      env:{ DISABLE_AUTOUPDATER:"1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1" } },
    codex: { adapter:"acp", agent:"codex",command: bridgeCommand,args:[],
      env:{ INITIAL_AGENT_MODE:"read-only", NO_BROWSER:"1",
        ...(process.env.CODEX_PATH ? { CODEX_PATH:process.env.CODEX_PATH } : {}) } },
  }, { PRODUCT_WORKSPACES:JSON.stringify({claude:workspace}) });
  t.after(async () => {
    await stop();
    rmSync(directory,{ recursive:true,force:true });
    rmSync(workspace,{ recursive:true,force:true });
  });
  assert.equal(String((await ready)[0]).trim(),'{"status":"ready"}');
  const { call, events } = productClient(directory);
  async function start(instance_id:string) {
    const { session_id,contact_id } = await call({ action:"create",instance_id,title:instance_id,request_id:randomUUID() });
    await call({action:"join", session_id});
    await call({action:"start",session_id});
    return {session_id,contact_id};
  }
  const first = await start("codex"), second = await start("codex");
  const bridges = bridgeCount(pid);
  t.diagnostic("separate working directories, direct bridge process count " + bridges);
  assert.equal(bridges,2);
  for(const row of [first,second]) await call({ action:"stop",session_id:row.session_id });
  const { session_id,contact_id } = await start("claude");
  const target = {contact_id};
  const info = await call({action:"inspect",session_id});
  assert.equal(info.can_read_workspace,true);
  const question = "请核对当前工作目录 inventory.txt 文件中的库存编号，告诉我完整编号。无法读取请说明。";
  for(const read_workspace of [false,true]) {
    const request_id = randomUUID();
    let answered = false;
    for await(const e of events({signal:AbortSignal.timeout(110000)})) {
      if(e.type==="ready") await call({action:"send",request_id,target,content:question,read_workspace});
      if(e.type!=="turn" || e.turn.request_id!==request_id) continue;
      assert.equal(e.turn.error,null);
      if(e.turn.status==="replied") { answered=true; break; }
    }
    assert.ok(answered);
    const output = (await call({action:"history",target})).messages.at(-1).content;
    t.diagnostic(JSON.stringify({read_workspace, verified_content:output.includes(token)}));
    assert.equal(output.includes(token),read_workspace);
  }
});
