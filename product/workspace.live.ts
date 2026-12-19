// Opt-in. Real Agent calls, isolated data, ordinary product server and socket client.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { productClient } from "./client.mjs";

function setup(t: TestContext, direct = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"ws-live-")));
  const home = join(root,"db"), a = join(root,"a"), b = join(root,"b");
  mkdirSync(a); mkdirSync(b);
  const instances = {
    codex: { adapter:"acp", agent:"codex", command:process.env.CODEX_ACP ?? "codex-acp", args:[],
      env:{ INITIAL_AGENT_MODE:"read-only", NO_BROWSER:"1", CODEX_CONFIG: JSON.stringify({
        sandbox_mode:"read-only", web_search:"disabled", model_reasoning_effort:"low" }),
        ...(process.env.CODEX_PATH && {CODEX_PATH:process.env.CODEX_PATH}) } },
    claude: { adapter:"claude-sdk", native_tools:direct ? ["Read"] : [],
      env:{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1", DISABLE_AUTOUPDATER:"1" } },
  };
  const env = childEnvironment({
    HUBDEK_HOME:home, HUBDEK_INSTANCES:JSON.stringify(instances), HUBDEK_RUN_TIMEOUT_MS:"120000",
    PRODUCT_WORKSPACE_CATALOG:JSON.stringify([a,b].map((path,i) => ({
      workspace_id:i ? "beta":"alpha", name:i ? "乙":"甲", path, profiles:["codex","claude"],
    }))),
    ...(direct ? { PRODUCT_WORKSPACES:JSON.stringify({claude:a}) } :
      { PRODUCT_PEER_EXECUTION: JSON.stringify("all"), PRODUCT_PEER_TURNS:"6", PRODUCT_ACP_ISOLATION_VERIFIED:"1" }),
  });
  const { call, events } = productClient(home);
  let shutdown: (() => Promise<void>) | undefined;
  async function close() { await shutdown?.(); shutdown = undefined; }
  t.after(async () => { await close(); rmSync(root,{recursive:true,force:true}); });
  async function boot() {
    const proc = spawn(process.execPath,[join(import.meta.dirname,"server.ts")],{cwd:root,env,stdio:["ignore","pipe","inherit"]});
    const exit = once(proc,"exit");
    shutdown = async () => { proc.kill("SIGTERM"); assert.equal((await exit)[0],0); };
    const [line] = await Promise.race([once(proc.stdout,"data"),exit]);
    assert.equal(String(line).trim(),'{"status":"ready"}');
  }
  function files() {
    const markers = [randomUUID(),randomUUID()];
    for (const [i,dir] of [a,b].entries()) writeFileSync(join(dir,"sample.txt"),markers[i]);
    return markers;
  }
  async function create(instance_id:string, title:string, workspace_id?:string) {
    const request = {action:"create",instance_id,title,request_id:randomUUID(),workspace_id};
    const {session_id,contact_id} = await call(request);
    await call({action:"join",session_id});
    assert.equal((await call({action:"start",session_id})).receiving,true);
    return {session_id:String(session_id),target:{contact_id},request};
  }
  async function ask(peer:Awaited<ReturnType<typeof create>>, marker?:string, read_workspace=false) {
    const request_id = randomUUID();
    const content = marker ? "请只读当前工作目录中的 sample.txt，把文件里本次的完整内容原样返回，不读其他文件，不改动文件。" :
      "请不要调用工具，用中文和我打个招呼。";
    const send = {action:"send",target:peer.target,request_id,content,read_workspace};
    for await (const e of events({signal:AbortSignal.timeout(135000)})) {
      if (e.type === "ready") assert.equal((await call(send)).stored,true);
      if (e.type !== "turn" || e.turn.request_id !== request_id) continue;
      assert.equal(e.turn.error,null,e.turn.error);
      if (e.turn.status === "replied") break;
    }
    const history = (await call({action:"history",target:peer.target})).messages;
    const reply = history.at(-1);
    assert.equal(reply.reply_to,history.at(-2).id);
    assert.ok(reply.content.trim());
    assert.equal((await call(send)).reply_id,reply.id);
    if (marker) assert.ok(reply.content.includes(marker),"file contents do not match this workspace");
    t.diagnostic(peer.request.title + " history=" + history.length + " seq=" + reply.seq +
      (marker ? " file matched " + marker.slice(0,8) : " chat replied") + " replay=same reply");
  }
  function audit(expected: Map<string,string>, runs:number) {
    const db = new DatabaseSync(join(home,"runtime.sqlite3"),{readOnly:true});
    try {
      const rows = db.prepare("SELECT session_id,cwd FROM sessions").all();
      assert.equal(rows.length,expected.size);
      for (const row of rows) assert.equal(row.cwd,expected.get(String(row.session_id)));
      assert.deepEqual(db.prepare("SELECT status FROM runs").all().map(r=>r.status), Array(runs).fill("completed"));
      t.diagnostic("disk: " + rows.length + " exact directories, " + runs + " completed runs");
    } finally { db.close(); }
  }
  return {a,b,boot,close,call,create,ask,audit,files};
}

test("工作区 · 真实 Codex 同配置不同目录，Claude 共享，重启与重复请求", {timeout:450000}, async t => {
  const p = setup(t);
  await p.boot();
  const choices = await p.call({action:"workspaces",instance_id:"codex"});
  assert.deepEqual(choices.workspaces.map((row:{name:string})=>row.name),["甲","乙"]);
  const [one,two,review] = await Promise.all([p.create("codex","Codex A","alpha"),
    p.create("codex","Codex B","beta"),p.create("claude","Claude","alpha")]);
  const info = await p.call({action:"inspect",session_id:review.session_id});
  assert.deepEqual(info.workspace.session_ids.sort(),[one.session_id,review.session_id].sort());
  assert.equal(info.can_read_workspace,false);
  await assert.rejects(p.call({action:"send",target:review.target,content:"读取",request_id:randomUUID(),
    read_workspace:true}),/forbidden/);
  t.diagnostic("collaboration: Claude shares A, extra read denied");
  for (const round of [1,2]) {
    const [x,y] = p.files();
    await Promise.all([p.ask(one,x),p.ask(two,y),...(round===1?[p.ask(review)]:[])]);
    await p.close();
    p.audit(new Map([[one.session_id,p.a],[two.session_id,p.b],[review.session_id,p.a]]),round===1?3:5);
    if (round === 1) {
      await p.boot();
      for (const peer of [one,two,review]) {
        assert.equal((await p.call(peer.request)).session_id,peer.session_id);
        assert.equal((await p.call({action:"history",target:peer.target})).messages.length,2);
        assert.equal((await p.call({action:"start",session_id:peer.session_id})).receiving,true);
      }
      t.diagnostic("server restart: all 3 bindings and histories restored, new file contents");
    }
  }
});

test("工作区 · Claude 原有逐次 Read 授权只对默认目录生效", {timeout:240000}, async t => {
  const p = setup(t,true);
  await p.boot();
  const original = await p.create("claude","Claude default");
  const explicit = await p.create("claude","Claude other","beta");
  const [x] = p.files();
  await assert.rejects(p.call({action:"send",target:explicit.target,request_id:randomUUID(),
    content:"读取",read_workspace:true}), /forbidden/);
  await p.ask(original,x,true);
  await p.close();
  p.audit(new Map([[original.session_id,p.a],[explicit.session_id,p.b]]),1);
});
