import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { startApplication } from "../application/host.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { key, ProductStore } from "./store.ts";
import { localWorkspaces } from "./workspace.ts";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ws-")));
  const directory = join(root, "data"), a = join(root, "a"), b = join(root, "b");
  mkdirSync(a); mkdirSync(b);
  const instances = {
    test: { adapter: "acp" as const, command: process.execPath, agent: "fixture",
      args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] },
    review: { adapter: "claude-sdk" as const, native_tools: ["Read" as const] },
  };
  const catalog = [
    { workspace_id: "alpha", name: "资料", path: a, profiles: ["test","review"] },
    { workspace_id: "beta", name: "副本", path: b, profiles: ["test"] },
  ];
  const { call } = productClient(directory);
  const defaults = { workspaces: { test: a } };
  let close: (() => Promise<void>) | undefined;
  async function stop() { await close?.(); close = undefined; }
  t.after(async () => { await stop(); rmSync(root, { recursive: true, force: true }); });
  const options = { directory, instances };
  async function open(extra: Partial<Parameters<typeof serveProduct>[0]> = {}) {
    await stop();
    close = await serveProduct({ ...options, ...extra });
  }
  const create = (request_id: string, workspace_id?: string, instance_id = "test") =>
    call({ action: "create", request_id, title: request_id, instance_id, workspace_id });
  const inspect = (session_id: string) => call({ action: "inspect", session_id });
  function db<T>(name: string, read: (db: DatabaseSync) => T) {
    const file = new DatabaseSync(join(directory, name + ".sqlite3"));
    try { return read(file); } finally { file.close(); }
  }
  return { open, stop, call, create, inspect, directory, a, b, root, catalog, defaults, options, db };
}

test("默认外部目录在服务启动后移走，创建不能补出空目录", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  renameSync(p.a, p.a + ".moved");
  await assert.rejects(p.create("missing"), /workspace_unavailable/);
  assert.equal(existsSync(p.a), false);
  assert.deepEqual((await p.call({ action: "contacts" })).contacts, []);
});

test("同号重试沿用首次选择，默认改动只影响新会话，冲突不先建目录", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  const first = await p.create("first");
  await p.open();
  assert.equal((await p.create("first")).session_id, first.session_id);
  assert.equal(existsSync(join(p.directory, "workspaces", first.session_id)), false);
  await assert.rejects(p.create("first","private"), /id_conflict/);
  const second = await p.create("second");
  await p.stop();
  p.db("runtime", db => {
    assert.equal(db.prepare("SELECT cwd FROM sessions WHERE session_id=?").get(first.session_id)?.cwd, p.a);
    assert.equal(db.prepare("SELECT cwd FROM sessions WHERE session_id=?").get(second.session_id)?.cwd,
      join(p.directory, "workspaces", second.session_id));
  });
});

test("默认外部目录被同名替换，新建与显式启动失败，已确认结果仍能取回", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  const original = await p.create("first");
  const { session_id } = original;
  renameSync(p.a, p.a + ".old"); mkdirSync(p.a);
  await assert.rejects(p.create("other"), /workspace_changed/);
  await assert.rejects(p.call({ action:"start", session_id }), /workspace_changed/);
  assert.equal((await p.create("first")).session_id, session_id);
  assert.equal((await p.inspect(session_id)).workspace.status, "changed");
  await p.open(p.defaults);
  assert.equal((await p.inspect(session_id)).workspace.status, "changed");
  await assert.rejects(p.call({ action:"start", session_id }), /workspace_changed/);
  await p.call({ action:"stop", session_id });
});

test("专用目录丢失后重试不补建，预先指向外部的专用目录父路径必须拒绝", async t => {
  const p = setup(t);
  await p.open();
  const {session_id} = await p.create("private");
  const parent = join(p.directory, "workspaces"), path = join(parent, session_id);
  renameSync(path, path + ".old");
  await p.create("private");
  assert.equal(existsSync(path), false);
  renameSync(parent, parent + ".old");
  symlinkSync(p.b, parent);
  await assert.rejects(p.create("another"), /workspace_changed/);
  assert.deepEqual(readdirSync(p.b), []);
});

test("同配置可分目录，不同配置可共享，目录选择不附带 Claude 读取授权", async t => {
  const p = setup(t);
  const config = { workspaceCatalog: p.catalog, workspaces: { review: p.b, test:p.a } };
  await p.open(config);
  const options = await p.call({action: "workspaces", instance_id:"review"});
  assert.deepEqual(options.workspaces.map((item:{workspace_id:string}) => item.workspace_id), ["alpha"]);
  assert.ok(!JSON.stringify(options).includes(p.root));
  const [one, two] = await Promise.all([p.create("X","alpha"), p.create("X","alpha")]);
  assert.equal(one.session_id, two.session_id);
  await assert.rejects(p.create("X","beta"), /id_conflict/);
  const other = await p.create("Y","beta");
  const reviewer = await p.create("Z","alpha","review");
  const normal = await p.create("D",undefined,"review");
  const personal = await p.create("E","private");
  assert.equal((await p.inspect(reviewer.session_id)).can_read_workspace, false);
  assert.equal((await p.inspect(normal.session_id)).can_read_workspace, true);
  const info = await p.inspect(one.session_id);
  assert.equal(info.workspace.name, "资料");
  assert.equal(info.workspace.status, "ready");
  assert.deepEqual(info.workspace.session_ids.sort(), [one.session_id,reviewer.session_id].sort());
  assert.ok(!JSON.stringify(info).includes(p.root));
  await p.open(config);
  assert.equal((await p.create("X","alpha")).session_id, one.session_id);
  await p.stop();
  const rows = p.db("runtime", db => db.prepare("SELECT session_id,cwd FROM sessions").all());
  assert.equal(rows.length, 5);
  const dirs = new Map(rows.map(r => [r.session_id, r.cwd]));
  assert.equal(dirs.get(one.session_id), p.a);
  assert.equal(dirs.get(reviewer.session_id), p.a);
  assert.equal(dirs.get(other.session_id), p.b);
  assert.equal(dirs.get(personal.session_id), join(p.directory,"workspaces",personal.session_id));
});

test("工作区编号不能越权，受限调用方不能登记、创建或看到无权查看的使用者", async t => {
  const p = setup(t);
  await p.open({workspaceCatalog:p.catalog});
  await assert.rejects(p.create("R","beta","review"), /forbidden/);
  await assert.rejects(p.create("path",p.a), /invalid_request/);
  await assert.rejects(p.call({action:"create",request_id:"raw",title:"X",instance_id:"test",cwd:p.a}), /invalid_request/);
  const a = await p.create("A","alpha");
  const b = await p.create("B","alpha");
  await p.open({workspaceCatalog:p.catalog, sessions:[a.session_id]});
  await assert.rejects(p.call({action:"workspaces",instance_id:"test"}), /forbidden/);
  await assert.rejects(p.create("Y","alpha"), /forbidden/);
  const info = await p.inspect(a.session_id);
  assert.deepEqual(info.workspace.session_ids, [a.session_id]);
  assert.ok(!JSON.stringify(info).includes(b.session_id));
  await p.open();
  assert.equal((await p.inspect(a.session_id)).workspace.status, "revoked");
  await assert.rejects(p.call({action:"start",session_id:a.session_id}), /workspace_revoked/);
  assert.equal((await p.create("A","alpha")).session_id, a.session_id);
});

test("既有会话无回执，不猜来源、不换目录、不自动获得登记", async t => {
  const p = setup(t);
  const app = await startApplication(p.options);
  const owner = "test-owner", session_id = key("session", owner, "existing");
  try {
    app.open(session_id,"test",p.a);
    await app.configure(session_id,{title:"existing"});
  } finally { await app.close(); }
  await p.open({owner, workspaceCatalog:p.catalog});
  assert.equal((await p.create("existing")).session_id, session_id);
  assert.equal((await p.inspect(session_id)).workspace.status, "unverified");
  await assert.rejects(p.create("existing","alpha"), /id_conflict/);
  assert.equal(existsSync(join(p.directory,"workspaces",session_id)),false);
});

test("创建中断在运行登记前和确认回执前，重启沿用最初选择，只登记一次", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  await p.stop();
  p.db("runtime", db => db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'injected'); END"));
  await p.open(p.defaults);
  await assert.rejects(p.create("one"));
  await p.stop();
  p.db("runtime", db => db.exec("DROP TRIGGER interrupt"));
  p.db("product", db => {
    assert.equal(db.prepare("SELECT confirmed FROM session_creations").get()?.confirmed,0);
    db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF confirmed ON session_creations BEGIN SELECT RAISE(ABORT,'injected'); END");
  });
  await p.open({workspaces:{test:p.b}});
  await assert.rejects(p.create("one"));
  const [item] = (await p.call({action:"contacts"})).contacts;
  assert.equal((await p.inspect(item.session_id)).workspace.status, "pending");
  await assert.rejects(p.call({action:"start",session_id:item.session_id}), /workspace_pending/);
  await p.stop();
  p.db("product", db => db.exec("DROP TRIGGER interrupt"));
  await p.open();
  assert.equal((await p.create("one")).session_id,item.session_id);
  assert.equal((await p.inspect(item.session_id)).workspace.status,"ready");
  await p.stop();
  const rows = p.db("runtime", db => db.prepare("SELECT cwd FROM sessions").all());
  assert.deepEqual(rows.map(r=>r.cwd),[p.a]);
  assert.equal(p.db("product", db=>db.prepare("SELECT confirmed FROM session_creations").get()?.confirmed),1);
});

test("别名指向同一目录时展示共同使用者，换目标与原址重建不能重置登记", async t => {
  const p = setup(t);
  const alias = join(p.root,"alias");
  symlinkSync(p.a,alias);
  const config = {workspaceCatalog:[...p.catalog,{...p.catalog[0],workspace_id:"alias",path:alias}]};
  await p.open(config);
  const a = await p.create("A","alpha");
  const b = await p.create("B","alias");
  assert.equal((await p.inspect(a.session_id)).workspace.session_ids.length,2);
  renameSync(alias,alias+".old");
  symlinkSync(p.b,alias);
  assert.equal((await p.inspect(b.session_id)).workspace.status,"changed");
  await assert.rejects(p.create("C","alias"),/workspace_changed/);
  await p.open(config);
  await assert.rejects(p.create("C","alias"),/workspace_changed/);
  renameSync(p.a,p.a+".old");
  await p.open(config);
  assert.equal((await p.inspect(a.session_id)).workspace.status,"unavailable");
  assert.equal((await p.create("safe","private")).connected,false);
  mkdirSync(p.a);
  await p.open(config);
  await assert.rejects(p.create("D","alpha"),/workspace_changed/);
});

test("登记拒绝私有数据、父目录、非法编号、重复登记及未声明的启动配置", async t => {
  const p = setup(t);
  const [entry] = p.catalog;
  for (const patch of [{path:p.root},{path:p.directory},{path:"/"},{path:"."},{workspace_id:"private"},
    {profiles:[]},{profiles:["absent"]},{workspace_id:"../a"},{profile:["test"]}]) {
    await assert.rejects(p.open({workspaceCatalog:[{...entry,...patch}]}),/invalid_workspace/);
  }
  await assert.rejects(p.open({workspaceCatalog:[entry,entry]}),/invalid_workspace/);
});

test("目录替换后拒绝唤醒与执行，仍可查询历史、取回回执和停止", async t => {
  const p = setup(t);
  await p.open({workspaceCatalog:p.catalog});
  const {session_id,contact_id} = await p.create("A","alpha");
  const target = {contact_id};
  await p.call({action:"join",session_id});
  await p.call({action:"start",session_id});
  const first = {action:"send",request_id:"one",target,content:"hello"};
  for await (const event of productClient(p.directory).events({signal:AbortSignal.timeout(8000)})) {
    if (event.type === "ready") await p.call(first);
    if (event.type === "contact" && event.contact.can_send && (await p.call({action:"turn",request_id:"one"})).status === "replied") break;
  }
  renameSync(p.a,p.a+".old"); mkdirSync(p.a);
  assert.equal((await p.call(first)).status,"replied");
  await assert.rejects(p.call({...first,request_id:"next"}), /workspace_changed/);
  await p.call({action:"stop",session_id});
  await assert.rejects(p.call({...first,request_id:"wake",wake:true}),/workspace_changed/);
  assert.equal((await p.call({action:"history",target})).messages.length,2);
  await p.stop();
  assert.equal(p.db("runtime",db=>db.prepare("SELECT count(*) n FROM runs").get()?.n),1);
});

test("队列中的工作区被替换时不启动下一次执行，取消原执行仍可用", async t => {
  const p = setup(t);
  await p.open({workspaceCatalog:p.catalog});
  const {session_id,contact_id} = await p.create("A","alpha");
  await p.call({action:"join",session_id});
  await p.call({action:"start",session_id});
  const send = {action:"send",target:{contact_id},request_id:"active",content:"report-pid"};
  for await (const event of productClient(p.directory).events({signal:AbortSignal.timeout(10000)})) {
    if (event.type === "ready") await p.call(send);
    if (event.type === "preview") {
      assert.equal((await p.call({...send,request_id:"next",content:"second"})).status,"queued");
      renameSync(p.a,p.a+".old"); mkdirSync(p.a);
      assert.equal((await p.call({action:"cancel",request_id:"active"})).requested,true);
    }
    if (event.type === "turn" && event.turn.request_id === "next" && event.turn.status === "failed") {
      assert.equal(event.turn.error,"workspace_changed");
      break;
    }
  }
  await p.stop();
  assert.equal(p.db("runtime",db=>db.prepare("SELECT count(*) n FROM runs").get()?.n),1);
});

test("目录异常不阻断原控制回执查询，异文冲突和新操作仍拒绝", async t => {
  const p = setup(t);
  await p.open({...p.defaults,allowControl:()=>true});
  const {session_id} = await p.create("control");
  await p.call({action:"start",session_id});
  const op = {action:"control",control:"model",value:"two",session_id,request_id:"model"};
  assert.equal((await p.call(op)).status,"completed");
  renameSync(p.a,p.a+".old"); mkdirSync(p.a);
  assert.equal((await p.call(op)).type,"duplicate");
  await assert.rejects(p.call({...op,value:"one"}),/run_conflict/);
  await assert.rejects(p.call({...op,request_id:"new"}),/workspace_changed/);
  await p.stop();
  assert.equal(p.db("runtime",db=>db.prepare("SELECT count(*) n FROM runs").get()?.n),1);
});

test("显式选择与默认目录相同也不会附带原生读取，重启后仍按选择来源判断", async t => {
  const p = setup(t);
  const config = { workspaceCatalog:p.catalog,workspaces:{review:p.a} };
  await p.open(config);
  const normal = await p.create("normal",undefined,"review");
  const choice = await p.create("selected","alpha","review");
  for (let round=0; round<2; ++round) {
    if (round) await p.open(config);
    assert.equal((await p.inspect(normal.session_id)).can_read_workspace,true);
    assert.equal((await p.inspect(choice.session_id)).can_read_workspace,false);
    await assert.rejects(p.call({action:"send",target:{contact_id:choice.contact_id},
      request_id:"read",content:"read",read_workspace:true}),/forbidden/);
  }
});

test("自动恢复时目录已换，即使换回也不能把已建立的连接当成可信原进程", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  const {session_id} = await p.create("restore");
  await p.stop();
  const app = await startApplication(p.options);
  try { await app.configure(session_id,{auto_start:true}); } finally { await app.close(); }
  renameSync(p.a,p.a+".old"); mkdirSync(p.a);
  await p.open(p.defaults);
  renameSync(p.a,p.a+".other"); renameSync(p.a+".old",p.a);
  const [contact] = (await p.call({action:"contacts"})).contacts;
  assert.equal(contact.connected,false);
  assert.equal((await p.call({action:"start",session_id})).connected,true);
  assert.equal((await p.inspect(session_id)).workspace.status,"ready");
});

test("既有会话登记后标题未写入，原请求核对目录无误可以补标题，不增加工作区授权", async t => {
  const p = setup(t);
  const owner = "existing-owner", session_id = key("session",owner,"recover");
  const app = await startApplication(p.options);
  try { app.open(session_id,"test",p.a); } finally { await app.close(); }
  await p.open({owner,workspaces:{test:p.b}});
  await assert.rejects(p.create("recover"),/session_conflict/);
  await p.open({owner,...p.defaults});
  assert.equal((await p.create("recover")).name,"recover");
  assert.equal((await p.inspect(session_id)).workspace.status,"unverified");
});

test("已登记目录改指私有目录只阻断该项，其他会话、历史与回执可用", async t => {
  const p = setup(t);
  const alias = join(p.root,"aliased");
  symlinkSync(p.a,alias);
  const config = {workspaceCatalog:[{...p.catalog[0],path:alias},p.catalog[1]]};
  await p.open(config);
  const a = await p.create("A","alpha");
  const b = await p.create("B","beta");
  renameSync(alias,alias + ".old");
  symlinkSync(p.directory,alias);
  await p.open(config);
  assert.equal((await p.inspect(a.session_id)).workspace.status,"changed");
  assert.equal((await p.create("A","alpha")).session_id,a.session_id);
  await assert.rejects(p.create("C","alpha"), /workspace_changed/);
  assert.equal((await p.call({action:"start",session_id:b.session_id})).connected,true);
  assert.deepEqual((await p.call({action:"history",target:{contact_id:b.contact_id}})).messages,[]);
});

test("已登记编号改配路径不得迁移旧会话或阻止无关会话启动", async t => {
  const p = setup(t);
  await p.open({workspaceCatalog:p.catalog});
  const old = await p.create("original","alpha");
  await p.open({workspaceCatalog:[{...p.catalog[0],path:p.b},p.catalog[1]]});
  assert.equal((await p.inspect(old.session_id)).workspace.status,"changed");
  await assert.rejects(p.create("again","alpha"), /workspace_changed/);
  assert.equal((await p.create("safe","beta")).name,"safe");
});

test("尚未确认的创建被撤权，不能泄露此后该编号的清单名称", async t => {
  const p = setup(t);
  await p.open({workspaceCatalog:p.catalog});
  await p.stop();
  p.db("product",db=>db.exec("CREATE TRIGGER crash BEFORE UPDATE OF confirmed ON session_creations BEGIN SELECT RAISE(ABORT,'injected'); END"));
  await p.open({workspaceCatalog:p.catalog});
  await assert.rejects(p.create("incomplete","alpha"));
  await p.open({workspaceCatalog:[{...p.catalog[0],name:"restricted",profiles:["review"]}]});
  const [{session_id}] = (await p.call({action:"contacts"})).contacts;
  const info = await p.inspect(session_id);
  assert.ok(!JSON.stringify(info).includes("restricted"));
  await assert.rejects(p.create("incomplete","alpha"),/workspace_revoked/);
});

test("自主发布遇到目录异常仍可保存消息，不能启动执行或在恢复时补跑", async t => {
  const p = setup(t);
  const options = { publisher:"agent", acpIsolationVerified:true, workspaceCatalog:p.catalog };
  await p.open(options);
  const { session_id, contact_id } = await p.create("A","alpha");
  await p.call({action:"join",session_id});
  await p.call({action:"start",session_id});
  renameSync(p.a,p.a+".old"); mkdirSync(p.a);
  const target = {contact_id};
  const op = {action:"send",target,request_id:"only",content:"no execution",wake:true};
  const r = await p.call(op);
  assert.equal(r.status,"stored_only");
  assert.equal(r.notice,"workspace_changed");
  assert.equal(r.stored,true);
  await p.stop();
  renameSync(p.a,p.a+".new"); renameSync(p.a+".old",p.a);
  await p.open(options);
  assert.deepEqual(await p.call(op),r);
  assert.equal((await p.call({action:"history",target})).messages.length,1);
  await p.stop();
  assert.equal(p.db("runtime",db=>db.prepare("SELECT count(*) n FROM runs").get()?.n),0);
});

test("已登记的默认目录离线，重启仍可查回执和历史，其他默认目录仍可执行", async t => {
  const p = setup(t);
  const defaults = {workspaces:{test:p.a,review:p.b}};
  await p.open(defaults);
  const a = await p.create("present");
  const b = await p.create("offline",undefined,"review");
  await p.stop();
  renameSync(p.b,p.b+".old");
  await p.open(defaults);
  assert.equal((await p.call({action:"workspaces",instance_id:"review"})).default_workspace.status,"unavailable");
  assert.equal((await p.inspect(b.session_id)).workspace.status,"unavailable");
  assert.equal((await p.create("offline",undefined,"review")).session_id,b.session_id);
  await assert.rejects(p.create("new",undefined,"review"),/workspace_unavailable/);
  assert.deepEqual((await p.call({action:"history",target:{contact_id:b.contact_id}})).messages,[]);
  assert.equal((await p.call({action:"start",session_id:a.session_id})).connected,true);
  assert.equal(existsSync(p.b),false);
  renameSync(p.b+".old",p.b);
  assert.equal((await p.inspect(b.session_id)).workspace.status,"ready");
});

test("自动连接成功后目录被替换，停止未确认时换回目录仍需明确停止再启动", async t => {
  const p = setup(t);
  await p.open(p.defaults);
  const {session_id} = await p.create("stop-failed");
  await p.stop();
  const initial = await startApplication(p.options);
  try { await initial.configure(session_id,{auto_start:true}); } finally { await initial.close(); }
  const store = new ProductStore(join(p.directory,"product.sqlite3"));
  const directories = localWorkspaces(store,{...p.options,...p.defaults});
  const host = await startApplication({...p.options,validation:directories.validation});
  try {
    // Exercise the last gap between L1 handing back a valid link and L2 taking ownership.
    renameSync(p.a,p.a+".old"); mkdirSync(p.a);
    let attempts = 0;
    const ws = directories.attach({
      ...host, async stop(id) {
        if (++attempts === 1) throw new Error("injected_stop_failure");
        return host.stop(id);
      },
    });
    assert.equal(host.status(session_id).connected,true);
    await ws.checkRestored(() => true);
    assert.equal(attempts,1);
    renameSync(p.a,p.a+".other"); renameSync(p.a+".old",p.a);
    assert.equal(host.status(session_id).connected,true);
    await assert.rejects(host.start(session_id),/permission_denied/);
    await assert.rejects(ws.app.start(session_id),/workspace_reconnect_required/);
    await assert.rejects(ws.app.run(session_id,"blocked","hello"),/workspace_reconnect_required/);
    await assert.rejects(ws.app.control({session_id,run_id:"blocked",action:"model",value:"two"}),
      /workspace_reconnect_required/);
    assert.throws(() => host.inspect(session_id,"blocked"),/run_missing/);
    assert.equal((await ws.app.stop(session_id)).connected,false);
    assert.equal((await ws.app.start(session_id)).connected,true);
    assert.equal(ws.blocked(session_id),null);
  } finally { store.close(); await host.close(); }
});

test("无创建回执的已存运行路径被改指私有数据，拒绝启动并保留未核实来源", async t => {
  const p = setup(t);
  const host = await startApplication(p.options);
  const session_id = "external";
  try { host.open(session_id,"test",p.a); } finally { await host.close(); }
  await p.open();
  renameSync(p.a,p.a+".old"); symlinkSync(p.directory,p.a);
  await assert.rejects(p.call({action:"start",session_id}),/workspace_changed/);
  const {workspace} = await p.inspect(session_id);
  assert.equal(workspace.source,"unverified");
  assert.equal(workspace.status,"changed");
  renameSync(p.a,p.a+".link"); renameSync(p.a+".old",p.a);
  assert.equal((await p.inspect(session_id)).workspace.status,"unverified");
  assert.equal((await p.call({action:"start",session_id})).connected,true);
});

test("创建中订阅联系人并发重试，确认后清除暂存状态且保留专用目录核验", async t => {
  const p = setup(t);
  await p.open();
  let id = "";
  const states: boolean[] = [];
  for await (const event of productClient(p.directory).events({signal:AbortSignal.timeout(5000)})) {
    if (event.type === "ready") {
      const [a,b] = await Promise.all([p.create("parallel","private"),p.create("parallel","private")]);
      assert.equal(a.session_id,b.session_id);
      assert.equal(a.can_start,true);
      assert.equal(b.can_start,true);
      id = a.session_id;
    }
    if (event.type === "contact" && event.contact.session_id === id) {
      states.push(event.contact.can_start);
      if (event.contact.can_start) break;
    }
  }
  assert.equal(states[0],false);
  assert.equal(states.at(-1),true);
  assert.equal((await p.inspect(id)).workspace.status,"ready");
  const cwd = join(p.directory,"workspaces",id);
  renameSync(cwd,cwd+".old"); mkdirSync(cwd);
  await assert.rejects(p.call({action:"start",session_id:id}),/workspace_changed/);
});
