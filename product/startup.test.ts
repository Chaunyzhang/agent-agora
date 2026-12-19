import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createConnection, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { serveProduct } from "./server.ts";

function home(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "hdk-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function launch(t: TestContext, entry: string, config: NodeJS.ProcessEnv = {}, directory = home(t)) {
  const env = { HUBDEK_HOME: directory, ...config };
  const child = spawn(process.execPath, [join(import.meta.dirname, entry)], {
    cwd: directory, env, timeout: 10_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (stdout.includes("\n")) child.kill("SIGTERM");
  });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, entry + " failed to exit normally");
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

for (const entry of ["../application/api.ts", "server.ts"]) {
  test(entry + " 未设置执行时限或使用合法边界值时可启动", async t => {
    for (const budget of [undefined, "1", "2147483647"]) {
      const result = await launch(t, entry, { HUBDEK_RUN_TIMEOUT_MS: budget });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, '{"status":"ready"}');
    }
  });

  test(entry + " 显式空值与非法执行时限必须拒绝启动", async t => {
    for (const budget of ["", "0", "-1", "1.5", "2147483648", "invalid"]) {
      const result = await launch(t, entry, { HUBDEK_RUN_TIMEOUT_MS: budget });
      assert.deepEqual(result, { code: 1, stdout: "", stderr: '{"error":"invalid_timeout"}' },
        "HUBDEK_RUN_TIMEOUT_MS=" + JSON.stringify(budget));
    }
  });
}

for (const name of ["HUBDEK_PRODUCT_SESSIONS", "HUBDEK_ACTION", "HUBDEK_COMMUNICATON", "product_sessions",
  "HUBDEK_TEST_AGENT", "HUBDEK_RECOVERY_AGENT"]) {
  test("产品入口在写入前拒绝未声明的配置名 " + name, async t => {
    const directory = home(t);
    const result = await launch(t, "server.ts", { [name]: name === "HUBDEK_ACTION" ? '{"sessions":[]}' : "[]" }, directory);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), { error: "invalid_configuration", key: name });
    assert.deepEqual(readdirSync(directory), []);
  });
}

test("产品入口不泄露异常键名中的控制字符或配置内容", async t => {
  const result = await launch(t, "server.ts", { ["PRODUCT_BAD\nKEY"]: "private-value" });
  assert.deepEqual(result, { code: 1, stdout: "", stderr: '{"error":"invalid_configuration"}' });
});

test("产品装配用户地址前拒绝无效通信配置，不能把错误值变成默认权限", async t => {
  for (const value of [null, false, 0, "", [], { clients: null }, { clients: "" }]) {
    const directory = home(t);
    const env = { HUBDEK_COMMUNICATION: JSON.stringify(value) };
    const result = await launch(t, "server.ts", env, directory);
    assert.deepEqual(result, { code: 1, stdout: "", stderr: '{"error":"invalid_communication"}' }, env.HUBDEK_COMMUNICATION);
    await assert.rejects(async () => {
      const close = await serveProduct({ directory, instances: {}, communication: JSON.parse(env.HUBDEK_COMMUNICATION) });
      await close();
    }, /invalid_communication/);
    assert.deepEqual(readdirSync(directory), []);
  }
});

test("产品接受正式限制项，并兼容其他入口共用的环境", async t => {
  const result = await launch(t, "server.ts", {
    PRODUCT_SESSIONS: "[]", PRODUCT_REPLY_SESSIONS: "[]", HUBDEK_ACTIONS: '{"sessions":[]}',
    HUBDEK_COMMUNICATION: "{}", HUBDEK_INSTANCES: "{}", HUBDEK_ALLOW_CONTROL: "0", HUBDEK_ALLOW_RECOVERY: "0",
    HUBDEK_SOCKET: "unused", HUBDEK_DB: "unused", HUBDEK_ACCESS: "unused", HUBDEK_PORT: "unused",
    HUBDEK_MCP_URL: "unused", HUBDEK_MCP_TOKEN: "unused", HUBDEK_URL: "unused", HUBDEK_TOKEN: "unused",
    HUBDEK_LOG_DIR: home(t), HUBDEK_RUN_TIMEOUT_MS: "1500", OTHER_ACTIONS: "unused",
  });
  assert.deepEqual(result, { code: 0, stdout: '{"status":"ready"}', stderr: "" });
});

test("产品交互规则独立配置，通知清单与发布选择拒绝非法值", async t=>{
  for(const value of [null, {notify_sessions:true}, {notify_sessions:[""]}, {notify_session:[]}, {host_output:"all"},
    {relay_on:["other"]}, {relay_on:["reply","reply"]}, {append_replies:"true"}, {queue_by_default:"false"}, {busy_peer_wait_ms:-1},
    {busy_peer_wait_ms:30001}, {cancel_scope:"all"}]){
    const bad=await launch(t,"server.ts",{PRODUCT_INTERACTION_RULES:JSON.stringify(value)});
    assert.equal(bad.code,1);
    assert.match(bad.stderr,/invalid_interaction_rules/);
  }
  const ok=await launch(t,"server.ts",{PRODUCT_INTERACTION_RULES:'{"notify_sessions":[],"host_output":"initial"}'});
  assert.equal(ok.code,0);
});

// Control only the outcome of a connection to this test's product socket.
function intercept(t: TestContext, path: string, onProbe: (socket: Socket) => void) {
  const connect = Socket.prototype.connect;
  return t.mock.method(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (target?.path !== path) return Reflect.apply(connect, this, args);
    onProbe(this);
    return this;
  }).mock;
}

test("拒绝连接后路径已换成另一个套接字，不能清除接替者", async t => {
  const directory = home(t);
  const path = join(directory, "product.sock"), next = join(directory, "other.sock");
  const original = createServer(), replacement = createServer();
  try {
    await Promise.all([once(original.listen(path), "listening"), once(replacement.listen(next), "listening")]);
    const inode = lstatSync(next).ino;
    assert.notEqual(lstatSync(path).ino, inode);
    const hook = intercept(t, path, socket => {
      renameSync(next, path);
      socket.destroy(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    });
    try { await assert.rejects(serveProduct({ directory, instances: {} }), /socket_path_in_use/); }
    finally { hook.restore(); }
    assert.equal(lstatSync(path).ino, inode);
    const client = createConnection(path);
    try { await once(client, "connect"); } finally { client.destroy(); }
  } finally {
    original.close();
    replacement.close();
  }
});

test("探测已有套接字超时须关闭探测连接，保留原路径并释放后台资源", async t => {
  const directory = home(t);
  const path = join(directory, "product.sock");
  const listener = createServer();
  listener.listen(path);
  await once(listener, "listening");
  const before = lstatSync(path);
  const options = { directory, instances: {} };
  try {
    await assert.rejects(serveProduct(options), /socket_path_in_use/);
    let probe: Socket | undefined, guard: NodeJS.Timeout | undefined;
    let started = 0;
    const hook = intercept(t, path, socket => {
      probe = socket;
      started = performance.now();
      guard = setTimeout(() => socket.destroy(new Error("probe_stalled")), 3000);
    });
    try {
      await assert.rejects(serveProduct(options), /socket_path_in_use/);
      assert.ok(probe?.destroyed);
      assert.ok(performance.now() - started >= 950, "probe stopped before the one-second deadline");
      assert.equal(lstatSync(path).ino, before.ino);
    } finally {
      clearTimeout(guard);
      hook.restore();
    }
    const client = createConnection(path);
    try { await once(client, "connect"); } finally { client.destroy(); }
  } finally {
    listener.close();
    await once(listener, "close");
  }
  const close = await serveProduct(options);
  await close();
});
