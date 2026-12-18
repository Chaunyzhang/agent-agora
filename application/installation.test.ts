import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { serve } from "./api.ts";
import { startApplication } from "./host.ts";

const command = join(import.meta.dirname, "api.ts");
const instances = {
  peer: { adapter: "acp" as const, agent: "test", command: process.execPath,
    args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] },
  optional: { adapter: "claude-sdk" as const },
};
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-dx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("未安装 Claude SDK 时照常运行 ACP 与网关，只有显式启动 Claude 才尝试加载", async t => {
  const directory = temp(t);
  let attempts = 0;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier !== "@anthropic-ai/claude-agent-sdk") return next(specifier, context);
    attempts++;
    throw Object.assign(new Error("optional"), { code: "ERR_MODULE_NOT_FOUND" });
  } });
  t.after(() => hook.deregister());
  const app = await startApplication({ directory, instances });
  t.after(() => app.close());
  app.open("C", "optional", directory);
  app.open("A", "peer", directory);
  await app.configure("A", { join_communication: true });
  await app.start("A");
  assert.equal(attempts, 0);
  assert.equal(app.status("A").receiving, true);
  await assert.rejects(app.start("C"), /sdk_missing/);
  assert.equal(attempts, 1);
  assert.equal((await app.run("A", "ok", "ok")).status, "completed");
  assert.equal(app.status("C").error, "sdk_missing");
});

test("CLI 离线帮助与私有短套接字，长中文数据目录、占用冲突和权限检查", async t => {
  const root = temp(t);
  const directory = join(root, "很长的目录".repeat(10));
  const socketPath = join(root, "s");
  const env = { HUBDEK_HOME: directory, HUBDEK_SOCKET: socketPath };
  const cli = (action: string) => promisify(execFile)(process.execPath, [command, action], { env });
  assert.match((await cli("--help")).stdout, /confirm_stopped/);
  assert.ok(!existsSync(directory));
  await assert.rejects(serve({ directory, instances }), /socket_path_too_long/);
  await assert.rejects(serve({ directory, instances, socketPath: "relative" }), /invalid_socket_path/);
  const unsafe = join(root, "unsafe");
  mkdirSync(unsafe);
  chmodSync(unsafe, 0o755);
  await assert.rejects(serve({ directory, instances, socketPath: join(unsafe, "s") }), /private_directory_required/);
  const close = await serve({ directory, instances, socketPath });
  try {
    await assert.rejects(serve({ directory: join(root, "other"), instances, socketPath }), /socket_path_in_use/);
    assert.deepEqual(JSON.parse((await cli("list")).stdout), []);
    assert.ok(existsSync(join(directory, "application.sqlite3")));
  } finally { await close(); }
  writeFileSync(socketPath, "preserve");
  await assert.rejects(serve({ directory, instances, socketPath }), /socket_path_in_use/);
  assert.equal(readFileSync(socketPath, "utf8"), "preserve");
});

test("自定义管理套接字在后台强杀后可恢复，拒绝接管活跃服务和符号链接", { timeout: 15_000 }, async t => {
  const root = temp(t), directory = join(root, "长数据路径".repeat(10)), socketPath = join(root, "s");
  const env = { HUBDEK_HOME: directory, HUBDEK_SOCKET: socketPath, HUBDEK_INSTANCES: JSON.stringify(instances) };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [command, ...args], { env });
  const child = spawn(process.execPath, [command, "serve"], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  try {
    const [line] = await Promise.race([once(child.stdout, "data"), exit]);
    assert.equal(String(line).trim(), '{"status":"ready"}');
    await cli("open", JSON.stringify({ session_id: "original", instance_id: "peer", cwd: root }));
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
  assert.ok(lstatSync(socketPath).isSocket());
  const owner = await startApplication({ directory, instances });
  try {
    await assert.rejects(serve({ directory, instances, socketPath }), /locked/);
    assert.ok(lstatSync(socketPath).isSocket());
  } finally { await owner.close(); }
  const alias = join(root, "alias");
  symlinkSync(socketPath, alias);
  await assert.rejects(serve({ directory, instances, socketPath: alias }), /socket_path_in_use/);
  assert.ok(lstatSync(alias).isSymbolicLink());
  const close = await serve({ directory, instances, socketPath });
  try {
    await assert.rejects(serve({ directory: join(root, "other"), instances, socketPath }), /socket_path_in_use/);
    assert.equal(JSON.parse((await cli("list")).stdout)[0].session_id, "original");
  } finally { await close(); }
});

test("watch 区分开始与结束，无变更、重复请求和错误编号不伪造执行事件", async t => {
  const directory = temp(t);
  const app = await startApplication({ directory, instances });
  t.after(() => app.close());
  const reasons: string[] = [];
  app.watch(e => { if (e.type === "changed") reasons.push(e.reason); });
  app.open("A", "peer", directory);
  await app.configure("A", { title: "sample" });
  await app.configure("A", { title: "sample" });
  await app.start("A");
  await app.start("A");
  await app.run("A", "r", "hello");
  await app.run("A", "r", "hello");
  await assert.rejects(app.run("A", "r", "different"), /run_conflict/);
  await app.stop("A");
  await app.stop("A");
  assert.deepEqual(reasons, ["opened", "settings", "connection", "execution_started", "execution_finished", "connection"]);
});

test("原生工具仅接受明确的名字，默认不启用", async t => {
  const directory = temp(t);
  const native = { ...instances.optional, native_tools: ["Read" as const] };
  await assert.rejects(startApplication({ directory, instances: {
    unsafe: { ...native, native_tools: ["*" as "Read"] },
  } }), /invalid_instances/);
  const app = await startApplication({ directory, instances: { ...instances, native } });
  t.after(() => app.close());
  assert.ok(!app.describe("optional").capabilities.permission);
  assert.equal(app.describe("native").capabilities.permission, true);
});
