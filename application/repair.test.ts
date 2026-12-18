import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { connectTools } from "../agent/contact.ts";
import { SessionStore } from "../agent/session-store.ts";
import { startApplication } from "./host.ts";
import { serve } from "./api.ts";

const peer = join(import.meta.dirname, "../agent/fixtures/acp-peer.ts");
const local = { adapter: "acp" as const, agent: "test", command: process.execPath, args: [peer, "application"] };
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function cli(directory: string, action: string, params: object) {
  const { code, stdout } = await promisify(execFile)(process.execPath,
    [join(import.meta.dirname, "api.ts"), action, JSON.stringify(params)], { env: { HUBDEK_HOME: directory } })
    .then(r => ({ code: 0, stdout: r.stdout }), (e: { code: number; stdout: string }) => e);
  return { code, result: JSON.parse(stdout.trim().split("\n").at(-1)!) };
}

test("连接失败的原因进入观察日志，不泄漏命令及参数", async t => {
  const directory = temp(t), logs = join(directory, "logs");
  const path = join(directory, "private-command");
  writeFileSync(path, "not executable", { mode: 0o600 });
  const app = await startApplication({ directory, logDirectory: logs, instances: {
    missing: { ...local, command: path + "-absent" }, denied: { ...local, command: path },
    exit: { ...local, args: ["-e", "process.exit(23)"] },
  } });
  const expected = { missing: "command_not_found", denied: "permission_denied", exit: "process_exited" };
  try {
    for (const [id, error] of Object.entries(expected)) {
      app.open(id, id, directory);
      await assert.rejects(app.start(id), { message: error });
      assert.equal(app.status(id).error, error);
    }
  } finally { await app.close(); }
  assert.ok(existsSync(logs));
  const raw = readdirSync(logs).map(file => readFileSync(join(logs, file), "utf8")).join("");
  assert.ok(!raw.includes(path) && !raw.includes("process.exit"));
  const events = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => [e.operation, e.sessionId, e.error]),
    Object.entries(expected).map(([id, error]) => ["agent.connect_failed", id, error]));
});

test("发现不透露运行状态，原凭证按最新授权读取状态", async t => {
  const directory = temp(t);
  const app = await startApplication({ directory, instances: { local } });
  t.after(() => app.close());
  for (const id of ["A", "B"]) {
    app.open(id, "local", directory);
    await app.configure(id, { join_communication: true });
  }
  const client = await connectTools(app.contact("A"));
  t.after(() => client.close());
  const discover = () => client.callTool({ name: "discover", arguments: {} });
  const presence = () => client.callTool({ name: "call_tool", arguments: { name: "presence" } });
  const grant = (enabled: string[]) => app.configureActions({ sessions: [{ session_id: "A", enabled }] });
  assert.equal((await presence()).isError, true);
  grant(["discover", "presence"]);
  await app.start("B");
  const b = await presence();
  assert.equal(b.isError, undefined);
  assert.match(JSON.stringify(b.structuredContent), /"state":"idle"/);
  assert.doesNotMatch(JSON.stringify((await discover()).structuredContent), /"state"|"connected"|"receiving"/);
  grant(["discover"]);
  assert.equal((await presence()).isError, true);
  assert.equal((await discover()).isError, undefined);
});

test("流式与普通 CLI 对失败及其重复请求均返回非零，连接空闲与失败分别呈现", async t => {
  const directory = temp(t);
  const close = await serve({ directory, instances: { local } });
  t.after(close);
  const s = { session_id: "A" };
  await cli(directory, "open", { ...s, instance_id: "local", cwd: directory });
  await cli(directory, "start", s);
  for (const stream of [true, false]) {
    const request = { ...s, run_id: String(stream), input: "auth", stream };
    for (const type of ["finished", "duplicate"]) {
      const { code, result } = await cli(directory, "run", request);
      assert.deepEqual([code, result.type, result.status], [1, type, "failed"]);
    }
  }
  const { result } = await cli(directory, "status", s);
  assert.deepEqual([result.state, result.connected, result.last_run.error_code], ["idle", true, "authentication_required"]);
  assert.equal((await cli(directory, "run", { ...s, run_id: "ok", input: "ok" })).code, 0);
  assert.equal((await cli(directory, "status", s)).result.last_run.error_code, null);
});

test("人工解除占用仅在核实成功后记录一次，不改变执行结果或泄漏核实依据", async t => {
  const directory = temp(t), logDirectory = join(directory, "logs");
  const db = new SessionStore(join(directory, "runtime.sqlite3"));
  db.open({ session_id: "A", agent: "test", adapter: "acp", instance_id: "local", cwd: directory });
  db.start({ session_id: "A", run_id: "old", input: "private-input" });
  db.close();
  const app = await startApplication({ directory, logDirectory, instances: { local },
    verifyStop: (_id, _run, evidence) => evidence === "private-evidence" });
  try {
    const confirm = (proof: string) => app.confirmStopped("A", "old", proof);
    await assert.rejects(confirm("wrong"), /forbidden/);
    const receipt = await confirm("private-evidence");
    assert.equal(receipt.status, "unknown");
    assert.ok(receipt.released_at);
    assert.equal(receipt.release_ref, "private-evidence");
    await assert.rejects(confirm("private-evidence"), /recovery_conflict/);
  } finally { await app.close(); }
  const raw = readdirSync(logDirectory).map(name => readFileSync(join(logDirectory, name), "utf8")).join("");
  assert.doesNotMatch(raw, /private-input|private-evidence|wrong/);
  const events = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.length, 1);
  assert.ok(Number.isFinite(Date.parse(events[0].at)));
  assert.deepEqual(events[0], { at: events[0].at, operation: "agent.recovery_confirmed",
    sessionId: "A", runId: "old", status: "unknown" });
});

test("恢复仅接受受信宿主核实的原会话、原执行和依据，重复确认无效", async t => {
  const directory = temp(t);
  const db = new SessionStore(join(directory, "runtime.sqlite3"));
  const s = { session_id: "A", run_id: "old" };
  db.open({ session_id: "A", agent: "test", adapter: "acp", instance_id: "local", cwd: directory });
  db.start({ ...s, input: "test" });
  db.close();
  const close = await serve({ directory, instances: { local }, verifyStop: (id, run, ref) =>
    id === "A" && run === "old" && ref === "checked" });
  t.after(close);
  const confirm = (p: object) => cli(directory, "confirm_stopped", { ...s, ...p });
  assert.equal((await confirm({ evidence: "checked" })).result.error, "invalid_request");
  assert.equal((await confirm({ verified_stopped: true, evidence: "other" })).result.error, "forbidden");
  assert.equal((await confirm({ verified_stopped: true, evidence: "checked" })).result.status, "unknown");
  assert.equal((await confirm({ verified_stopped: true, evidence: "checked" })).result.error, "recovery_conflict");
  assert.equal((await cli(directory, "start", { session_id: "A" })).result.state, "idle");
});
