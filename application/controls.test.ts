import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { connectTools } from "../agent/contact.ts";
import { serve } from "./api.ts";
import { startApplication } from "./host.ts";

const peer = join(import.meta.dirname, "../agent/fixtures/acp-peer.ts");
const driver = { adapter: "acp" as const, agent: "test", command: process.execPath, args: [peer, "compact"] };
const instances = { test: driver };

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-ctl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t: TestContext, enabled = false) {
  const directory = temp(t);
  const close = await serve({ directory, instances, allowControl: enabled ? s => s.session_id === "A" : undefined });
  t.after(close);
  async function cli(action: string, params: object, exit = 0) {
    const { stdout, code } = await promisify(execFile)(process.execPath,
      [join(import.meta.dirname, "api.ts"), action, JSON.stringify(params)], { env: { HUBDEK_HOME: directory } })
      .then(r => ({ code: 0, stdout: r.stdout }), (e: { code: number; stdout: string }) => e);
    assert.equal(code, exit, stdout);
    return stdout.trim().split("\n").map(line => JSON.parse(line));
  }
  await cli("open", { session_id: "A", instance_id: "test", cwd: directory });
  await cli("start", { session_id: "A" });
  return cli;
}

const session = { session_id: "A" };
const model = { ...session, run_id: "switch", control: "model", value: "two" };

test("只读查询保留能力，控制默认拒绝且不占用执行编号", async t => {
  const cli = await setup(t);
  const [info] = await cli("describe", { instance_id: "test" });
  assert.equal(info.capabilities.attachments, true);
  assert.deepEqual(Object.keys(info).sort(), ["adapter", "agent", "capabilities"]);
  assert.deepEqual(await cli("control", model, 1), [{ error: "forbidden" }]);
  assert.deepEqual(await cli("inspect", { ...session, run_id: "switch" }, 1), [{ error: "run_missing" }]);
  const [[detail]] = await cli("list", {});
  assert.ok(!("actions" in detail) && !("last_run" in detail));
});

test("管理端透传模型与压缩，重复提交不重做，不允许不支持的控制", async t => {
  const cli = await setup(t, true);
  const [before] = await cli("status", session);
  assert.equal(before.resume, true);
  assert.deepEqual(before.actions.map((a: { name: string }) => a.name), ["model", "compact"]);
  assert.equal((await cli("control", model))[0].status, "completed");
  assert.equal((await cli("control", model))[0].type, "duplicate");
  assert.equal((await cli("status", session))[0].actions[0].current, "two");
  assert.equal((await cli("control", { ...session, control: "compact", run_id: "shrink" }))[0].status, "completed");
  assert.equal((await cli("control", { ...model, value: "bad", run_id: "bad" }, 1))[0].code, "unsupported");
  const [seen] = await cli("run", { ...session, run_id: "count", input: "changes" });
  assert.deepEqual(JSON.parse(seen.text), { models: 1, compactions: 1 });
});

test("工具活动切开预览缓冲，不改变原文、旧流格式或泄漏参数", async t => {
  const cli = await setup(t);
  for (const include of [true, false]) {
    const events = await cli("run", { ...session, run_id: String(include), input: "segments", stream: true,
      preview_interval_ms: 1000, ...(include ? { include_activity: true } : {}) });
    const final = events.pop();
    assert.deepEqual([final.type, final.text], ["finished", "abcd"]);
    assert.deepEqual(events.map(e => e.text ?? e.activity), include ? ["a", "b", "tool", "cd"] : ["a", "bcd"]);
    if (include) assert.deepEqual(events[2], { type: "activity", activity: "tool", ...session, run_id: "true" });
  }
});

test("执行预算不缩短启动握手。单次覆盖不改变幂等键，附件仅供当前调用使用", async t => {
  const directory = temp(t);
  await assert.rejects(startApplication({ directory, instances, runTimeoutMs: 0 }), /invalid_timeout/);
  const app = await startApplication({ directory, instances, runTimeoutMs: 10 });
  t.after(() => app.close());
  app.open("A", "test", directory);
  await app.start("A");
  const stopped = await app.run("A", "timeout", "stop");
  assert.equal(stopped.status, "unknown");
  assert.equal(app.inspect("A", "timeout").error_code, "timeout");
  assert.ok(app.inspect("A", "timeout").released_at);
  const opts = { timeoutMs: 5000, attachments: [{ name: "a", uri: "file:///example" }] };
  const ok = await app.run("A", "new", "attachment", opts);
  assert.equal(ok.type === "finished" && ok.text, "file:///example");
  assert.equal((await app.run("A", "new", "attachment", { ...opts, timeoutMs: 4000 })).type, "duplicate");
  await assert.rejects(app.run("A", "new", "attachment"), /run_conflict/);
  await assert.rejects(app.run("A", "invalid", "text", { timeoutMs: -1 }), /invalid_timeout/);
  assert.throws(() => app.inspect("A", "invalid"), /run_missing/);
});

test("在线查询可单独开关，沿用成员可见范围，不额外公开运行细节", async t => {
  const directory = temp(t);
  const app = await startApplication({ directory, instances, communication: {
    rules: [{ from: "A", discover: ["B"], send: [] }],
  } });
  t.after(() => app.close());
  for (const id of ["A", "B", "C"]) {
    app.open(id, "test", directory);
    await app.configure(id, { join_communication: true });
  }
  assert.deepEqual(app.toolNames("A"), ["discover", "send", "reply"]);
  const client = await connectTools(app.contact("A"));
  t.after(() => client.close());
  const query = () => client.callTool({ name: "call_tool", arguments: { name: "presence" } });
  assert.equal((await query()).isError, true);
  app.configureActions({ sessions: [{ session_id: "A", enabled: ["presence"] }] });
  const result = (await query()).structuredContent as { result: { sessions: unknown[] } };
  assert.deepEqual(result.result.sessions, [{ address: "B", agent: "test", connected: false, state: "offline", receiving: false }]);
  app.configureActions({ sessions: [] });
  assert.equal((await query()).isError, true);
});
