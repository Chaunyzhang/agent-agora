import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runtimeLog } from "../runtime-log.ts";
import { acp } from "./adapters/acp.ts";
import { claudeSdk } from "./adapters/claude-sdk.ts";
import type { Adapter, RunEvent } from "./contract.ts";
import { AgentRuntime } from "./runtime.ts";

function peer(mode = "normal") {
  return acp({ agent: "peer", command: process.execPath, args: [join(import.meta.dirname, "fixtures", "acp-peer.ts"), mode] });
}

function setup(t: TestContext, adapter: Adapter = peer(), controls = false) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-acp-"));
  const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["instance", adapter]]), {
    timeoutMs: 4000, allowControl: controls ? () => true : undefined,
  });
  rt.open("s", "instance", dir);
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true }); });
  return rt;
}

const run = { session_id: "s", run_id: "first", input: "hello" };

test("ACP 忽略历史回放、其他会话与思考片段，传递材料引用", async t => {
  const rt = setup(t);
  const events: RunEvent[] = [];
  const hooks = { onEvent(e: RunEvent) { events.push(e); } };
  await rt.run(run, hooks);
  await rt.release("s"); // Force load to replay historical messages.
  await rt.run({ ...run, run_id: "second", attachments: [{ name: "link", uri: "urn:abc" }] }, hooks);
  assert.deepEqual(events.filter(e => e.type === "finished").map(e => e.text), ["hello", "urn:abc"]);
  assert.equal(events.length, 4);
  assert.equal(rt.session("s").external_ref, "test-session");
});

test("ACP 不支持恢复时明确拒绝，不会静默新开会话", async t => {
  const rt = setup(t, peer("no-load"));
  assert.equal((await rt.run(run)).status, "completed");
  assert.equal(rt.status("s").resume, false);
  assert.equal((await rt.run({ ...run, run_id: "warm" })).status, "completed");
  await rt.release("s");
  assert.equal((await rt.run({ ...run, run_id: "second" })).status, "failed");
  assert.equal(rt.inspect("second")?.error_code, "resume_unavailable");
});

test("ACP 只允许单次批准，无审批回调时拒绝", async t => {
  const rt = setup(t);
  const first = await rt.run({ ...run, input: "permission" });
  assert.equal(first.type, "finished");
  assert.equal(first.text, "deny");
  const accepted = await rt.run({ ...run, run_id: "other", input: "permission" }, {
    approve: async request => request.tool === "test" && request.run_id === "other",
  });
  assert.equal(accepted.type, "finished");
  assert.equal(accepted.text, "once");
});

test("ACP 发出取消，收到停止回执才保留截断正文", async t => {
  const rt = setup(t);
  const result = await rt.run({ ...run, input: "stop" }, {
    onEvent(e) { if (e.type === "output") rt.cancel(e.run_id); },
  });
  assert.equal(result.type, "finished");
  assert.equal(result.status, "cancelled");
  assert.equal(result.text, "partial");
});

test("ACP 区分缺授权、中途失联与程序缺失，不回显提供方错误正文", async t => {
  const rt = setup(t);
  const result = await rt.run({ ...run, input: "auth" });
  assert.equal(rt.inspect("first")?.error_code, "authentication_required");
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  assert.equal((await rt.run({ ...run, run_id: "other", input: "disconnect" })).status, "unknown");
  assert.equal(rt.inspect("other")?.error_code, "disconnected");
  const missing = setup(t, acp({ agent: "example", command: join(tmpdir(), "no-hubdek-executable"), args: [] }));
  assert.equal((await missing.run(run)).status, "failed");
  assert.equal(missing.inspect("first")?.error_code, "command_not_found");
});

test("SDK 找不到指定的外部程序时明确失败", async t => {
  const rt = setup(t, claudeSdk({ executable: join(tmpdir(), "no-hubdek-executable") }));
  const result = await rt.run(run);
  assert.equal(result.status, "failed");
  assert.equal(rt.inspect("first")?.error_code, "command_not_found");
});

test("ACP 确认取消后继续使用原进程，显式释放后本次启动的直接子进程已经退出", async t => {
  const rt = setup(t);
  const result = await rt.run({ ...run, input: "report-pid" }, {
    onEvent(e) { if (e.type === "output") rt.cancel(e.run_id); },
  });
  assert.equal(result.type, "finished");
  assert.equal(result.status, "cancelled");
  const pid = Number(result.text);
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  process.kill(pid, 0);
  const next = await rt.run({ ...run, input: "pid", run_id: "more" });
  assert.equal(next.type, "finished");
  assert.equal(next.status, "completed");
  assert.equal(next.text, String(pid));
  await rt.release("s");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("ACP 只读状态不会启动进程，切换和压缩需要显式授权，聊天不会触发命令", async t => {
  const rt = setup(t, peer("compact"));
  assert.deepEqual(rt.status("s").actions, []);
  assert.equal(rt.session("s").external_ref, null);
  await rt.start("s");
  const change = { run_id: "m", session_id: "s", action: "model", value: "two" };
  await assert.rejects(rt.control(change), /forbidden/);
  assert.equal(rt.inspect("m"), undefined);
  await assert.rejects(rt.run({ ...run, ...change }), /invalid_run/);
  const result = await rt.run({ ...run, input: "/compact" });
  assert.equal(result.type, "finished");
  assert.equal(result.status, "failed");
  assert.equal(result.code, "command_as_text");
  const ordinary = await rt.run({ ...run, run_id: "plain", input: "解释 /compact 的含义" });
  assert.equal(ordinary.type, "finished");
  assert.equal(ordinary.text, "解释 /compact 的含义");
  const counts = await rt.run({ ...run, run_id: "counts", input: "changes" });
  assert.equal(counts.type, "finished");
  assert.deepEqual(JSON.parse(counts.text), { models: 0, compactions: 0 });
});

test("ACP 从当前连接发现可选能力，校验参数，同号去重，控制回执不混入正文", async t => {
  const rt = setup(t, peer("compact"), true);
  await rt.run(run);
  const model = { run_id: "m", session_id: "s", action: "model", value: "two" };
  const compact = { run_id: "c", session_id: "s", action: "compact" };
  assert.deepEqual(rt.status("s").actions, [
    { name: "model", values: ["one", "two"], current: "one" }, { name: "compact" },
  ]);
  for (const invalid of [
    { ...model, run_id: "bad", value: "missing" }, { ...compact, run_id: "extra", value: "x" },
    { ...compact, run_id: "arbitrary", action: "shell" },
  ]) {
    assert.equal((await rt.control(invalid)).status, "failed");
    assert.equal(rt.inspect(invalid.run_id)?.error_code, "unsupported");
  }
  assert.equal((await rt.control(model)).status, "completed");
  assert.equal(rt.status("s").actions[0]?.current, "two");
  const result = await rt.control(compact);
  assert.equal(result.type, "finished");
  assert.equal(result.status, "completed");
  assert.equal(result.text, "");
  assert.equal((await rt.control(compact)).type, "duplicate");
  await assert.rejects(rt.control({ ...model, value: "one" }), /run_conflict/);
  await assert.rejects(rt.run({ ...run, run_id: "m" }), /run_conflict/);
  const counts = await rt.run({ ...run, run_id: "counts", input: "changes" });
  assert.equal(counts.type, "finished");
  assert.deepEqual(JSON.parse(counts.text), { models: 1, compactions: 1 });
  await rt.release("s");
  assert.deepEqual(rt.status("s").actions, []);
  assert.equal((await rt.control(compact)).type, "duplicate");
});

test("ACP 无能力时拒绝压缩，只有普通文本回复不能视为压缩成功", async t => {
  const control = { session_id: "s", run_id: "c", action: "compact" };
  const rt = setup(t, peer(), true);
  await rt.run(run);
  assert.equal((await rt.control(control)).status, "failed");
  assert.equal(rt.inspect("c")?.error_code, "unsupported");
  const ambiguous = setup(t, peer("compact-silent"), true);
  await ambiguous.run(run);
  assert.equal((await ambiguous.control(control)).status, "unknown");
  assert.equal(ambiguous.inspect("c")?.error_code, "control_unconfirmed");
  await assert.rejects(ambiguous.run({ ...run, run_id: "retry" }), /session_uncertain/);
});

test("ACP 执行期间拒绝重叠控制操作、释放与预热，取消后恢复空闲", async t => {
  const rt = setup(t, peer(), true);
  const ready = Promise.withResolvers<void>();
  const pending = rt.run({ ...run, input: "stop" }, { onEvent(e) { if (e.type === "output") ready.resolve(); } });
  await Promise.race([ready.promise, pending]);
  assert.equal(rt.status("s").state, "running");
  await assert.rejects(rt.control({ session_id: "s", run_id: "switch", action: "model", value: "two" }), /session_busy/);
  await assert.rejects(rt.start("s"), /session_busy/);
  await assert.rejects(rt.release("s"), /session_busy/);
  assert.equal(rt.cancel(run.run_id), true);
  assert.equal((await pending).status, "cancelled");
  assert.equal(rt.status("s").state, "idle");
});

test("ACP 关闭后回收整个自有进程组，包括孙进程", async t => {
  const rt = setup(t);
  const result = await rt.run({ ...run, input: "descendant" });
  assert.equal(result.type, "finished");
  const pid = Number(result.text);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  process.kill(pid, 0);
  await rt.close();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("ACP 预热超时与握手中取消都要回收未就绪的进程，拒绝重复启动", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-timeout-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["local", peer("hang")]]), { timeoutMs: 500 });
  const children: ChildProcess[] = [];
  const record = (event: unknown) => children.push((event as { process: ChildProcess }).process);
  subscribe("child_process", record);
  try {
    rt.open("s", "local", dir);
    const warming = rt.start("s");
    assert.equal(rt.status("s").connected, false);
    await assert.rejects(rt.start("s"), /session_busy/);
    await assert.rejects(rt.run(run), /session_busy/);
    await assert.rejects(warming, /timeout/);
    assert.equal(rt.inspect(run.run_id), undefined);
    const pending = rt.run(run);
    assert.equal(rt.cancel(run.run_id), true);
    assert.equal((await pending).status, "cancelled");
    assert.equal(rt.session("s").external_ref, null);
    assert.equal(rt.status("s").state, "offline");
    assert.equal(children.length, 2);
    for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null);
  } finally {
    unsubscribe("child_process", record);
    await rt.close();
  }
});

test("可选日志仅接收运行事实，策略回调故障时拒绝控制，不泄露原始异常", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-observe-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const logger = runtimeLog(join(dir, "logs"));
  const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["local", peer()]]), {
    observe: logger.observe,
    allowControl() { throw new Error("private policy"); },
  });
  try {
    rt.open("s", "local", dir);
    const result = await rt.run({ ...run, input: "private question and reply" });
    assert.equal(result.status, "completed");
    await assert.rejects(rt.control({ session_id: "s", run_id: "control", action: "model", value: "two" }), /^Error: forbidden$/);
    assert.equal(rt.inspect("control"), undefined);
    assert.equal(rt.status("s").actions[0]?.current, "one");
  } finally {
    await rt.close();
    await logger.close();
  }
  const log = readFileSync(join(dir, "logs", readdirSync(join(dir, "logs"))[0]!), "utf8");
  assert.doesNotMatch(log, /private|test-session/);
  assert.deepEqual(log.trim().split("\n").map(line => JSON.parse(line).operation), [
    "agent.run", "agent.connected", "agent.run", "agent.disconnected",
  ]);
});

function multiPeer(mode = "normal", process_mode?: "auto" | "isolated") {
  return acp({ agent: "codex", command: process.execPath, process_mode,
    args: [join(import.meta.dirname, "fixtures", "acp-shared.ts"), mode],
    mcpServers: s => [{ name: s.session_id, command: "unused", args: [], env: [] }] });
}

function shared(t: TestContext, mode = "normal", process_mode?: "auto" | "isolated") {
  const rt = setup(t, multiPeer(mode, process_mode), true);
  const cwd = rt.session("s").cwd;
  rt.open("b", "instance", cwd);
  rt.open("c", "instance", cwd);
  let next = 0;
  async function ask(session_id: string, input = "pid") {
    const reply = await rt.run({ session_id, run_id: String(++next), input });
    assert.equal(reply.type, "finished");
    assert.equal(reply.status, "completed");
    return reply.text;
  }
  return { rt, ask };
}

test("共享 ACP 并发握手一次，模型与同号工具审批按会话隔离，最后一个关闭才退出", async t => {
  const { rt, ask } = shared(t);
  const ids = ["s", "b", "c"];
  const pids = await Promise.all(ids.map(id => ask(id)));
  assert.equal(new Set(pids).size, 1);
  const refs = ids.map(id => rt.session(id).external_ref);
  assert.equal(new Set(refs).size, 3);
  assert.equal((await rt.control({ session_id: "s", run_id: "model", action: "model", value: "two" })).status, "completed");
  assert.deepEqual(ids.map(id => rt.status(id).actions[0]?.current), ["two", "one", "one"]);
  const approvals = new Map<string, unknown>();
  const all = Promise.withResolvers<void>();
  const answers = await Promise.all(ids.map(session_id => rt.run({ session_id, run_id: session_id, input: "approve" }, {
    async approve(request) {
      approvals.set(request.session_id, request.input);
      if (approvals.size === 3) all.resolve();
      await all.promise;
      return request.session_id === session_id && session_id !== "b";
    },
  })));
  assert.deepEqual(ids.map(id => approvals.get(id)), ids);
  assert.deepEqual(answers.map(r => r.type === "finished" && r.text), ["yes", "no", "yes"]);
  await rt.release("b");
  assert.equal(rt.status("b").state, "offline");
  assert.equal(await ask("b"), pids[0]);
  assert.deepEqual(ids.map(id => rt.session(id).external_ref), refs);
  await Promise.all(ids.map(id => rt.release(id)));
  assert.throws(() => process.kill(Number(pids[0]), 0), { code: "ESRCH" });
});

test("共享 ACP 取消一条、停止另一条，同进程的第三条仍可执行", async t => {
  const { rt, ask } = shared(t);
  const pid = await ask("b");
  assert.equal(await ask("s"), pid);
  const ready = Promise.withResolvers<void>();
  const turn = rt.run({ ...run, input: "hold" }, { onEvent(e) { if (e.type === "output") ready.resolve(); } });
  await Promise.race([ready.promise, turn]);
  await rt.release("b");
  assert.equal(await ask("c"), pid);
  assert.equal(rt.cancel("first"), true);
  assert.equal((await turn).status, "cancelled");
  assert.equal(await ask("c"), pid);
  assert.equal(await ask("s"), pid);
});

test("强制独立、未验证的实现、缺少单独关闭能力、不同目录均不复用进程", async t => {
  for (const mode of ["isolated", "unknown", "no-close", "directory"]) {
    const { rt, ask } = shared(t, mode, mode === "isolated" ? "isolated" : "auto");
    if (mode === "directory") rt.open("other", "instance", tmpdir());
    const [first, second] = await Promise.all([ask("s"), ask(mode === "directory" ? "other" : "b")]);
    assert.notEqual(first, second, mode);
  }
});

test("共享 ACP 原生 ID 冲突拒绝新连接，不关闭已有会话", async t => {
  const { rt, ask } = shared(t, "collision");
  const original = await ask("s");
  await assert.rejects(rt.start("b"), /unavailable/);
  assert.equal(await ask("s"), original);
});

test("共享 ACP 释放失败上报并停止接纳新会话，已有连接继续运行", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-uncertain-close-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["local", multiPeer("reject-close")]]));
  try {
    for (const id of ["s", "b", "c"]) rt.open(id, "local", dir);
    async function pid(session_id: string, run_id = session_id) {
      const r = await rt.run({ session_id, run_id, input: "pid" });
      assert.equal(r.type, "finished");
      return r.text;
    }
    const first = await pid("s");
    assert.equal(await pid("b"), first);
    await assert.rejects(rt.release("b"), /cleanup_unconfirmed/);
    assert.equal(await pid("s", "still-alive"), first);
    assert.notEqual(await pid("c"), first);
  } finally { await assert.rejects(rt.close(), /cleanup_unconfirmed/); }
});

test("不同实例即使共用适配器对象也要分进程，超时只释放对应会话", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-shared-timeout-"));
  const driver = multiPeer();
  const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["one", driver], ["two", driver]]), { timeoutMs: 1200 });
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true }); });
  for (const id of ["s", "b", "c"]) rt.open(id, id === "c" ? "two" : "one", dir);
  async function pid(session_id: string, run_id = session_id) {
    const r = await rt.run({ session_id, run_id, input: "pid" });
    assert.equal(r.type, "finished");
    assert.equal(r.status, "completed");
    return r.text;
  }
  const [s, b, c] = await Promise.all(["s", "b", "c"].map(id => pid(id)));
  assert.equal(s, b);
  assert.notEqual(s, c);
  assert.equal((await rt.run({ ...run, input: "hold" })).status, "unknown");
  assert.equal(rt.inspect("first")?.error_code, "timeout");
  assert.ok(rt.inspect("first")?.released_at);
  assert.equal((await rt.run({ ...run, input: "hold" })).type, "duplicate");
  assert.equal(await pid("s", "continue"), s);
  assert.equal(await pid("b", "still-alive"), b);
});

test("共享桥接进程异常退出，所有连接失效，运行中结果未知，空闲会话换进程恢复", async t => {
  const { rt, ask } = shared(t);
  const pid = await ask("b");
  const original = rt.session("b").external_ref;
  assert.equal(await ask("s"), pid);
  const result = await rt.run({ ...run, input: "crash" });
  assert.equal(result.status, "unknown");
  assert.equal(rt.status("b").state, "offline");
  await assert.rejects(rt.start("s"), /session_uncertain/);
  assert.notEqual(await ask("b"), pid);
  assert.equal(rt.session("b").external_ref, original);
});

test("Codex 1001 只有进程退出证据才能释放，单纯失联不放行", async t => {
  for (const input of ["lost", "exited"]) {
    const { rt, ask } = shared(t);
    const pid = await ask("b");
    const result = await rt.run({ ...run, input });
    assert.equal(result.status, "unknown");
    assert.equal(rt.inspect("first")?.error_code, "disconnected");
    assert.equal(!!rt.inspect("first")?.released_at, input === "exited");
    assert.equal((await rt.run({ ...run, input })).type, "duplicate");
    if (input === "lost") await assert.rejects(rt.start("s"), /session_uncertain/);
    else assert.equal(await ask("s"), pid);
    assert.equal(await ask("b"), pid);
  }
});

test("取消通知无回音，只有单会话关闭获确认才放行，其他共享会话照常执行", async t => {
  for (const mode of ["silent-cancel", "reject-close"]) {
    const dir = mkdtempSync(join(tmpdir(), "hubdek-no-receipt-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const rt = new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["one", multiPeer(mode)]]), { stopMs: 40 });
    try {
      for (const id of ["s", "b"]) rt.open(id, "one", dir);
      const other = (run_id: string) => rt.run({ run_id, session_id: "b", input: "pid" });
      const before = await other("before");
      assert.equal(before.type, "finished");
      const interrupted = await rt.run({ ...run, input: "hold" }, {
        onEvent(e) { if (e.type === "output") rt.cancel(e.run_id); },
      });
      assert.equal(interrupted.status, "unknown");
      assert.equal(!!rt.inspect("first")?.released_at, mode === "silent-cancel");
      assert.equal((await rt.run({ ...run, input: "hold" })).type, "duplicate");
      const after = await other("after");
      assert.equal(after.type, "finished");
      assert.equal(after.text, before.text);
      if (mode === "reject-close") await assert.rejects(rt.start("s"), /session_uncertain/);
      else assert.equal((await rt.run({ ...run, run_id: "next" })).status, "completed");
    } finally {
      if (mode === "reject-close") await assert.rejects(rt.close(), /cleanup_unconfirmed/);
      else await rt.close();
    }
  }
});
