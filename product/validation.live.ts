// Opt-in. The launchers only append their brand then exec the real Agent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startApplication } from "../application/host.ts";
import { acp } from "../agent/adapters/acp.ts";
import { claudeSdk } from "../agent/adapters/claude-sdk.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { ProductStore } from "./store.ts";
import { localWorkspaces } from "./workspace.ts";

for (const brand of ["codex","claude"] as const) test("执行前核验 · 实际进程 " + brand, {timeout:300000}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"gate-live-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const directory = join(root,"db"), cwd = join(root,"work"), log = join(root,"launches");
  const file = join(directory,"runtime.sqlite3");
  mkdirSync(cwd); writeFileSync(log,"");
  const quote = (value:string) => "'" + value.replaceAll("'","'\\''") + "'";
  const command = brand === "codex" ? process.env.CODEX_ACP ?? "codex-acp" : process.env.CLAUDE_PATH ??
    fileURLToPath(import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`));
  const executable = join(root,"observe-" + brand);
  writeFileSync(executable,"#!/bin/sh\necho " + brand + " >> " + quote(log) +
    " || exit 1\nexec " + quote(command) + " \"$@\"\n",{mode:0o700});
  const launches = () => readFileSync(log,"utf8").split("\n").filter(Boolean).length;
  const codex = {adapter:"acp" as const,agent:"codex",command:executable,args:[],env:{
    INITIAL_AGENT_MODE:"read-only",NO_BROWSER:"1",
    CODEX_CONFIG:JSON.stringify({sandbox_mode:"read-only",web_search:"disabled",model_reasoning_effort:"low"}),
    ...(process.env.CODEX_PATH && {CODEX_PATH:process.env.CODEX_PATH}),
  }};
  const claude = {adapter:"claude-sdk" as const,executable,
    env:{DISABLE_AUTOUPDATER:"1",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1"}};
  const options = {directory,instances:{one:brand === "codex" ? codex : claude}};
  const config = {...options,workspaceCatalog:[{workspace_id:"folder",path:cwd,name:"work",profiles:["one"]}]};
  const {call,events} = productClient(directory);
  const close = await serveProduct(config);
  const {session_id,contact_id} = await call({action:"create",instance_id:"one",title:brand,
    workspace_id:"folder",request_id:randomUUID()}).finally(close);
  const admin = await startApplication(options);
  try { await admin.configure(session_id,{auto_start:true,join_communication:true}); }
  finally { await admin.close(); }
  const replace = () => {renameSync(cwd,cwd+".original"); mkdirSync(cwd);};
  const restore = () => {renameSync(cwd,cwd+"."+randomUUID()); renameSync(cwd+".original",cwd);};
  replace();
  const cold = await serveProduct(config);
  try {
    assert.equal((await call({action:"inspect",session_id})).workspace.status,"changed");
    assert.equal(launches(),0);
  } finally { await cold(); }
  restore();
  const host = await startApplication(options);
  try {
    assert.equal(host.status(session_id).connected,false);
    await assert.rejects(host.start(session_id),/permission_denied/);
    assert.equal(launches(),0);
  } finally { await host.close(); }
  t.diagnostic("replacement at restore + missing validator in standalone host: launches=0");
  const ready = await serveProduct(config);
  const request = {action:"send",request_id:randomUUID(),target:{contact_id},content:"请用中文简单打个招呼，不使用任何工具。"};
  try {
    assert.equal(launches(),1);
    const [contact] = (await call({action:"contacts"})).contacts;
    assert.equal(contact.receiving,true,contact.error ?? "not receiving");
    for await (const event of events({signal:AbortSignal.timeout(135000)})) {
      if (event.type === "ready") assert.equal((await call(request)).stored,true);
      if (event.type === "turn" && event.turn.request_id === request.request_id && event.turn.status === "replied") break;
      if (event.type === "turn" && event.turn.error) assert.fail(event.turn.error);
    }
    const [sent,reply] = (await call({action:"history",target:request.target})).messages;
    assert.equal(reply.reply_to,sent.id);
    assert.ok(reply.content.trim());
    replace();
    assert.equal((await call(request)).reply_id,reply.id);
    await assert.rejects(call({...request,request_id:randomUUID()}),/workspace_changed/);
    await call({action:"stop",session_id});
    restore();
    t.diagnostic("healthy restore: launches=1, formal seq=" + sent.seq + "," + reply.seq + ", replay=same reply");
  } finally { await ready(); }
  const store = new ProductStore(join(directory,"product.sqlite3"));
  const driver = brand === "codex" ? acp(codex) : claudeSdk(claude);
  const rt = new AgentRuntime(file,new Map([["one",driver]]),{validation:localWorkspaces(store,config).validation});
  const run = {session_id,run_id:randomUUID(),input:"请只回复一句简短问候，不使用工具。"};
  try {
    await rt.start(session_id);
    await rt.release(session_id);
    assert.equal(launches(),2);
    replace();
    await assert.rejects(rt.run(run),/permission_denied/);
    assert.equal(rt.inspect(run.run_id),undefined);
    assert.equal(launches(),2);
    restore();
    const result = await rt.run(run);
    assert.ok(result.type === "finished" && result.status === "completed" && result.text.trim());
    assert.equal(launches(),3);
    assert.equal((await rt.run(run)).type,"duplicate");
    t.diagnostic("reconnect: rejected +0 launches +0 runs, restored +1 launch, real response and duplicate receipt");
  } finally { await rt.close(); store.close(); }
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    assert.deepEqual(db.prepare("SELECT status FROM runs").all().map(r=>r.status),["completed","completed"]);
    assert.equal(db.prepare("SELECT count(*) n FROM session_validation").get()?.n,1);
    t.diagnostic("disk: 1 protected session, 2 completed runs, 0 extra executions");
  } finally { db.close(); }
});
