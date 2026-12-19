import assert from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createLocalLauncher } from "./local-launch.mjs";
import * as local from "./local-install.mjs";
import { controller } from "./local-control.mjs";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

// Capture only this test's direct children. Never signal a PID found on disk.
function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "hdk-")));
  const directory = join(root, "home");
  const children: ChildProcess[] = [];
  const events = channel("child_process");
  function capture(message: unknown) { children.push((message as { process: ChildProcess }).process); }
  events.subscribe(capture);
  async function stop(signal: NodeJS.Signals = "SIGTERM") {
    for (const child of children) {
      if (child.spawnargs?.[1] !== join(import.meta.dirname, "local-launch.mjs") ||
          child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
      child.ref();
      const done = once(child, "exit");
      child.kill(signal);
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        const [code, exitSignal] = await done;
        if (signal === "SIGTERM") assert.deepEqual([code, exitSignal], [0, null]);
      } finally { clearTimeout(timeout); }
    }
  }
  t.after(async () => {
    events.unsubscribe(capture);
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  // Isolated ACP double reports missing login, without reading any credentials.
  const codexAcpPath = join(root, "codex-acp.mjs");
  const codexPath = join(root, "codex");
  writeFileSync(codexPath, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(codexAcpPath, '#!/usr/bin/env node\n' + [
    'import {createInterface} from "node:readline";',
    'import assert from "node:assert/strict";',
    'assert.match(process.env.INITIAL_AGENT_MODE, /^permission-profile:hubdek-[a-f0-9-]{36}$/);',
    'assert.equal(process.env.HUBDEK_CODEX_CLI, ' + JSON.stringify(codexPath) + ');',
    'assert.equal(process.env.CODEX_PATH, ' + JSON.stringify(join(import.meta.dirname,"codex-readonly.mjs")) + ');',
    'assert.equal(process.env.NODE_OPTIONS, undefined);',
    'for await(const line of createInterface({input:process.stdin})) {',
    '  const {id,method} = JSON.parse(line);',
    '  const payload = method === "initialize" ? { result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}}} }',
    '    : { error:{code:-32000,message:"authentication required"} };',
    '  console.log(JSON.stringify({jsonrpc:"2.0",id,...payload}));',
    '}',
  ].join("\n"), { mode: 0o700 });
  const options = { directory, codexAcpPath, codexPath };
  const launcher = createLocalLauncher(options);
  const config = join(directory, "local-launch.json");
  const ready = async () => {
    const { version } = await launcher.inspect();
    const result = await launcher.apply({ version, enabled: ["codex"] });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.state, "running");
    return result;
  };
  return { directory, root, config, children, launcher, options, ready, stop, call: productClient(directory).call };
}

test("受管 Codex 的启动入口在服务存活期间被替换，重新核验不能继续认可", async t => {
  const { root, options } = setup(t);
  for (const file of ["local-install.mjs", "codex-readonly.mjs"]) {
    copyFileSync(join(import.meta.dirname, file), join(root, file));
  }
  const isolated: typeof local = await import(join(root, "local-install.mjs"));
  const profile = isolated.installation(options).profiles.codex!;
  const entry = isolated.codexLaunch(profile.config).env.CODEX_PATH;
  renameSync(entry, entry + ".original");
  copyFileSync(entry + ".original", entry);
  assert.equal(isolated.installation(options).profiles.codex, undefined);
  assert.throws(() => isolated.codexLaunch(profile.config), /installation_unavailable/);
});

test("受管 Codex 在原生启动时只拒绝沙箱提权，保留独立的 MCP 审批和稳定的授权绑定", t => {
  const { options } = setup(t);
  writeFileSync(options.codexPath, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n');
  const profile = local.installation(options).profiles.codex!;
  const original = JSON.stringify(profile.config);
  const {env} = local.codexLaunch(profile.config);
  const id = env.INITIAL_AGENT_MODE.split(":")[1];
  assert.match(id, /^hubdek-[a-f0-9-]{36}$/);
  assert.notEqual(env.INITIAL_AGENT_MODE, local.codexLaunch(profile.config).env.INITIAL_AGENT_MODE);
  assert.equal(JSON.stringify(profile.config), original);
  assert.equal(env.HUBDEK_CODEX_CLI, options.codexPath);
  assert.equal(JSON.parse(env.CODEX_CONFIG).web_search, "disabled");
  const invoke = (...args: string[]) => JSON.parse(execFileSync(env.CODEX_PATH, args, {
    encoding:"utf8",env:{ ...local.environment(process.execPath), ...env },
  }));
  const prior = ["app-server", "-c", 'key="spaces and ; dollar $"'];
  assert.deepEqual(invoke(...prior), [...prior,
    "-c", 'permissions.' + id + '={extends=":read-only"}',
    "-c", 'default_permissions="' + id + '"',
    "-c", 'approvals_reviewer="user"',
    "-c", 'approval_policy={granular={sandbox_approval=false,rules=true,skill_approval=true,request_permissions=true,mcp_elicitations=true}}',
  ]);
  assert.deepEqual(invoke("debug", "models"), ["debug", "models"]);
});

function selection(path: string, profile = "codex") {
  return {
    valid: () => true,
    choose: async () => path,
    async confirm(item: {path: string, instance_id: string}) {
      assert.deepEqual(item, { path: realpathSync.native(path), instance_id: profile });
      return true;
    },
  };
}

test("运行中的自管服务按配置登记，目录只经原生确认，回读和重开不丢原绑定", async t => {
  const { root, directory, launcher, call, stop, config, options } = setup(t);
  const a = join(root, "档案"), b = join(root, "校对");
  mkdirSync(a); mkdirSync(b);
  const fresh = await launcher.inspect();
  const enabled = fresh.profiles.filter(p => p.available).map(p => p.agent);
  const started = await launcher.apply({ version: fresh.version, enabled });
  assert.equal(started.can_manage, true, JSON.stringify(started));
  t.diagnostic("registered profiles " + enabled.join(", "));
  const socket = () => lstatSync(join(directory, "product.sock")).ino;
  const original = socket();
  const list = async (instance_id = "codex") => (await call({ action: "workspaces", instance_id })).workspaces;
  const register = async (path: string, instance_id = "codex") => {
    const { version } = await launcher.inspect();
    const result = await launcher.addWorkspace({ version, instance_id }, selection(path, instance_id));
    assert.ok(result.workspace_id, JSON.stringify(result));
    return result.workspace_id;
  };
  const create = (request_id: string, workspace_id: string, instance_id = "codex") =>
    call({ action: "create", request_id, title: request_id, workspace_id, instance_id });
  const inspect = (session_id: string) => call({ action: "inspect", session_id });
  const first = await register(a);
  const saved = await launcher.inspect();
  assert.notEqual(saved.version, started.version);
  assert.equal(await register(a), first);
  assert.equal((await launcher.inspect()).version, saved.version);
  const second = await register(b);
  assert.notEqual(first, second);
  assert.deepEqual(await list(), [{ workspace_id: first, name: "档案", status: "ready" },
    { workspace_id: second, name: "校对", status: "ready" }]);
  const one = await create("one", first), two = await create("two", second);
  const shared = [one.session_id];
  if (enabled.includes("claude")) {
    assert.deepEqual(await list("claude"), []);
    await assert.rejects(create("other", first, "claude"), /forbidden/);
    const other = await create("other", await register(a, "claude"), "claude");
    assert.equal((await inspect(other.session_id)).can_read_workspace, false);
    shared.push(other.session_id);
  }
  assert.deepEqual((await inspect(one.session_id)).workspace.session_ids.sort(), shared.sort());
  assert.deepEqual((await inspect(two.session_id)).workspace.session_ids, [two.session_id]);
  assert.equal((await create("one", first)).session_id, one.session_id);
  await assert.rejects(create("one", second), /id_conflict/);
  assert.equal(socket(), original);
  const status = await launcher.inspect();
  for (const value of [status, await list(), await inspect(one.session_id), readFileSync(config, "utf8")]) {
    assert.ok(!JSON.stringify(value).includes(root));
  }
  const untrusted = createLocalLauncher(options);
  assert.equal((await untrusted.inspect()).manage_error, "missing_authority");
  assert.equal((await untrusted.addWorkspace({ version: status.version, instance_id: "codex" },
    selection(a))).error, "missing_authority");
  await stop("SIGKILL");
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT session_id,cwd FROM sessions").all();
    assert.equal(rows.length, shared.length + 1);
    for (const row of rows) assert.equal(row.cwd, row.session_id === two.session_id ? b : a);
  } finally { db.close(); }
  assert.equal((await untrusted.start()).can_manage, true);
  assert.equal((await launcher.inspect()).can_manage, false);
  assert.deepEqual((await inspect(one.session_id)).workspace.session_ids.sort(), shared);
  assert.equal((await create("one", first)).session_id, one.session_id);
  assert.equal((await list()).length, 2);
});

test("普通请求、额外路径、未启用配置、失效窗口、取消及确认时路径替换都不登记", async t => {
  const { root, directory, config, launcher, ready, call, stop } = setup(t);
  const { version } = await ready();
  const input = { version, instance_id: "codex" };
  const a = join(root, "photos"), alias = join(root, "alias");
  mkdirSync(a);
  const before = readFileSync(config);
  for (const op of [
    { action: "add_workspace", ...input, path: a },
    { action: "workspaces", instance_id: "codex", path: a },
    { action: "create", instance_id: "codex", title: "A", request_id: "one", path: a },
    { action: "create", instance_id: "codex", title: "A", request_id: "one", workspace_id: a },
  ]) await assert.rejects(call(op), /invalid_request/);
  let chooses = 0;
  const denied = { ...selection(a), choose: async () => { chooses++; return a; } };
  for (const extra of [{ path: a }, { cwd: a }, { profiles: ["codex"] }, { workspace_id: "a" }]) {
    assert.equal((await launcher.addWorkspace({ ...input, ...extra }, denied)).error, "invalid_request");
  }
  assert.equal((await launcher.addWorkspace({ ...input, instance_id: "claude" }, denied)).error, "forbidden");
  assert.equal((await launcher.addWorkspace({ ...input, version: "stale" }, denied)).error, "version_conflict");
  assert.equal(chooses, 0);
  for (const invalid of [directory, root, "/", config, ".", join(root, "missing")]) {
    assert.equal((await launcher.addWorkspace(input, selection(invalid))).error, "invalid_workspace");
  }
  assert.equal((await launcher.addWorkspace(input, { ...denied, choose: async () => undefined })).error, "cancelled");
  assert.equal((await launcher.addWorkspace(input, { ...denied, confirm: async () => false })).error, "cancelled");
  let valid = true;
  const expired = await launcher.addWorkspace(input, {
    ...denied, valid: () => valid, confirm: async () => { valid = false; return true; },
  });
  assert.equal(expired.error, "restricted_launch");
  const swapped = await launcher.addWorkspace(input, { ...selection(a),
    confirm: async () => { renameSync(a, a + ".old"); mkdirSync(a); return true; } });
  assert.equal(swapped.error, "workspace_changed");
  symlinkSync(a, alias);
  const redirected = await launcher.addWorkspace(input, { ...selection(alias),
    confirm: async () => { renameSync(alias, alias + ".old"); symlinkSync(directory, alias); return true; } });
  assert.equal(redirected.error, "workspace_changed");
  assert.equal((await launcher.addWorkspace(input, selection(alias))).error, "invalid_workspace");
  assert.deepEqual(readFileSync(config), before);
  assert.deepEqual((await call({ action: "workspaces", instance_id: "codex" })).workspaces, []);
  assert.deepEqual((await call({ action: "contacts" })).contacts, []);
  await stop();
  const db = new DatabaseSync(join(directory, "product.sqlite3"), { readOnly: true });
  try { assert.deepEqual(db.prepare("SELECT id FROM workspace_roots").all(), []); }
  finally { db.close(); }
});

test("原生确认期间拒绝第二个窗口，旧版本不能覆盖，失去启动通道后只读且服务继续", async t => {
  const { root, launcher, ready, children, call, config } = setup(t);
  const { version } = await ready();
  const input = { version, instance_id: "codex" };
  const a = join(root, "one"), b = join(root, "two");
  mkdirSync(a); mkdirSync(b);
  const before = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const slow = launcher.addWorkspace(input, {
    ...selection(a), confirm: async () => { before.resolve(); await resume.promise; return true; },
  });
  await before.promise;
  let opened = false;
  const fast = await launcher.addWorkspace(input, {
    ...selection(b), choose: async () => { opened = true; return b; },
  });
  resume.resolve();
  const accepted = await slow;
  assert.equal(fast.error, "launch_busy");
  assert.equal(opened, false);
  assert.ok(accepted.workspace_id);
  assert.equal((await launcher.addWorkspace(input, selection(b))).error, "version_conflict");
  const active = await launcher.inspect();
  assert.equal(active.can_manage, true);
  const data = readFileSync(config);
  children[0].stdio[4]?.destroy();
  const disconnected = await launcher.inspect();
  assert.equal(disconnected.state, "running");
  assert.equal(disconnected.can_manage, false);
  assert.equal(disconnected.manage_error, "missing_authority");
  assert.equal((await launcher.addWorkspace({ ...input, version: active.version }, selection(a))).error, "missing_authority");
  assert.deepEqual(readFileSync(config), data);
  const list = await call({ action: "workspaces", instance_id: "codex" });
  assert.deepEqual(list.workspaces, [{ workspace_id: accepted.workspace_id, name: "one", status: "ready" }]);
  assert.equal((await call({ action: "create", title: "safe", request_id: "one", instance_id: "codex",
    workspace_id: accepted.workspace_id })).connected, false);
});

test("管理管道在提交后先收到 EOF 再报 EPIPE，失去回执不会停止产品服务", async t => {
  const { root, options, call } = setup(t);
  const path = join(root, "photos"), nodePath = join(root, "node"), fault = join(root, "late-error.mjs");
  const marker = join(root, "injected");
  mkdirSync(path);
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' --import '" + fault + "' \"$@\"\n", { mode: 0o700 });
  // Inject just the completion order of a failed pipe write. readline has
  // already removed its own error listener when the asynchronous error arrives.
  writeFileSync(fault, [
    'import {Socket} from "node:net";',
    'import {writeFileSync} from "node:fs";',
    'const write = Socket.prototype.write;',
    'Socket.prototype.write = function(data,...rest) {',
    '  if (this._handle?.fd === 4 && typeof data === "string" && data.startsWith(\'{"workspace_id":\')) {',
    // After the control socket closes, an HTTP response can reuse its fd.
    '    Socket.prototype.write = write;',
    '    writeFileSync(' + JSON.stringify(marker) + ',"late error");',
    '    this.emit("end");',
    '    process.nextTick(() => this.emit("error",Object.assign(new Error("write EPIPE"),{code:"EPIPE"})));',
    '    return false;',
    '  }',
    '  return write.call(this,data,...rest);',
    '};',
  ].join("\n"));
  const launcher = createLocalLauncher({ ...options, nodePath });
  const fresh = await launcher.inspect();
  const { version } = await launcher.apply({ version: fresh.version, enabled: ["codex"] });
  const result = await launcher.addWorkspace({ version, instance_id: "codex" }, selection(path));
  assert.equal(existsSync(marker), true);
  assert.equal(result.error, "service_unconfirmed");
  const status = await launcher.inspect();
  assert.equal(status.state, "running");
  assert.equal(status.can_manage, false);
  const reads = await Promise.all(Array.from({ length: 8 }, () =>
    call({ action: "workspaces", instance_id: "codex" })));
  for (const { workspaces } of reads) {
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0].name, "photos");
  }
});

test("数据目录改到已登记目录之下时，停用重叠项，其他会话仍可用", async t => {
  const { root, options, stop } = setup(t);
  const base = join(root, "base"), parent = join(root, "current");
  const overlap = join(root, "project"), safe = join(root, "independent");
  for (const path of [base, overlap, safe]) mkdirSync(path);
  symlinkSync(base, parent, "dir");
  const directory = join(parent, "home");
  const launcher = createLocalLauncher({ ...options, directory });
  const { call } = productClient(directory);
  const { version } = await launcher.inspect();
  assert.equal((await launcher.apply({ version, enabled:["codex"] })).state, "running");
  async function add(path: string, title: string) {
    const { version } = await launcher.inspect();
    const { workspace_id } = await launcher.addWorkspace({ version, instance_id:"codex" }, selection(path));
    assert.ok(workspace_id);
    const input = { action:"create", instance_id:"codex", title, request_id:title, workspace_id };
    return { input, session_id:(await call(input)).session_id };
  }
  const a = await add(overlap, "a"), b = await add(safe, "b");
  await stop();
  renameSync(directory, join(overlap, "home"));
  renameSync(parent, parent + ".old");
  symlinkSync(overlap, parent, "dir");
  const result = await launcher.start();
  assert.equal(result.state, "running", JSON.stringify(result));
  assert.equal((await call({action:"inspect",session_id:a.session_id})).workspace.status, "revoked");
  await assert.rejects(call({action:"start",session_id:a.session_id}), /workspace_revoked/);
  await assert.rejects(call({...a.input,request_id:"a2"}), /forbidden/);
  assert.equal((await call({action:"inspect",session_id:b.session_id})).workspace.status, "ready");
  assert.equal((await call({...b.input,request_id:"b2"})).can_start, true);
});

test("单个目录身份缺失或不匹配只阻断对应会话，不能按现有路径补登记", async t => {
  const { root, directory, launcher, ready, stop, call } = setup(t);
  const original = await ready();
  const rows: {path: string, request: {title: string, workspace_id: string}, session_id: string, contact_id: string}[] = [];
  for (const title of ["missing", "changed", "independent"]) {
    const path = join(root, title);
    mkdirSync(path);
    const { version } = await launcher.inspect();
    const { workspace_id } = await launcher.addWorkspace({ version, instance_id: "codex" }, selection(path));
    assert.ok(workspace_id);
    const request = { action: "create", instance_id: "codex", title, request_id: title, workspace_id };
    const contact = await call(request);
    rows.push({ path, request, session_id: contact.session_id, contact_id: contact.contact_id });
  }
  await stop();
  const db = new DatabaseSync(join(directory, "product.sqlite3"));
  try {
    db.prepare("DELETE FROM workspace_roots WHERE id=?").run(rows[0].request.workspace_id);
    db.prepare("UPDATE workspace_roots SET identity='unmatched' WHERE id=?").run(rows[1].request.workspace_id);
  } finally { db.close(); }
  const next = await launcher.start();
  assert.equal(next.state, "running", JSON.stringify(next));
  assert.notEqual(original.version, next.version);
  for (const { path, request, session_id, contact_id } of rows.slice(0, 2)) {
    const info = await call({ action: "inspect", session_id });
    assert.ok(["changed", "revoked"].includes(info.workspace.status));
    await assert.rejects(call({ action: "start", session_id }), /workspace_(changed|revoked)/);
    await assert.rejects(call({ ...request, request_id: request.title + "-new" }), /forbidden|workspace_changed/);
    assert.deepEqual((await call({ action: "history", target: { contact_id } })).messages, []);
    const input = { version: next.version, instance_id: "codex" };
    assert.equal((await launcher.addWorkspace(input, selection(path))).error, "workspace_changed");
    renameSync(path, path + ".original"); mkdirSync(path);
    assert.equal((await launcher.addWorkspace(input, selection(path))).error, "workspace_changed");
  }
  assert.equal((await call({ action: "inspect", session_id: rows[2].session_id })).workspace.status, "ready");
  assert.equal((await call({ ...rows[2].request, request_id: "unaffected" })).can_start, true);
  await stop();
  const after = new DatabaseSync(join(directory, "product.sqlite3"), { readOnly: true });
  try {
    const read = after.prepare("SELECT identity FROM workspace_roots WHERE id=?");
    assert.equal(read.get(rows[0].request.workspace_id), undefined);
    assert.equal(read.get(rows[1].request.workspace_id)?.identity, "unmatched");
  } finally { after.close(); }
});

test("未知占用的目录被改名仍不能新登记，其他目录可用且原占用保留", async t => {
  const { root, launcher, directory, ready, stop, call } = setup(t);
  const a = join(root, "work"), separate = join(root, "independent");
  mkdirSync(a); mkdirSync(separate);
  const { version } = await ready();
  const input = { version, instance_id: "codex" };
  const { workspace_id } = await launcher.addWorkspace(input, selection(a));
  assert.ok(workspace_id);
  const { session_id } = await call({ action: "create", instance_id: "codex", title: "A", request_id: "one", workspace_id });
  await stop();
  // A run that was still in flight when the isolated process died.
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"));
  try {
    db.prepare("INSERT INTO runs(run_id,session_id,input_hash,status) VALUES ('unverified',?,'hash','running')").run(session_id);
  } finally { db.close(); }
  const next = await launcher.start();
  const change = { ...input, version: next.version };
  assert.equal((await launcher.addWorkspace(change, selection(a))).error, "session_uncertain");
  renameSync(a, a + ".moved");
  assert.equal((await launcher.addWorkspace(change, selection(a + ".moved"))).error, "session_uncertain");
  assert.ok((await launcher.addWorkspace(change, selection(separate))).workspace_id);
  const info = await call({ action: "inspect", session_id });
  assert.equal(info.state, "unknown");
  assert.equal(info.last_run.run_id, "unverified");
  assert.equal((await call({ action: "workspaces", instance_id: "codex" })).workspaces.length, 2);
});

test("目录失效和同名替换跨重启仍受阻，归还原目录后检查只恢复可操作状态", async t => {
  const { root, launcher, options, ready, stop, call } = setup(t);
  const a = join(root, "work"), marker = join(root, "started");
  mkdirSync(a);
  writeFileSync(options.codexAcpPath, "#!/bin/sh\ntouch " + marker + "\nexit 1\n");
  const { version } = await ready();
  const input = { version, instance_id: "codex" };
  const { workspace_id } = await launcher.addWorkspace(input, selection(a));
  assert.ok(workspace_id);
  const create = { action: "create", instance_id: "codex", title: "A", request_id: "one", workspace_id };
  const { session_id, contact_id } = await call(create);
  const { settings } = await call({ action: "session_settings", session_id });
  await call({ action: "update_session", session_id, expected: settings, changes: { auto_start: true } });
  async function check(status: string) {
    assert.equal((await call({ action: "inspect", session_id })).workspace.status, status);
    const [contact] = (await call({ action: "contacts" })).contacts;
    assert.equal(contact.connected, false);
    assert.equal(contact.can_start, status === "ready");
    assert.equal(existsSync(marker), false);
  }
  renameSync(a, a + ".old");
  await check("unavailable");
  await stop();
  mkdirSync(a);
  const changed = await launcher.start();
  assert.equal(changed.can_manage, true);
  await check("changed");
  const rebound = await launcher.addWorkspace({ ...input, version: changed.version }, selection(a));
  assert.equal(rebound.error, "workspace_changed");
  await assert.rejects(call({ ...create, request_id: "two" }), /workspace_changed/);
  await assert.rejects(call({ action: "start", session_id }), /workspace_changed/);
  assert.equal((await call(create)).session_id, session_id);
  assert.deepEqual((await call({ action: "history", target: { contact_id } })).messages, []);
  await call({ action: "stop", session_id });
  renameSync(a, a + ".replacement"); renameSync(a + ".old", a);
  await check("ready");
});

test("空白接入后公开接口可建会话，重开沿用原配置，未登录不冒充联通", async t => {
  const { directory, launcher, ready, options, children, stop, call, config } = setup(t);
  const fresh = await launcher.inspect();
  assert.equal(fresh.state, "empty");
  assert.deepEqual(fresh.profiles.find(p => p.agent === "codex"),
    { agent: "codex", instance_id: "codex", enabled: false, available: true });
  assert.equal((await launcher.start()).error, "not_configured");
  assert.equal(existsSync(directory), false);
  const active = await ready();
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(lstatSync(config).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(active).includes(directory));
  assert.ok(!readFileSync(config, "utf8").includes(options.codexAcpPath));
  assert.equal((await launcher.start()).state, "running");
  assert.equal(children.length, 1);
  assert.equal(children[0].connected, false);
  const { profiles, policy } = await call({ action: "contacts" });
  assert.deepEqual(profiles, [{ instance_id: "codex", agent: "codex" }]);
  assert.equal(policy.mode, "direct");
  assert.equal(policy.peer_turns, 0);
  const { session_id } = await call({ action: "create", instance_id: "codex", title: "A", request_id: "1" });
  await call({ action: "join", session_id });
  const inspection = await call({ action: "inspect", session_id });
  assert.equal(inspection.control_enabled, false);
  assert.equal(inspection.recovery_enabled, false);
  assert.equal(inspection.can_read_workspace, false);
  assert.deepEqual(inspection.registered_tools.sort(), ["discover", "reply", "send"]);
  await assert.rejects(call({ action: "start", session_id }), /authentication_required/);
  assert.deepEqual((await call({ action: "recent" })).conversations, []);
  await stop();
  const reopened = createLocalLauncher(options);
  assert.equal((await reopened.inspect()).state, "configured");
  assert.equal((await reopened.start()).state, "running");
  assert.equal((await call({ action: "contacts" })).contacts[0].session_id, session_id);
  await stop("SIGKILL");
  assert.equal((await reopened.start()).state, "running");
  assert.equal((await call({ action: "contacts" })).contacts[0].session_id, session_id);
});

test("拒绝网页提交命令、环境、路径、伪造名称和版本，拒绝后不创建目录", async t => {
  const { directory, launcher, children } = setup(t);
  const { version } = await launcher.inspect();
  for (const extra of [{ command: "/bin/sh" }, { directory }, { env: {} }, { args: [] }, { nodePath: "node" },
    { enabled: ["codex", "codex"] }, { enabled: ["claude", "user"] }, { enabled: [] }]) {
    assert.equal((await launcher.apply({ version, enabled: ["codex"], ...extra })).error, "invalid_request");
  }
  assert.equal((await launcher.apply({ version: "wrong", enabled: ["codex"] })).error, "version_conflict");
  assert.equal(existsSync(directory), false);
  assert.equal(children.length, 0);
});

test("未安装、npm 仅有 CLI 脚本、可修改的程序和路径劫持均不能冒充核准安装", async t => {
  const { root, directory, options, children } = setup(t);
  const folder = join(root, "node_modules/@openai/codex/bin");
  mkdirSync(folder, { recursive: true });
  const script = join(folder, "codex.js");
  const probe = join(root, "unexpected");
  const untrusted = join(root, "codex-acp");
  const fake = "#!/bin/sh\ntouch " + probe + "\n";
  writeFileSync(script, fake, { mode: 0o700 });
  writeFileSync(untrusted, fake, { mode: 0o700 });
  chmodSync(untrusted, 0o777);
  const oldPath = process.env.PATH;
  process.env.PATH = ".:" + root;
  try {
    for (const choice of [{ codexPath: script }, { codexAcpPath: untrusted },
      { codexAcpPath: "codex-acp" }, { codexAcpPath: join(root, "missing") }]) {
      const launcher = createLocalLauncher({ ...options, ...choice });
      const status = await launcher.inspect();
      assert.equal(status.profiles.find(p => p.agent === "codex")?.available, false);
      assert.equal((await launcher.apply({ version: status.version, enabled: ["codex"] })).error, "installation_unavailable");
    }
    const missing = createLocalLauncher({ ...options, nodePath: join(root, "absent") });
    const { version } = await missing.inspect();
    assert.equal((await missing.apply({ version, enabled: ["codex"] })).error, "node_unavailable");
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  }
  assert.equal(existsSync(directory), false);
  assert.equal(existsSync(probe), false);
  assert.equal(children.length, 0);
});

test("宿主配置和会话范围限制不可通过自管启动丢弃，普通数据目录和目录链接拒绝接管", async t => {
  const { directory, launcher, children, root } = setup(t);
  const input = { version: (await launcher.inspect()).version, enabled: ["codex"] };
  for (const key of ["PRODUCT_SESSIONS", "product_sessions", "HUBDEK_ACTIONS", "HUBDEK_INSTANCES"]) {
    process.env[key] = "[]";
    try {
      assert.equal((await launcher.inspect()).state, "unavailable");
      assert.equal((await launcher.apply(input)).error, "restricted_launch");
    } finally { delete process.env[key]; }
  }
  assert.equal(existsSync(directory), false);
  const other = join(root, "original");
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, directory);
  assert.equal((await launcher.apply(input)).error, "private_directory_required");
  assert.deepEqual(readdirSync(other), []);
  renameSync(directory, directory + "-link");
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o755);
  assert.equal((await launcher.apply(input)).error, "private_directory_required");
  assert.deepEqual(readdirSync(directory), []);
  chmodSync(directory, 0o700);
  const version = (await launcher.inspect()).version;
  writeFileSync(join(directory, "sentinel"), "preserved");
  assert.equal((await launcher.apply({ ...input, version })).state, "external");
  assert.equal((await launcher.start()).state, "external");
  assert.deepEqual(readdirSync(directory), ["sentinel"]);
  assert.equal(children.length, 0);
});

test("已有外部服务与停机后再占用目录的服务都保留原权限和套接字", async t => {
  const { directory, launcher, config, ready, stop, call, children, root } = setup(t);
  for (const managed of [false, true]) {
    if (managed) { await ready(); await stop(); }
    const version = (await launcher.inspect()).version;
    const close = await serveProduct({ directory, instances: { codex: { adapter: "claude-sdk" } }, sessions: [] });
    const path = join(directory, "product.sock");
    const inode = lstatSync(path).ino;
    const before = managed && readFileSync(config);
    const count = children.length;
    try {
      assert.equal((await launcher.inspect()).state, "external");
      assert.equal((await launcher.inspect()).can_manage, false);
      assert.equal((await launcher.addWorkspace({ version, instance_id: "codex" },
        selection(root))).error, "external_service");
      assert.equal((await launcher.apply({ version, enabled: ["codex"] })).state, "external");
      assert.equal((await launcher.start()).state, "external");
      assert.equal(children.length, count);
      assert.equal(lstatSync(path).ino, inode);
      assert.deepEqual(await call({ action: "contacts" }), { contacts: [], profiles: [] });
      await assert.rejects(call({ action: "create", instance_id: "codex", title: "A", request_id: "1" }), /forbidden/);
      if (managed) assert.deepEqual(readFileSync(config), before);
      else assert.equal(existsSync(config), false);
    } finally { await close(); }
    if (!managed) renameSync(directory, join(root, "external"));
  }
});

for (const committed of [false, true]) test("目录授权发布" + (committed ? "后" : "前") + "失联，重开只用已生效登记", async t => {
  const { root, config, options, launcher, call, children, directory } = setup(t);
  const a = join(root, "archive"), nodePath = join(root, "node"), fault = join(root, "fault.mjs");
  mkdirSync(a);
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' --import '" + fault + "' \"$@\"\n", { mode: 0o700 });
  // Only the process created by this test is interrupted. The crash is just
  // before or after the host's atomic rename, with the immutable pin on disk.
  writeFileSync(fault, [
    'import fs from "node:fs";',
    'import {syncBuiltinESMExports} from "node:module";',
    'const rename = fs.renameSync;',
    'fs.renameSync = function(source,destination) {',
    '  const fail = destination === ' + JSON.stringify(config) + ' && JSON.parse(fs.readFileSync(source)).workspaces;',
    '  if (fail && !' + committed + ') process.kill(process.pid,"SIGKILL");',
    '  const result = rename(source,destination);',
    '  if (fail) process.kill(process.pid,"SIGKILL");',
    '  return result;',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const interrupted = createLocalLauncher({ ...options, nodePath });
  const fresh = await interrupted.inspect();
  const { version, can_manage } = await interrupted.apply({ version: fresh.version, enabled: ["codex"] });
  assert.equal(can_manage, true);
  children[0].ref();
  const exit = once(children[0], "exit");
  const result = await interrupted.addWorkspace({ version, instance_id: "codex" }, selection(a));
  assert.equal(result.error, "service_unconfirmed");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  const db = new DatabaseSync(join(directory, "product.sqlite3"), { readOnly: true });
  let id;
  try {
    const pins = db.prepare("SELECT id FROM workspace_roots").all();
    assert.equal(pins.length, 1);
    id = pins[0].id;
  } finally { db.close(); }
  const next = await launcher.start();
  assert.equal(next.can_manage, true);
  const list = async () => (await call({ action: "workspaces", instance_id: "codex" })).workspaces;
  assert.equal((await list()).length, committed ? 1 : 0);
  if (!committed) {
    await assert.rejects(call({ action: "create", title: "A", request_id: "create", instance_id: "codex",
      workspace_id: id }), /forbidden/);
  }
  const retry = await launcher.addWorkspace({ version: next.version, instance_id: "codex" }, selection(a));
  assert.equal(retry.workspace_id, id);
  assert.deepEqual(await list(), [{ workspace_id: id, name: "archive", status: "ready" }]);
  assert.deepEqual((await call({ action: "contacts" })).contacts, []);
});

test("相同版本并发只生效一次，旧窗口与热改不能覆盖绑定，启动失败保留上次可用配置", async t => {
  const { directory, launcher, options, config, stop, call } = setup(t);
  mkdirSync(directory, { mode: 0o700 });
  const { version } = await launcher.inspect();
  const input = { version, enabled: ["codex"] };
  const results = await Promise.all([launcher.apply(input), createLocalLauncher(options).apply(input)]);
  assert.equal(results.filter(r => !r.error && r.state === "running").length, 1, JSON.stringify(results));
  const first = readFileSync(config);
  assert.equal((await launcher.apply(input)).error, "version_conflict");
  const active = await launcher.inspect();
  assert.equal((await launcher.apply({ version: active.version, enabled: ["claude", "codex"] })).error, "service_running");
  assert.deepEqual(readFileSync(config), first);
  await stop();
  const saved = await launcher.inspect();
  const confirmed = { version: saved.version, enabled: saved.profiles.filter(p => p.enabled).map(p => p.agent) };
  assert.equal((await launcher.apply({ version: saved.version, enabled: ["claude"] })).error, "binding_required");
  const database = join(directory, "product.sqlite3");
  renameSync(database, database + ".original");
  writeFileSync(database, "unreadable store for startup test");
  const next = saved.profiles.filter(p => p.available).map(p => p.agent);
  assert.equal((await launcher.apply({ version: saved.version, enabled: next })).error, "launch_failed");
  assert.deepEqual(readFileSync(config), first);
  assert.equal(existsSync(join(directory, "product.sock")), false);
  renameSync(database + ".original", database);
  assert.equal((await launcher.start()).state, "running");
  assert.deepEqual((await call({ action: "contacts" })).profiles, [{ instance_id: "codex", agent: "codex" }]);
  await stop();
  const revision = (await launcher.inspect()).version;
  assert.notEqual(revision, confirmed.version);
  assert.equal((await launcher.apply(confirmed)).error, "version_conflict");
  assert.equal(existsSync(join(directory, "product.sock")), false);
  const added = await launcher.apply({ version: revision, enabled: next });
  assert.equal(added.state, "running", JSON.stringify(added));
  assert.deepEqual((await call({ action: "contacts" })).profiles, next.map(agent => ({ instance_id: agent, agent })));
  t.diagnostic("loaded " + next.join(", "));
});

test("同名替代程序或复制的登记文件不能改绑，恢复原对象后可重开", async t => {
  const { directory, launcher, config, options, ready, stop, children } = setup(t);
  await ready();
  await stop();
  const file = options.codexAcpPath;
  const original = readFileSync(config);
  renameSync(file, file + ".original");
  assert.equal((await launcher.start()).error, "installation_unavailable");
  copyFileSync(file + ".original", file);
  assert.equal((await launcher.start()).error, "installation_changed");
  assert.deepEqual(readFileSync(config), original);
  renameSync(file + ".original", file);
  renameSync(directory, directory + ".original");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(config, original, { mode: 0o600 });
  assert.equal((await launcher.start()).error, "invalid_configuration");
  assert.deepEqual(readdirSync(directory), ["local-launch.json"]);
  assert.equal(children.length, 1);
  renameSync(directory, directory + ".copy");
  renameSync(directory + ".original", directory);
  assert.equal((await launcher.start()).state, "running");
});

test("空目录登记时出现外部文件，冲突及重试均不能接管，也不能移除接替者", async t => {
  const { options, directory, root, config } = setup(t);
  const nodePath = join(root, "node");
  const injection = join(root, "competing-writer.mjs");
  const foreign = join(directory, "existing-record");
  // Inject only the competing filesystem change, before the post-claim
  // directory check. Both attempts use the public launcher unchanged.
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' --import '" + injection + "' \"$@\"\n",
    { mode: 0o700 });
  const launcher = createLocalLauncher({ ...options, nodePath });
  for (const replaced of [false, true]) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(injection, [
      'import fs from "node:fs";',
      'import {syncBuiltinESMExports} from "node:module";',
      'const list = fs.readdirSync;',
      'fs.readdirSync = function(path, ...args) {',
      '  const marker = ' + JSON.stringify(config) + ', other = ' + JSON.stringify(foreign) + ';',
      '  if (path === ' + JSON.stringify(directory) + ' && fs.existsSync(marker) && !fs.existsSync(other)) {',
      '    fs.writeFileSync(other, "foreign");',
      ...(replaced ? ['    fs.renameSync(marker, marker + ".moved"); fs.writeFileSync(marker, "replacement");'] : []),
      '  }',
      '  return list.call(this, path, ...args);',
      '};',
      'syncBuiltinESMExports();',
    ].join("\n"));
    const apply = async () => launcher.apply({ version: (await launcher.inspect()).version, enabled: ["codex"] });
    assert.equal((await apply()).error, "version_conflict");
    const result = await apply();
    assert.equal(result.state, replaced ? "unavailable" : "external");
    assert.equal(readFileSync(foreign, "utf8"), "foreign");
    assert.equal(existsSync(join(directory, "product.sqlite3")), false);
    if (replaced) assert.equal(readFileSync(config, "utf8"), "replacement");
    else assert.deepEqual(readdirSync(directory), ["existing-record"]);
    renameSync(directory, directory + "-" + String(replaced));
  }
});

test("后台监听后、登记发布前退出，显式重开恢复原绑定，活跃的其他服务仍不能接管", async t => {
  const { launcher, options, ready, directory, config, root, stop, call } = setup(t);
  await ready();
  const original = await call({action:"create", instance_id:"codex", title:"B", request_id:"s1"});
  await stop();
  const file = join(root, "during-publication.mjs"), nodePath = join(root, "node");
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' --import '" + file + "' \"$@\"\n", { mode: 0o700 });
  // Only interrupt the test's own child, immediately before the final atomic rename.
  writeFileSync(file, [
    'import fs from "node:fs";',
    'import {syncBuiltinESMExports} from "node:module";',
    'const rename = fs.renameSync;',
    'fs.renameSync = function(source, destination) {',
    '  if (destination === ' + JSON.stringify(config) + ' && !JSON.parse(fs.readFileSync(source)).starting && fs.existsSync(' + JSON.stringify(join(directory, "product.sock")) + ')) process.kill(process.pid, "SIGKILL");',
    '  return rename(source, destination);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const interrupted = await createLocalLauncher({ ...options, nodePath }).start();
  assert.equal(interrupted.error, "launch_failed");
  assert.equal(existsSync(join(directory, "product.sock")), true);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).starting, true);
  const close = await serveProduct({ directory, instances: {codex: {adapter:"claude-sdk"}}, sessions:[] });
  try {
    assert.equal((await launcher.start()).state, "external");
    assert.deepEqual(await call({action:"contacts"}), {contacts:[], profiles:[]});
  } finally { await close(); }
  assert.equal((await createLocalLauncher({ ...options, nodePath }).start()).error, "launch_failed");
  const saved = await launcher.inspect();
  assert.equal(saved.state, "configured");
  assert.deepEqual(saved.profiles.filter(p => p.enabled).map(p=>p.agent), ["codex"]);
  const resumed = await launcher.start();
  assert.equal(resumed.state, "running");
  assert.deepEqual((await call({action:"contacts"})).contacts.map((c: {session_id:string})=>c.session_id), [original.session_id]);
});

test("首次启动通过配置核对但最终登记未写入，显式重试不丢失本机目录", async t => {
  const { config, options, launcher, root, directory } = setup(t);
  const nodePath = join(root, "node"), fault = join(root, "publish-failure.mjs");
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' --import '" + fault + "' \"$@\"\n", { mode: 0o700 });
  writeFileSync(fault, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const rename = fs.renameSync;',
    'fs.renameSync = function(source, dest) {',
    '  if (dest === ' + JSON.stringify(config) + ' && JSON.parse(fs.readFileSync(source)).socket) throw new Error("write failed");',
    '  return rename(source, dest);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const first = createLocalLauncher({ ...options, nodePath });
  const result = await first.apply({ version: (await first.inspect()).version, enabled: ["codex"] });
  assert.equal(result.error, "launch_failed");
  assert.ok(!existsSync(join(directory, "product.sock")));
  const retry = await launcher.inspect();
  assert.equal(retry.state, "empty");
  assert.equal(retry.profiles.some(p => p.enabled), false);
  assert.equal((await launcher.apply({ version: retry.version, enabled: ["codex"] })).state, "running");
});

test("方向变更预查失败不得提示为启动失败，也不能打开确认框", async t => {
  const { launcher, ready, call } = setup(t);
  const { version } = await ready();
  const { session_id } = await call({ action:"create", instance_id:"codex", title:"已存在", request_id:"visible" });
  const native = {valid:()=>true, confirm:async()=>assert.fail("invalid direction must not prompt")};
  const input = { version, session_id, target_session_id:"missing", restricted:true,
    expected:{version:"unused",restricted:false} };
  const errors = [];
  for (const edit of [input,{...input,target_session_id:session_id},{...input,version:""}]) {
    errors.push((await launcher.setPeerRestriction(edit,native)).error);
  }
  assert.deepEqual(errors, ["not_found","invalid_request","invalid_request"]);
});

test("确认回执管道半关闭后不再写入，不复用失去的回执", async t => {
  const { root } = setup(t);
  const path = join(root,"control.sock");
  const server = createServer({ allowHalfOpen:true });
  t.after(() => { server.close(); });
  server.listen(path);
  await once(server,"listening");
  const connected = once(server,"connection");
  const pipe = createConnection({ path, allowHalfOpen:true });
  t.after(() => pipe.destroy());
  const [peer] = await connected;
  t.after(() => peer.destroy());
  const channel = controller(pipe, path);
  const change = {action:"restrict_peer" as const, version:"x",
    edit:{session_id:"a",target_session_id:"b",restricted:true,expected:{version:"y",restricted:false}}};
  const pending = channel.request(change);
  await once(peer,"data");
  peer.end();
  assert.equal((await pending).error, "service_unconfirmed");
  assert.equal(channel.active(),false);
  assert.equal(pipe.destroyed,true);
  assert.equal((await channel.request(change)).error,"missing_authority");
});

test("本机方向限制只接受启动者原生确认，重开、重启、撤销和迟到确认分别复核", async t => {
  const { launcher, options, call, ready, stop } = setup(t);
  const active = await ready();
  assert.equal(active.can_manage, true);
  const create = async (title: string) => (await call({
    action: "create", request_id: title, instance_id: "codex", title,
  })).session_id as string;
  const a = await create("前台"), b = await create("配乐"), c = await create("场记");
  const read = (session_id = a, target_session_id = b) =>
    call({action:"permissions", session_id, target_session_id});
  let confirmations = 0;
  const confirm = async (shown: { session_id: string; target_session_id: string; restricted: boolean }) => {
    assert.equal(shown.session_id, a);
    assert.equal(shown.target_session_id, b);
    confirmations++;
    return true;
  };
  const native = { valid: () => true, confirm };
  async function change(restricted: boolean) {
    const { version, restricted: current } = await read();
    return { version: (await launcher.inspect()).version, session_id: a, target_session_id: b,
      expected: {version, restricted:current}, restricted };
  }
  const deny = await change(true);
  await assert.rejects(call({action:"set_peer_restriction", ...deny}));
  const foreign = createLocalLauncher(options);
  assert.equal((await foreign.inspect()).can_manage, false);
  assert.equal((await foreign.setPeerRestriction(deny, native)).error, "missing_authority");
  assert.equal((await launcher.setPeerRestriction(deny, {...native, valid:()=>false})).error, "restricted_launch");
  assert.equal(confirmations, 0);
  assert.equal((await launcher.setPeerRestriction(deny, {...native, confirm:async()=>false})).error,"cancelled");
  let open = true;
  assert.equal((await launcher.setPeerRestriction(deny,
    {valid:()=>open, confirm:async()=>{ open = false; return true; }})).error, "restricted_launch");
  assert.equal(confirmations, 0);
  assert.equal((await read()).restricted, false);
  const changed = await launcher.setPeerRestriction(deny, { ...native, confirm: async shown => {
    const busy = await launcher.addWorkspace({version:deny.version,instance_id:"codex"}, {
      valid:()=>true, choose:async()=>assert.fail("overlapping directory prompt"),
      confirm:async()=>assert.fail("overlapping confirmation"),
    });
    assert.equal(busy.error, "launch_busy");
    return confirm(shown);
  }});
  assert.equal(changed.restricted, true, changed.error);
  assert.equal((await read()).version, changed.version);
  assert.equal((await read(b,a)).restricted, false);
  assert.equal((await read(a,c)).restricted, false);
  assert.equal((await read(a,await create("新同事"))).restricted, false);
  assert.equal((await launcher.setPeerRestriction(deny,native)).error, "version_conflict");
  const undo = await change(false);
  const late = await launcher.setPeerRestriction(undo, { ...native, confirm:async () => {
    await stop();
    await ready();
    return true;
  }});
  assert.equal(late.error, "version_conflict");
  assert.equal((await read()).restricted,true);
  assert.equal((await launcher.setPeerRestriction(undo,native)).error,"version_conflict");
  const unblock = await launcher.setPeerRestriction(await change(false), native);
  assert.equal(unblock.restricted, false, unblock.error);
  assert.equal((await read()).restricted, false);
});

async function managedPair(t: TestContext) {
  const fixture = setup(t);
  const { call, ready } = fixture;
  const { version } = await ready();
  const create = async (title: string) => (await call({
    action:"create", request_id:title, instance_id:"codex", title,
  })).session_id as string;
  const session_id = await create("原稿"), target_session_id = await create("校对");
  const pair = { session_id, target_session_id };
  const read = (from = session_id, to = target_session_id) =>
    call({ action:"permissions", session_id:from, target_session_id:to });
  const policy = async () => (await call({ action:"contacts" })).policy;
  const grant = { version, ...pair, expected:(await read()).execution, allowed:true };
  const limit = async (peer_turns: number) => {
    const current = await policy();
    return { version, expected:{ version:current.version, peer_turns:current.peer_turns }, peer_turns };
  };
  return { ...fixture, pair, read, policy, create, grant, limit };
}

function confirmation(expected: object) {
  return { valid:() => true, confirm:async (shown: unknown) => {
    assert.deepEqual(shown, expected);
    return true;
  } };
}

test("受管接力没有会话也能核对全局上限，不能混入页面提供的隔离声明", async t => {
  const { launcher, ready, call } = setup(t);
  const { version } = await ready();
  const { policy } = await call({action:"contacts"});
  const input = { version, expected:{ version:policy.version, peer_turns:0 }, peer_turns:1 };
  const injected = { ...input, acpIsolationVerified:true };
  assert.equal((await launcher.setPeerTurns(injected, confirmation({peer_turns:1}))).error, "invalid_request");
  assert.equal((await launcher.setPeerTurns(input, confirmation({peer_turns:1}))).peer_turns, 1);
  const current = await call({ action:"contacts" });
  assert.equal(current.policy.peer_turns, 1);
  assert.deepEqual(current.contacts, []);
});

test("受管方向执行许可、发送限制与每次请求的追加上限可分别设置和撤销", async t => {
  const { launcher, read, policy, pair, create, grant, limit } = await managedPair(t);
  const { session_id:a, target_session_id:b } = pair;
  const before = await read(), max = await limit(32);
  assert.equal(before.execution.allowed, false);
  assert.equal(before.relay.peer_turns, 0);
  assert.equal(before.relay.blocked, "peer_turn_limit");
  assert.equal(before.relay.version, max.expected.version);
  const allow = { ...pair, allowed:true };
  const granted = await launcher.setPeerExecution(grant, confirmation(allow));
  const current = await read();
  assert.deepEqual(granted, { ...allow, version:current.execution.version });
  assert.notEqual(granted.version, before.execution.version);
  assert.equal(current.execution.allowed, true);
  assert.equal(current.restricted, false);
  assert.equal(current.relay.peer_turns, 0);
  assert.equal(current.relay.blocked, "peer_turn_limit");
  assert.equal((await read(b,a)).execution.allowed, false);
  assert.equal((await read(a,await create("审阅"))).execution.allowed, false);
  const deny = { ...pair, restricted:true };
  const restricted = await launcher.setPeerRestriction({ ...deny, version:grant.version,
    expected:{version:before.version,restricted:false} }, confirmation(deny));
  assert.equal(restricted.restricted, true);
  assert.deepEqual((await read()).execution, current.execution);
  const changed = await launcher.setPeerTurns(max, confirmation({peer_turns:32}));
  assert.deepEqual(changed, { version:(await policy()).version, peer_turns:32 });
  assert.notEqual(changed.version, max.expected.version);
  assert.equal((await read(b,a)).relay.version, changed.version);
  assert.equal((await read(b,a)).relay.blocked, "peer_execution_denied");
  assert.equal((await read()).relay.peer_turns, 32);
  assert.equal((await read()).relay.blocked, "peer_offline");
  const revoked = await launcher.setPeerExecution({ ...grant, expected:current.execution, allowed:false },
    confirmation({ ...pair, allowed:false }));
  assert.equal(revoked.allowed, false);
  assert.equal((await read()).restricted, true);
  assert.equal((await read()).relay.blocked, "peer_execution_denied");
  assert.equal((await policy()).peer_turns, 32);
  assert.equal((await launcher.setPeerTurns(await limit(0), confirmation({peer_turns:0}))).peer_turns, 0);
  const stale = { valid:() => true, confirm:async () => assert.fail("过期编辑不能打开确认框") };
  assert.equal((await launcher.setPeerExecution(grant, stale)).error, "version_conflict");
  assert.equal((await launcher.setPeerTurns(max, stale)).error, "version_conflict");
  assert.equal((await read()).execution.allowed, false);
  assert.equal((await policy()).peer_turns, 0);
});

test("受管接力拒绝普通请求、伪造来源、越界、失权和取消，放弃确认不写策略", async t => {
  const { launcher, options, call, children, read, grant, limit } = await managedPair(t);
  const initial = await read(), increase = await limit(1);
  const foreign = createLocalLauncher(options);
  const noPrompt = { valid:() => true, confirm:async () => assert.fail("拒绝项不能打开确认框") };
  for (const command of [{action:"set_peer_execution", ...grant}, {action:"set_peer_turns", ...increase},
    {action:"manage_relay", version:grant.version, edit:grant}]) {
    await assert.rejects(call(command), /invalid_request/);
  }
  for (const extra of [{ action:"set_peer_turns" }, { allowed:1 }, { target_session_id:grant.session_id },
    { expected:{ ...grant.expected, restricted:false } }]) {
    const invalid = { ...grant, ...extra };
    assert.equal((await launcher.setPeerExecution(invalid as typeof grant, noPrompt)).error, "invalid_request");
  }
  for (const extra of [{peer_turns:0}, {peer_turns:-1}, {peer_turns:33}, {peer_turns:0.5}, {peer_turns:"1"},
    {acpIsolationVerified:true}, {expected:{...increase.expected,allowed:true}}]) {
    const invalid = { ...increase, ...extra };
    assert.equal((await launcher.setPeerTurns(invalid as typeof increase, noPrompt)).error, "invalid_request");
  }
  assert.equal((await launcher.setPeerExecution({ ...grant, target_session_id:"missing" }, noPrompt)).error, "not_found");
  assert.equal((await launcher.setPeerTurns({ ...increase, version:"stale" }, noPrompt)).error, "version_conflict");
  for (const edit of [
    (host: typeof launcher, native: ReturnType<typeof confirmation>) => host.setPeerExecution(grant,native),
    (host: typeof launcher, native: ReturnType<typeof confirmation>) => host.setPeerTurns(increase,native),
  ]) {
    assert.equal((await edit(foreign, noPrompt)).error, "missing_authority");
    assert.equal((await edit(launcher, { ...noPrompt, valid:() => false })).error, "restricted_launch");
    assert.equal((await edit(launcher, { ...noPrompt, confirm:async () => false })).error, "cancelled");
    let open = true;
    assert.equal((await edit(launcher, {
      valid:() => open, confirm:async () => { open = false; return true; },
    })).error, "restricted_launch");
  }
  const lost = await launcher.setPeerTurns(increase, { ...noPrompt, confirm:async () => {
    assert.equal((await launcher.setPeerExecution(grant, noPrompt)).error, "launch_busy");
    children[0].stdio[4]?.destroy();
    return true;
  } });
  assert.equal(lost.error, "missing_authority");
  assert.deepEqual(await read(), initial);
});

test("受管接力同绑定异常重开可回读，过期确认失效，更换启动程序需重新确认上限", async t => {
  const { launcher, options, root, stop, read, policy, grant, pair, limit } = await managedPair(t);
  assert.equal((await launcher.setPeerExecution(grant, confirmation({...pair,allowed:true}))).allowed, true);
  const increase = await limit(2);
  assert.equal((await launcher.setPeerTurns(increase, confirmation({peer_turns:2}))).peer_turns, 2);
  const pending = await limit(3), revoke = { ...grant, expected:(await read()).execution, allowed:false };
  const late = await launcher.setPeerTurns(pending, { valid:() => true, confirm:async () => {
    await stop("SIGKILL");
    assert.equal((await launcher.start()).can_manage, true);
    return true;
  } });
  assert.equal(late.error, "version_conflict");
  assert.equal((await policy()).peer_turns, 2);
  assert.equal((await read()).execution.allowed, true);
  const version = (await launcher.inspect()).version;
  const stale = { valid:() => true, confirm:async () => assert.fail("旧服务版本不能触发确认") };
  assert.equal((await launcher.setPeerTurns({ ...pending, version }, stale)).error, "version_conflict");
  assert.equal((await launcher.setPeerExecution({ ...revoke, version }, stale)).error, "version_conflict");
  await stop();
  const nodePath = join(root, "other-node");
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' \"$@\"\n", { mode:0o700 });
  const changed = createLocalLauncher({ ...options, nodePath });
  assert.equal((await changed.start()).can_manage, true);
  assert.equal((await policy()).peer_turns, 0);
  const reset = await read();
  assert.equal(reset.execution.allowed, true);
  assert.equal(reset.relay.blocked, "peer_turn_limit");
  const withdraw = { ...revoke, version:(await changed.inspect()).version, expected:reset.execution };
  assert.equal((await changed.setPeerExecution(withdraw, confirmation({...pair,allowed:false}))).allowed, false);
  await stop();
  assert.equal((await launcher.start()).can_manage, true);
  assert.equal((await policy()).peer_turns, 0);
  assert.equal((await read()).execution.allowed, false);
});

test("受管接力损坏的绑定在自动启动 ACP 前拒绝，外部配置不能借用桌面确认", async t => {
  const { root, options, launcher, directory, call, ready, stop } = setup(t);
  const marker = join(root, "unexpected-acp");
  writeFileSync(options.codexAcpPath, "#!/bin/sh\ntouch " + marker + "\nexit 1\n");
  const { version } = await ready();
  const { session_id } = await call({action:"create", instance_id:"codex", title:"自动", request_id:"auto"});
  const { settings } = await call({ action:"session_settings", session_id });
  await call({action:"update_session", session_id, expected:settings, changes:{auto_start:true}});
  const { policy } = await call({action:"contacts"});
  assert.equal((await launcher.setPeerTurns({ version, expected:{version:policy.version,peer_turns:0}, peer_turns:1 },
    confirmation({peer_turns:1}))).peer_turns, 1);
  await stop();
  // Positive control: the inert executable records an actual auto-start attempt.
  assert.equal(existsSync(marker), false);
  assert.equal((await launcher.start()).can_manage, true);
  await stop();
  assert.equal(existsSync(marker), true);
  renameSync(marker, marker + ".control");
  const instances = { codex:{adapter:"acp" as const, agent:"codex", command:options.codexAcpPath, args:[]} };
  await assert.rejects(serveProduct({directory, instances, peerTurns:1, peerExecution:"all"}), /acp_isolation_required/);
  await assert.rejects(serveProduct({directory, instances,
    relayManagement:{binding:"A".repeat(64),manage:() => assert.fail("绑定无效不能授权")} }), /invalid_configuration/);
  const db = new DatabaseSync(join(directory, "product.sqlite3"));
  try {
    const row = db.prepare("SELECT binding FROM relay_policy WHERE id='peer_turns'").get()!;
    const binding = String(row.binding);
    assert.match(binding, /^[a-f0-9]{64}$/);
    const corrupt = (binding[0] === "0" ? "1" : "0") + binding.slice(1);
    db.prepare("UPDATE relay_policy SET binding=? WHERE id='peer_turns'").run(corrupt);
  } finally { db.close(); }
  assert.equal((await launcher.start()).error, "launch_failed");
  assert.equal(existsSync(join(directory, "product.sock")), false);
  assert.equal(existsSync(marker), false);
});

for (const replaced of ["ACP", "CLI", "Node", "目录权限", "Node 后重新提交"] as const)
test("受管接力运行中变更" + replaced + "，公开查询不写入，显式提交撤销失效额度", async t => {
  const { root, options, directory, call, stop } = setup(t);
  const nodePath = join(root, "node");
  writeFileSync(nodePath, "#!/bin/sh\nexec '" + process.execPath + "' \"$@\"\n", { mode:0o700 });
  const launcher = createLocalLauncher({ ...options, nodePath });
  const launch = await launcher.apply({ version:(await launcher.inspect()).version, enabled:["codex"] });
  assert.equal(launch.can_manage, true, launch.error);
  const create = async (title:string) => (await call({ action:"create", instance_id:"codex", title, request_id:title })).session_id;
  const pair = { session_id:await create("布景"), target_session_id:await create("灯光") };
  const read = () => call({ action:"permissions", ...pair });
  const grant = { ...pair, allowed:true };
  const edit = { ...grant, version:launch.version, expected:(await read()).execution };
  assert.equal((await launcher.setPeerExecution(edit, confirmation(grant))).allowed, true);
  const { version, peer_turns } = (await read()).relay;
  const increase = { version:launch.version, expected:{ version, peer_turns }, peer_turns:2 };
  assert.equal((await launcher.setPeerTurns(increase, confirmation({ peer_turns:2 }))).peer_turns, 2);
  const before = await read();
  assert.equal(before.relay.peer_turns, 2);
  if (replaced === "目录权限") chmodSync(directory, 0o750);
  else {
    const path = replaced === "ACP" ? options.codexAcpPath : replaced === "CLI" ? options.codexPath : nodePath;
    renameSync(path, path + ".original");
    copyFileSync(path + ".original", path);
  }
  const after = await read();
  assert.equal(after.relay.peer_turns, 0);
  assert.deepEqual(after.execution, before.execution);
  assert.equal(after.restricted, before.restricted);
  const { policy } = await call({ action:"contacts" });
  assert.equal(policy.mode, "direct");
  assert.equal(policy.peer_turns, 0);
  const submit = replaced === "Node 后重新提交";
  if (submit) {
    const retry = { ...increase, version:(await launcher.inspect()).version,
      expected:{version:policy.version,peer_turns:0} };
    assert.equal((await launcher.setPeerTurns(retry, confirmation({ peer_turns:2 }))).error, "installation_changed");
    renameSync(nodePath + ".original", nodePath);
    assert.equal((await read()).relay.peer_turns, 0);
  }
  await stop();
  const db = new DatabaseSync(join(directory, "product.sqlite3"), { readOnly:true });
  try { assert.equal(db.prepare("SELECT value FROM relay_policy WHERE id='peer_turns'").get()?.value, submit ? 0 : 2); }
  finally { db.close(); }
});

test("受管接力拒绝私自改变受信 PATH 的启动程序", async t => {
  const { root, options, directory } = setup(t);
  const nodePath = join(root, "other-node");
  writeFileSync(nodePath, "#!/bin/sh\nexport PATH='" + root + "/extra':\"$PATH\"\nexec '" + process.execPath + "' \"$@\"\n",
    { mode:0o700 });
  const launcher = createLocalLauncher({ ...options, nodePath });
  const result = await launcher.apply({ version:(await launcher.inspect()).version, enabled:["codex"] });
  assert.equal(result.error, "restricted_launch");
  assert.equal(existsSync(join(directory, "product.sock")), false);
});
