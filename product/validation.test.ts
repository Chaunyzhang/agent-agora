import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { startApplication } from "../application/host.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { acp } from "../agent/adapters/acp.ts";
import type { Adapter, Connection } from "../agent/contract.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { key, ProductStore } from "./store.ts";
import { localWorkspaces } from "./workspace.ts";

const policy = (validate: () => boolean) => ({requiredOnOpen: () => false, validate});

async function fixture(t: TestContext, auto = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"gate-")));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const directory = join(root,"home"), log = join(root,"started");
  const db = join(directory,"runtime.sqlite3"), a = join(root,"a"), b = join(root,"b");
  function make(path: string, label: string) { mkdirSync(path); writeFileSync(join(path,"marker"),label); }
  make(a,"original"); make(b,"unrelated");
  const profile = { adapter:"acp" as const, agent:"fixture", command:process.execPath,
    args:[join(import.meta.dirname,"fixtures/launch-marker.ts"),log] };
  const options = {directory,instances:{test:profile}};
  const config = {...options,workspaceCatalog:[{workspace_id:"A",name:"alpha",path:a,profiles:["test"]}]};
  const {call} = productClient(directory);
  const close = await serveProduct(config);
  const create = {action:"create",instance_id:"test",title:"first",workspace_id:"A",request_id:"first"};
  const {session_id,contact_id} = await call(create).finally(close);
  const id = String(session_id);
  const admin = await startApplication(options);
  try {
    admin.open("other","test",b);
    if (auto) for (const key of [id,"other"]) await admin.configure(key,{auto_start:true});
  } finally { await admin.close(); }
  const launches = () => existsSync(log) ? readFileSync(log,"utf8").trim().split("\n").sort() : [];
  const drivers = () => new Map([["test",acp(profile)]]);
  function replace() { renameSync(a,a+".old"); make(a,"replacement"); }
  return { options,config,directory,db,a,id,contact_id,call,create,drivers,replace,launches };
}

test("自动恢复在第一次启动子进程前拒绝替换目录，不阻断无关会话", async t => {
  const p = await fixture(t);
  p.replace();
  const close = await serveProduct(p.config);
  try {
    assert.deepEqual(p.launches(),["unrelated"]);
    const status = await p.call({action:"inspect",session_id:p.id});
    assert.equal(status.workspace.status,"changed");
    assert.equal((await p.call(p.create)).session_id,p.id);
    await assert.rejects(p.call({action:"start",session_id:p.id}),/workspace_changed/);
    await p.call({action:"stop",session_id:p.id});
    assert.deepEqual((await p.call({action:"history",target:{contact_id:p.contact_id}})).messages,[]);
  } finally { await close(); }
});

test("清单撤权后自动恢复不拉起进程，恢复授权后原会话可以继续", async t => {
  const p = await fixture(t);
  const close = await serveProduct(p.options);
  try {
    assert.deepEqual(p.launches(),["unrelated"]);
    assert.equal((await p.call({action:"inspect",session_id:p.id})).workspace.status,"revoked");
  } finally { await close(); }
  const next = await serveProduct(p.config);
  try { assert.deepEqual(p.launches(),["original","unrelated","unrelated"]); }
  finally { await next(); }
});

test("独立应用宿主缺少核验，恢复和显式启动均不能使用受管绑定", async t => {
  const p = await fixture(t);
  const host = await startApplication(p.options);
  try {
    assert.deepEqual(p.launches(),["unrelated"]);
    assert.equal(host.status("other").connected,true);
    assert.equal(host.status(p.id).connected,false);
    await assert.rejects(host.start(p.id),/permission_denied/);
    assert.equal(host.status(p.id).error,"permission_denied");
    await host.stop(p.id);
    assert.deepEqual(p.launches(),["unrelated"]);
  } finally { await host.close(); }
});

test("运行库重开无核验，重复 open 不卸除约束，直接 run 不创建占用", async t => {
  const p = await fixture(t,false);
  const runtime = new AgentRuntime(p.db,p.drivers());
  try {
    runtime.open(p.id,"test",p.a);
    await assert.rejects(runtime.run({session_id:p.id,run_id:"no-check",input:"pid"}),/permission_denied/);
    assert.equal(runtime.inspect("no-check"),undefined);
    assert.deepEqual(p.launches(),[]);
  } finally { await runtime.close(); }
});

test("受管会话内部重连先核验，原回执、内容冲突与停止不受新拒绝影响", async t => {
  const p = await fixture(t,false);
  const store = new ProductStore(join(p.directory,"product.sqlite3"));
  const runtime = new AgentRuntime(p.db,p.drivers(),{
    validation:localWorkspaces(store,p.config).validation, allowControl:()=>true,
  });
  const op = {session_id:p.id,run_id:"old",input:"pid"};
  try {
    assert.equal((await runtime.run(op)).status,"completed");
    const control = {session_id:p.id,run_id:"set",action:"model",value:"two"};
    assert.equal((await runtime.control(control)).status,"completed");
    p.replace();
    assert.equal((await runtime.run(op)).type,"duplicate");
    assert.equal((await runtime.control(control)).type,"duplicate");
    await assert.rejects(runtime.run({...op,input:"different"}),/run_conflict/);
    await runtime.release(p.id);
    await assert.rejects(runtime.run({...op,run_id:"reconnect"}),/permission_denied/);
    assert.equal(runtime.inspect("reconnect"),undefined);
    assert.deepEqual(p.launches(),["original"]);
  } finally { await runtime.close(); store.close(); }
});

test("连接复用和控制也要重新核验，异常回调不能放行，新执行不留运行中记录", async t => {
  const p = await fixture(t,false);
  let allow = true;
  const rt = new AgentRuntime(p.db,p.drivers(),{
    validation:policy(()=>{ if (!allow) throw new Error("failed"); return true; }),allowControl:()=>true,
  });
  try {
    await rt.start(p.id);
    allow = false;
    await assert.rejects(rt.start(p.id),/permission_denied/);
    await assert.rejects(rt.run({session_id:p.id,run_id:"next",input:"pid"}),/permission_denied/);
    await assert.rejects(rt.control({session_id:p.id,run_id:"ctrl",action:"model",value:"two"}),/permission_denied/);
    assert.equal(rt.latest(p.id),undefined);
    await rt.release(p.id);
    assert.deepEqual(p.launches(),["original"]);
  } finally { await rt.close(); }
});

function priorRuntime(file: string) {
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE session_validation"); } finally { db.close(); }
}

function migrate(directory: string, ...args: string[]) {
  const tool = join(import.meta.dirname,"../tools/migrate-session-validation.ts");
  return JSON.parse(execFileSync(process.execPath,[tool,directory,...args],{encoding:"utf8",stdio:"pipe"}));
}

test("迁移前运行库拒绝隐式放行，核对结果只读且必须匹配，独立会话不被误锁", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const open = () => new AgentRuntime(p.db,p.drivers());
  assert.throws(open,/validation_migration_required/);
  assert.throws(()=>migrate(p.directory,"--check","--standalone"),/check_database_set/);
  const check = migrate(p.directory,"--check");
  assert.equal(check.required,1);
  assert.deepEqual(check.unmanaged,["other"]);
  assert.throws(()=>migrate(p.directory,"--apply","incorrect"),/plan_mismatch/);
  assert.throws(open,/validation_migration_required/);
  assert.equal(migrate(p.directory,"--apply",check.plan).required,1);
  assert.throws(()=>migrate(p.directory,"--apply",check.plan),/expected_unmigrated_runtime/);
  const rt = open();
  try {
    await assert.rejects(rt.start(p.id),/permission_denied/);
    await rt.start("other");
    assert.deepEqual(p.launches(),["unrelated"]);
  } finally { await rt.close(); }
});

test("核对后丢失创建回执、未确认的回执编号被篡改，都不能降级迁移", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const {plan} = migrate(p.directory,"--check");
  const file = join(p.directory,"product.sqlite3");
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE session_creations SET confirmed=0, request_id='different'");
    assert.throws(()=>migrate(p.directory,"--check"),/binding_mismatch/);
    db.exec("DELETE FROM session_creations");
    assert.throws(()=>migrate(p.directory,"--apply",plan),/plan_mismatch/);
    assert.throws(()=>new AgentRuntime(p.db,p.drivers()),/validation_migration_required/);
  } finally { db.close(); }
});

test("核验失败后仍可主动取消已有执行，保留取消回执", async t => {
  const p = await fixture(t,false);
  let allowed = true;
  const entered = Promise.withResolvers<void>();
  const driver: Adapter = { agent:"fixture", adapter:"acp", capabilities:{cancel:true}, async execute({cancel}) {
    entered.resolve();
    await new Promise<void>(resolve=>cancel.addEventListener("abort",()=>resolve(),{once:true}));
    return {status:"cancelled"};
  }};
  const rt = new AgentRuntime(p.db,new Map([["test",driver]]),{validation:policy(()=>allowed)});
  const run = {session_id:p.id,run_id:"cancel",input:"wait"};
  try {
    const running = rt.run(run);
    await entered.promise;
    allowed=false;
    assert.equal(rt.cancel(run.run_id),true);
    assert.equal((await running).status,"cancelled");
    assert.equal((await rt.run(run)).type,"duplicate");
    assert.ok(rt.inspect(run.run_id)?.released_at);
    await assert.rejects(rt.run({...run,run_id:"again"}),/permission_denied/);
  } finally { await rt.close(); }
});

test("异步释放旧连接期间撤权，不能产生新的连接，也不残留占用", async t => {
  const p = await fixture(t,false);
  const ended = new AbortController();
  let allowed = true, launches = 0;
  const driver: Adapter = {
    agent:"fixture",adapter:"acp",capabilities:{},
    connect(): Connection {
      launches++;
      return {ended:ended.signal,actions:[],resume:true, async start(){return null;},
        async close(){await Promise.resolve(); allowed=false;},
        async execute(){ return {status:"completed"}; }};
    },
  };
  const rt = new AgentRuntime(p.db,new Map([["test",driver]]),{validation:policy(()=>allowed)});
  try {
    await rt.start(p.id);
    ended.abort();
    const result = await rt.run({session_id:p.id,run_id:"after-release",input:"run"});
    assert.equal(launches,1);
    assert.equal(result.status,"failed");
    assert.equal(rt.inspect("after-release")?.error_code,"permission_denied");
    assert.ok(rt.inspect("after-release")?.released_at);
  } finally { await rt.close(); }
});

test("无常驻连接的驱动也不能绕过核验，且不向适配器泄露核验标记", async t => {
  const p = await fixture(t,false);
  let calls = 0, allow = false;
  const driver: Adapter = {agent:"fixture",adapter:"acp",capabilities:{},async execute({session}) {
    calls++;
    assert.deepEqual(Object.keys(session).sort(),
      ["adapter","agent","created_at","cwd","external_ref","instance_id","session_id"]);
    return {status:"completed"};
  }};
  const rt = new AgentRuntime(p.db,new Map([["test",driver]]),{validation:policy(()=>allow)});
  try {
    const request = {session_id:p.id,run_id:"nonresident",input:"run"};
    await assert.rejects(rt.run(request),/permission_denied/);
    assert.equal(calls,0);
    allow=true;
    assert.equal((await rt.run(request)).status,"completed");
    assert.equal(calls,1);
  } finally { await rt.close(); }
});

test("已受管但产品回执缺失不能降为未核实会话，其他会话可启动", async t => {
  const p = await fixture(t);
  const db = new DatabaseSync(join(p.directory,"product.sqlite3"));
  try { db.exec("DELETE FROM session_creations"); } finally { db.close(); }
  const close = await serveProduct(p.config);
  try {
    assert.deepEqual(p.launches(),["unrelated"]);
    assert.equal((await p.call({action:"inspect",session_id:p.id})).workspace.status,"changed");
    await assert.rejects(p.call({action:"start",session_id:p.id}),/workspace_changed/);
  } finally { await close(); }
});

test("校验标记和新会话原子写入，写入中断不能留下无约束会话", async t => {
  const p = await fixture(t,false);
  const db = new DatabaseSync(p.db);
  try {
    db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON session_validation BEGIN SELECT RAISE(ABORT,'injected'); END");
  } finally { db.close(); }
  const close = await serveProduct(p.config);
  try {
    await assert.rejects(p.call({...p.create,request_id:"another"}));
    assert.equal((await p.call({action:"contacts"})).contacts.length,2);
  } finally { await close(); }
  const check = new DatabaseSync(p.db,{readOnly:true});
  try {
    assert.equal(check.prepare("SELECT count(*) n FROM sessions").get()?.n,2);
    assert.equal(check.prepare("SELECT count(*) n FROM session_validation").get()?.n,1);
  } finally { check.close(); }
});

test("只有同步明确允许才能放行，异步结果和异常均不启动", async t => {
  const p = await fixture(t,false);
  // JavaScript embedders are not type-checked.
  for (const validateSession of [async () => true, async () => {throw new Error("unavailable");}, () => "true"]) {
    const rt = new AgentRuntime(p.db,p.drivers(),{validation:policy(validateSession as unknown as () => boolean)});
    try {
      await assert.rejects(rt.start(p.id),/permission_denied/);
      assert.deepEqual(p.launches(),[]);
    } finally { await rt.close(); }
  }
});

test("握手期间撤权，连接不得复用，不能绑定新的外部会话或执行正文", async t => {
  const p = await fixture(t,false);
  let allowed = true, closed = 0, executed = 0;
  const driver: Adapter = {agent:"fixture",adapter:"acp",capabilities:{},connect() {
    return {ended:new AbortController().signal,actions:[],resume:true,async start(){
      await Promise.resolve(); allowed=false; return "must-not-bind";
    },async close(){ closed++; },async execute(){ executed++; return {status:"completed"}; }};
  }};
  const rt = new AgentRuntime(p.db,new Map([["test",driver]]),{validation:policy(()=>allowed)});
  try {
    const result = await rt.run({session_id:p.id,run_id:"race",input:"ignored"});
    assert.equal(result.status,"failed");
    assert.equal(rt.inspect("race")?.error_code,"permission_denied");
    assert.ok(rt.inspect("race")?.released_at);
    assert.equal(rt.status(p.id).connected,false);
    assert.equal(rt.session(p.id).external_ref,null);
    assert.deepEqual([closed,executed],[1,0]);
  } finally { await rt.close(); }
});

test("同一核验宿主创建和重开独立会话，不会按宿主误标为必须核验", async t => {
  const p = await fixture(t,false);
  const store = new ProductStore(join(p.directory,"product.sqlite3"));
  const work = localWorkspaces(store,p.config);
  const host = await startApplication({...p.options,validation:work.validation});
  const cwd = join(p.a,"isolated");
  mkdirSync(cwd);
  writeFileSync(join(cwd,"marker"),"independent");
  try {
    host.open("fresh","test",cwd);
    assert.equal(host.requiresValidation("fresh"),false);
    assert.equal((await host.start("fresh")).connected,true);
    host.open("other","test",join(p.a,"../b"));
    assert.equal(host.requiresValidation("other"),false);
    assert.equal((await host.start("other")).connected,true);
    assert.equal(host.requiresValidation(p.id),true);
  } finally { await host.close(); store.close(); }
  const standalone = await startApplication(p.options);
  try {
    assert.equal((await standalone.start("fresh")).connected,true);
    await assert.rejects(standalone.start(p.id),/permission_denied/);
  } finally {await standalone.close();}
});

test("迁移不接受缺少创建回执表的产品库", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const db = new DatabaseSync(join(p.directory,"product.sqlite3"));
  try { db.exec("DROP TABLE session_creations"); } finally { db.close(); }
  assert.throws(()=>migrate(p.directory,"--check"),/receipts_table_missing/);
  assert.throws(()=>migrate(p.directory,"--check","--before-workspaces"),/check_database_set/);
});

test("真实四表布局必须明确指定来源，曾参与产品对话的独立会话要列出核对", async t => {
  const p = await fixture(t,false);
  const directory = join(p.a,"pre");
  const app = await startApplication({...p.options,directory});
  try { app.open("local","test",p.a); } finally { await app.close(); }
  priorRuntime(join(directory,"runtime.sqlite3"));
  const file = join(directory,"product.sqlite3");
  const store = new ProductStore(file);
  try { store.star("local",true); } finally { store.close(); }
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE session_creations; DROP TABLE workspace_roots"); } finally { db.close(); }
  assert.throws(()=>migrate(directory,"--check"),/receipts_table_missing/);
  const check = migrate(directory,"--check","--before-workspaces");
  assert.deepEqual(check.review,["local"]);
  assert.equal(migrate(directory,"--apply",check.plan,"--before-workspaces").required,0);
});

for (const source of ["--before-workspaces", "--standalone", "registered"]) {
  test("产品误启动后保留原库及离线核对计划 " + source, async t => {
    const p = await fixture(t, false);
    const directory = source === "registered" ? p.directory : join(p.directory, "old");
    const runtime = join(directory, "runtime.sqlite3"), file = join(directory, "product.sqlite3");
    const options = { ...p.options, directory, workspaces: { test: p.a } };
    if (source !== "registered") {
      const app = await startApplication(options);
      try { app.open("local","test",p.a); } finally { await app.close(); }
    }
    if (source === "--before-workspaces") {
      const store = new ProductStore(file);
      try { store.star("local",true); } finally { store.close(); }
      const db = new DatabaseSync(file);
      try { db.exec("DROP TABLE session_creations; DROP TABLE workspace_roots"); } finally { db.close(); }
    }
    priorRuntime(runtime);
    const args = source === "registered" ? [] : [source];
    const before = migrate(directory,"--check",...args);
    const product = existsSync(file) ? readFileSync(file) : null;
    const bindings = readFileSync(runtime);
    await assert.rejects(serveProduct(options), /validation_migration_required/);
    assert.ok(product ? product.equals(readFileSync(file)) : !existsSync(file), "产品库出现或被修改");
    assert.ok(readFileSync(runtime).equals(bindings));
    assert.deepEqual(migrate(directory,"--check",...args),before);
    migrate(directory,"--apply",before.plan,...args);
    const close = await serveProduct(options);
    try {
      const { contacts } = await productClient(directory).call({action:"contacts"});
      assert.equal(contacts.length, before.sessions);
      if (source === "--before-workspaces") assert.equal(contacts[0].starred,true);
    } finally { await close(); }
  });
}

test("首次启动等待宿主期间出现另一套产品数据，不能覆盖或接管", t => {
  const directory = mkdtempSync(join(tmpdir(),"boot-"));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const file = join(directory,"product.sqlite3");
  const pending = new ProductStore(file,"owner","startup");
  try {
    assert.equal(existsSync(file),false);
    const other = new ProductStore(file,"owner");
    try { other.star("existing",true); } finally { other.close(); }
    const before = readFileSync(file);
    assert.throws(() => pending.commitStartup(), /startup_conflict/);
    assert.ok(before.equals(readFileSync(file)));
  } finally { pending.close(); }
});

test("迁移先检查运行库的外键完整性", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const db = new DatabaseSync(p.db);
  try { db.exec("PRAGMA foreign_keys=OFF; INSERT INTO runs(run_id,session_id,input_hash,status) VALUES ('orphan','missing','hash','failed')"); }
  finally { db.close(); }
  assert.throws(()=>migrate(p.directory,"--check"),/integrity_check_failed/);
});

test("核对后只更换绑定目录，也必须重新核对迁移清单", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const {plan} = migrate(p.directory,"--check");
  const db = new DatabaseSync(p.db);
  try { db.prepare("UPDATE sessions SET cwd=? WHERE session_id='other'").run(p.a); }
  finally { db.close(); }
  assert.throws(()=>migrate(p.directory,"--apply",plan),/plan_mismatch/);
  assert.throws(()=>new AgentRuntime(p.db,p.drivers()),/validation_migration_required/);
});

test("无法判断是否需要核验时，不能以无标记状态创建会话", async t => {
  const p = await fixture(t,false);
  const rt = new AgentRuntime(p.db,p.drivers(),{validation:{
    requiredOnOpen: (async ()=>false) as unknown as ()=>boolean, validate:()=>true,
  }});
  try {
    assert.throws(()=>rt.open("missing","test",p.a),/permission_denied/);
    assert.throws(()=>rt.session("missing"),/session_missing/);
  } finally { await rt.close(); }
});

test("独立宿主迁移拒绝产品库断链，明确无产品库时允许迁移", async t => {
  const p = await fixture(t,false);
  const directory = join(p.a,"standalone");
  const rt = await startApplication({...p.options,directory});
  try { rt.open("test","test",p.a); } finally { await rt.close(); }
  const file = join(directory,"runtime.sqlite3");
  priorRuntime(file);
  const product = join(directory,"product.sqlite3");
  symlinkSync(join(directory,"missing"),product);
  assert.throws(()=>migrate(directory,"--check","--standalone"),/check_database_set/);
  renameSync(product,product+".link");
  assert.throws(()=>migrate(directory,"--check"),/check_database_set/);
  const {plan,unmanaged} = migrate(directory,"--check","--standalone");
  assert.deepEqual(unmanaged,["test"]);
  migrate(directory,"--apply",plan,"--standalone");
  const reopened = new AgentRuntime(file,p.drivers());
  try { assert.equal((await reopened.start("test")).connected,true); }
  finally { await reopened.close(); }
});

test("迁移待确认的创建回执，已绑定的必须核验，尚未打开的不能凭空建会话", async t => {
  const p = await fixture(t,false);
  priorRuntime(p.db);
  const db = new DatabaseSync(join(p.directory,"product.sqlite3"));
  try {
    const owner = String(db.prepare("SELECT address FROM owner").get()?.address);
    db.exec("UPDATE session_creations SET confirmed=0");
    db.prepare("INSERT INTO session_creations(session_id,request_id,instance_id,title,workspace_id) VALUES (?,'pending','test','x','A')")
      .run(key("session",owner,"pending"));
  } finally { db.close(); }
  const check = migrate(p.directory,"--check");
  assert.equal(check.required,1);
  migrate(p.directory,"--apply",check.plan);
  const host = await startApplication(p.options);
  try {
    assert.equal(host.list().length,2);
    await assert.rejects(host.start(p.id),/permission_denied/);
  } finally { await host.close(); }
  assert.deepEqual(p.launches(),[]);
  const close = await serveProduct(p.config);
  try {
    const inspect = () => p.call({action:"inspect",session_id:p.id});
    assert.equal((await inspect()).workspace.status,"pending");
    assert.equal((await p.call(p.create)).session_id,p.id);
    assert.equal((await inspect()).workspace.status,"ready");
    assert.equal((await p.call({action:"start",session_id:p.id})).connected,true);
    assert.deepEqual(p.launches(),["original"]);
  } finally { await close(); }
});

test("迁移核对会标出有消息、执行记录或目录线索的无回执会话，不擅自改绑", async t => {
  const p = await fixture(t,false);
  const close = await serveProduct(p.config);
  let privateId:string;
  try {
    privateId = (await p.call({...p.create,request_id:"alone",workspace_id:"private"})).session_id;
    await p.call({action:"join",session_id:"other"});
    const {contact_id} = await p.call({action:"start",session_id:"other"});
    const request = {action:"send",target:{contact_id},request_id:"hello",content:"hello"};
    for await (const event of productClient(p.directory).events({signal:AbortSignal.timeout(8000)})) {
      if (event.type==="ready") await p.call(request);
      if (event.type==="turn" && event.turn.status==="replied") break;
    }
  } finally { await close(); }
  priorRuntime(p.db);
  const file = join(p.directory,"product.sqlite3");
  const db = new DatabaseSync(file);
  try {
    for (const table of ["letters","turns"]) {
      assert.deepEqual(db.prepare("SELECT DISTINCT peer FROM "+table).all().map(r=>r.peer),["other"]);
    }
    for (const table of ["turns","letters"]) {
      db.exec("BEGIN; DELETE FROM "+table+"; COMMIT");
      assert.deepEqual(migrate(p.directory,"--check").review, table==="turns" ? ["other"] : []);
    }
    db.exec("DELETE FROM session_creations");
    const {required,review}=migrate(p.directory,"--check");
    assert.equal(required,0);
    assert.deepEqual(review,[privateId,p.id].sort());
  } finally { db.close(); }
});

test("复用连接到交付执行之间撤权，不能把正文交给驱动", async t => {
  const p = await fixture(t,false);
  let allowed=true, executed=0;
  const driver: Adapter = {agent:"fixture",adapter:"acp",capabilities:{},connect() {
    return {ended:new AbortController().signal,actions:[],resume:true,async start(){return null;},
      async close(){},async execute(){executed++;return {status:"completed"};}};
  }};
  const rt = new AgentRuntime(p.db,new Map([["test",driver]]),{validation:policy(()=>allowed)});
  try {
    await rt.start(p.id);
    const result = rt.run({session_id:p.id,run_id:"reuse",input:"ignored"});
    allowed=false;
    assert.equal((await result).status,"failed");
    assert.equal(rt.inspect("reuse")?.error_code,"permission_denied");
    assert.ok(rt.inspect("reuse")?.released_at);
    assert.equal(executed,0);
  } finally { await rt.close(); }
});

test("专用和默认目录被替换，自动恢复不得把任一会话交给适配器", async t => {
  const p = await fixture(t,false);
  const config = {...p.config,workspaces:{test:p.a}};
  const stop = await serveProduct(config);
  const ids:string[]=[];
  try {
    for (const id of ["default","private"]) {
      const {session_id} = await p.call({...p.create,request_id:id,workspace_id:id==="default"?undefined:"private"});
      ids.push(session_id);
    }
  } finally { await stop(); }
  const admin = await startApplication(p.options);
  try { for (const id of ids) await admin.configure(id,{auto_start:true}); }
  finally { await admin.close(); }
  p.replace();
  const dir=join(p.directory,"workspaces",ids[1]);
  renameSync(dir,dir+".old"); mkdirSync(dir); writeFileSync(join(dir,"marker"),"private replacement");
  const close=await serveProduct(config);
  try {
    for (const session_id of ids) assert.equal((await p.call({action:"inspect",session_id})).workspace.status,"changed");
    assert.deepEqual(p.launches(),[]);
  } finally { await close(); }
});
