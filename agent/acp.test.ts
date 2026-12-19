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
import type { Adapter, Context, InputResult, PermissionDecision, RunEvent, SubmitInput } from "./contract.ts";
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

test("ACP 工具观测按执行关联审批，只从平台结构取名，审批本身不补造工具调用", async t => {
  const rt = setup(t, acp({ agent: "peer", command: process.execPath,
    args: [join(import.meta.dirname, "fixtures", "acp-peer.ts"), "mcp"],
    mcpServers: [{ name: "hubdek", command: "unused", args: [], env: [] }] }));
  const ids = new Set<string>();
  for (const [run_id, input, allow] of [
    ["known", "approve-known", true], ["anonymous", "approve", false], ["denied", "approve-known", false],
  ] as const) {
    const events: RunEvent[] = [];
    const approvals: (string | undefined)[] = [];
    const result = await rt.run({ ...run, run_id, input }, {
      onEvent(e) { if (e.type === "activity" && e.activity === "tool") events.push(e); },
      async approve(request) {
        approvals.push(request.tool_call_id);
        return allow && request.tool === "hubdek: send" && JSON.stringify(request.input) ===
          JSON.stringify({ server: "hubdek", tool: "send", arguments: { to: "B" } });
      },
    });
    assert.equal(result.type, "finished");
    assert.equal(result.text, allow ? "once" : "deny");
    assert.equal(approvals.length, 1);
    const [id] = approvals;
    assert.ok(id && id !== "ref" && !ids.has(id));
    ids.add(id);
    assert.deepEqual(events, input === "approve" ? [] : [{
      run_id, session_id: "s", type: "activity", activity: "tool", tool: { id, name: "send", status: "started" },
    }]);
  }
});

// Feed ACP notifications and requests through the normal stdio transport.
function observeTools(t: TestContext) {
  const script = String.raw`
    import { createInterface } from "node:readline";
    const send = packet => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const sessionId = "native-session";
    const update = update => send({ method: "session/update", params: { sessionId, update } });
    for await (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (method === "session/prompt") {
        for (const step of JSON.parse(params.prompt[0].text)) {
          if (!step.approval) { update(step); continue; }
          send({ id: "ask", method: "session/request_permission", params: { sessionId, toolCall: step.approval,
            options: [{ kind: "allow_once", name: "Allow", optionId: "yes" },
              { kind: "reject_once", name: "Reject", optionId: "no" }] } });
          const reply = JSON.parse((await lines.next()).value);
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.result.outcome.optionId } });
        }
        send({ id, result: { stopReason: "end_turn" } });
      } else {
        if (method === "session/load") update({ sessionUpdate: "tool_call", toolCallId: "past", title: "private", status: "pending" });
        send({ id, result: { sessionId } });
      }
    }`;
  const rt = setup(t, acp({ agent: "peer", command: process.execPath, args: ["--input-type=module", "-e", script],
    mcpServers: [{ name: "hubdek", command: "unused", args: [], env: [] }] }));
  async function observe(run_id: string, steps: object[]) {
    const tools: Extract<RunEvent, { activity: "tool" }>["tool"][] = [];
    const approvals: (string | undefined)[] = [];
    const result = await rt.run({ ...run, run_id, input: JSON.stringify(steps) }, {
      onEvent(e) { if (e.type === "activity" && e.activity === "tool") tools.push(e.tool); },
      async approve(request) { approvals.push(request.tool_call_id); return request.tool === "hubdek: send"; },
    });
    assert.equal(result.type, "finished");
    assert.equal(result.status, "completed");
    return { tools, approvals, text: result.text };
  }
  return { observe, rt };
}

test("ACP 工具观测识别进度和终态，迟到更新不覆盖终态，恢复不重放", async t => {
  const { observe, rt } = observeTools(t);
  const start = { sessionUpdate: "tool_call", toolCallId: "native-secret", title: "private", status: "pending",
    rawInput: { server: "hubdek", tool: "call_tool", arguments: { name: "private" } } };
  const progress = { sessionUpdate: "tool_call_update", toolCallId: start.toolCallId, status: "in_progress",
    rawOutput: { body: "private" } };
  const end = { ...progress, status: "failed" };
  const { tools } = await observe("progress", [start, progress, end, progress, start, end]);
  const id = tools[0]?.id;
  assert.ok(id && id !== start.toolCallId);
  assert.deepEqual(tools, ["started", "updated", "failed"].map(status => ({ id, name: "call_tool", status })));
  await rt.release("s");
  const next = await observe("restored", [{ ...progress, status: "completed" }]);
  const nextId = next.tools[0]?.id;
  assert.ok(nextId && nextId !== id);
  assert.deepEqual(next.tools, [{ id: nextId, status: "completed" }]);
});

test("ACP 工具观测可关联先到的审批，拒绝与结果分别记录", async t => {
  const { observe } = observeTools(t);
  const toolCallId = "secret-id";
  const { tools, approvals, text } = await observe("approval-first", [
    { approval: { toolCallId, title: "private", rawInput: { server: "hubdek", tool: "reply" } } },
    { sessionUpdate: "tool_call_update", toolCallId, status: "failed" },
  ]);
  assert.equal(text, "no");
  assert.ok(approvals[0] && approvals[0] !== toolCallId);
  assert.deepEqual(tools, [{ id: approvals[0], name: "reply", status: "failed" }]);
});

test("ACP 工具观测丢弃任意标题、参数、原生编号、外部服务及不安全工具名，保留旧粗活动", async t => {
  const { observe } = observeTools(t);
  const call = { sessionUpdate: "tool_call", title: "hubdek: send", name: "private", status: "completed",
    rawOutput: { text: "private" }, _meta: { token: "private" } };
  const inputs = [
    undefined, { server: "elsewhere", tool: "send" }, { server: "hubdek", arguments: { tool: "send" } },
    { server: "hubdek", tool: "send\nprivate" }, { server: "hubdek", tool: "a".repeat(65) },
  ];
  const { tools } = await observe("untrusted", [
    ...inputs.map((rawInput, i) => ({ ...call, toolCallId: "secret-" + i, rawInput })),
    { sessionUpdate: "tool_call", toolCallId: "legacy", title: "send", rawInput: { private: "hidden" } },
  ]);
  const ids = tools.slice(0, -1).map(item => item?.id);
  assert.equal(new Set(ids).size, inputs.length);
  assert.ok(ids.every(id => id && !id.includes("secret")));
  assert.deepEqual(tools, [...ids.map(id => ({ id, status: "completed" })), undefined]);
});

test("ACP 工具观测达到上限仍维持原审批逻辑，首个工具保留原编号", async t => {
  const { observe } = observeTools(t);
  const call = { sessionUpdate: "tool_call", title: "hubdek: send", status: "pending",
    rawInput: { server: "hubdek", tool: "send" } };
  const { tools, text } = await observe("limit", [
    ...Array.from({ length: 1025 }, (_, i) => ({ ...call, toolCallId: String(i) })),
    { approval: { toolCallId: "1024" } },
    { sessionUpdate: "tool_call_update", toolCallId: "0", status: "completed" },
  ]);
  assert.equal(text, "yes");
  assert.ok(tools[0]?.id);
  assert.equal(tools[1024], undefined);
  assert.deepEqual(tools.at(-1), { id: tools[0].id, name: "send", status: "completed" });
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

function multiPeer(mode = "normal", process_mode?: "auto" | "isolated", env?: Record<string,string>) {
  return acp({ agent: "codex", command: process.execPath, process_mode, env,
    args: [join(import.meta.dirname, "fixtures", "acp-shared.ts"), mode],
    mcpServers: s => [{ name: s.session_id, command: "unused", args: [], env: [] }] });
}

test("Codex 按原生消息编号保留最后完整回复，不按字面去重，仅成功时替换预览", async t => {
  const rt = setup(t, multiPeer());
  let n = 0;
  async function answer(chunks: (string | null)[][], expected: string, stop = "end_turn") {
    const events: RunEvent[] = [];
    const result = await rt.run({ ...run, run_id: String(++n), input: "chunks:" + JSON.stringify({ chunks, stop }) },
      { onEvent(e) { events.push(e); } });
    assert.equal(result.type, "finished");
    assert.equal(result.status, stop === "end_turn" ? "completed" : "failed");
    assert.equal(result.text, expected);
    const output = events.filter(e => e.type === "output");
    assert.equal(output.filter(e => e.mode === "append").map(e => e.text).join(""), chunks.map(c => c[1]).join(""));
    assert.equal(output.reduce((s, e) => e.mode === "append" ? s + e.text : e.text, ""), expected);
  }
  await answer([["a", "页间小集"], ["b", "页间"], ["b", "小集"]], "页间小集");
  await answer([["a","仅进度","commentary"]],"");
  await answer([["a","在查","commentary"],["b","还在查","commentary"]],"");
  await answer([["a", "纸船"], ["b", "纸"], ["b", "船"]], "纸船");
  await answer([["a", "进度"], ["b", "答复"], ["b", "答复"]], "答复答复");
  await answer([["a", "正文", "final_answer"], ["b", "进度", "commentary"]], "正文");
  await answer([["a", "a"], [null, "b"], ["c", "c"]], "abc");
  await answer([["a", "a"], ["b", "b"], ["a", "c"]], "abc");
  await answer([["a", "a"], ["b", " "]], "a ");
  await answer([["a", "a", "final_answer"], ["b", "b", "final_answer"]], "ab");
  await answer([["a", "a"], ["b", "b", "commentary"], ["b", "c", "final_answer"]], "abc");
  await answer([["a", "a"], ["b", "b"]], "ab", "max_tokens");
  const other = setup(t, multiPeer("unknown"));
  const result = await other.run({ ...run, input: 'chunks:{"chunks":[["a","纸船"],["b","纸船"]]}' });
  assert.equal(result.type, "finished");
  assert.equal(result.text, "纸船纸船");
});

test("桥接配置告警与回答分离，告警不作为用户答案或破坏分段", async t=>{
  const rt=setup(t,multiPeer());
  const events:RunEvent[]=[];
  const result=await rt.run({...run,input:"warning"},{onEvent(e){events.push(e);}});
  assert.equal(result.type,"finished");
  assert.equal(result.text,"页间小集");
  assert.ok(events.some(e=>e.type==="activity"&&e.activity==="notice"));
  assert.doesNotMatch(JSON.stringify(events),/configuration warning/);
});

// Exercise the real SDK over stdio. Capture the per-execution capability before execute first yields.
async function native(t: TestContext, driver: Adapter, session_id = "s", external_ref: string | null = null) {
  const session = { session_id, cwd: tmpdir(), agent: driver.agent, adapter: driver.adapter, instance_id: "one", external_ref };
  const link = driver.connect!(session);
  t.after(async () => { await link.close(); });
  const sessionId = await link.start();
  let n = 0;
  function begin(input = "hold") {
    const cancel = new AbortController();
    const output: string[] = [];
    let submit: SubmitInput | undefined;
    const ctx: Context = {
      session, run: { session_id, input, run_id: String(++n) }, cancel: cancel.signal, dispose: new AbortController().signal,
      bind() {}, approve: async () => false, offerInput(fn) { submit = fn; },
      emit(e) { if (e.type === "output") output.push(e.text); },
    };
    const done = link.execute(ctx);
    return { done, cancel, submit, output };
  }
  async function pid() {
    const turn = begin("pid");
    assert.equal((await turn.done).status, "completed");
    return turn.output[0];
  }
  return { begin, pid, sessionId, ended: link.ended };
}

test("ACP steering 仅在已核实版本和握手支持下提供，其他桥及旧版仍可普通执行", async t => {
  for (const mode of ["normal", "disabled", "unknown", "old"]) {
    const { begin } = await native(t, multiPeer(mode));
    const turn = begin("normal");
    assert.equal(turn.submit, undefined, mode);
    assert.equal((await turn.done).status, "completed");
    assert.deepEqual(turn.output, ["normal"]);
  }
});

test("ACP steering 同步登记，原生会话独立路由，拒绝命令、已取消和旧轮输入", async t => {
  const driver = multiPeer("steering");
  const [a, b] = await Promise.all(["a", "b"].map(id => native(t, driver, id)));
  const first = a.begin(), second = b.begin();
  assert.ok(first.submit && second.submit);
  assert.equal(await first.submit(" /compact"), "unavailable");
  assert.deepEqual(await Promise.all([first.submit("finish"), second.submit("补充")]), ["accepted", "accepted"]);
  assert.equal((await first.done).status, "completed");
  for (const [turn, sessionId, text] of [[first, a.sessionId, "finish"], [second, b.sessionId, "补充"]] as const) {
    assert.equal(turn.output.length, 2);
    assert.equal(turn.output[0], "partial");
    assert.deepEqual(JSON.parse(turn.output[1]), {
      sessionId, prompt: [{ type: "text", text }], _meta: { steering: { idleBehavior: "promptRequired" } },
    });
  }
  const next = a.begin();
  assert.ok(next.submit);
  assert.equal(await first.submit("stale"), "unavailable");
  assert.equal(await next.submit("idle"), "unavailable");
  assert.equal((await next.done).status, "completed");
  assert.equal(next.output.length, 2);
  second.cancel.abort();
  assert.equal(await second.submit("late"), "unavailable");
  assert.equal((await second.done).status, "cancelled");
  assert.equal(second.output.length, 2);
});

test("ACP steering 非明确回执与断线一概未知，不自动重投", async t => {
  for (const input of ["failed", "error", "other", "startedNewTurn", "lost"]) {
    const { begin } = await native(t, multiPeer("steering"));
    const turn = begin();
    assert.ok(turn.submit);
    assert.equal(await turn.submit(input), "unknown", input);
    if (input !== "lost") turn.cancel.abort();
    assert.equal((await turn.done).status, input === "lost" ? "unknown" : "cancelled");
    assert.equal(turn.output.length, 2);
  }
});

test("ACP steering 主请求先完成时等候在途回执，超时隔离本会话并保留其他会话", { timeout: 6500 }, async t => {
  const driver = multiPeer("steering");
  const [a, b] = await Promise.all(["a", "b"].map(id => native(t, driver, id)));
  const pid = await b.pid();
  assert.equal(await a.pid(), pid);
  const first = a.begin();
  assert.ok(first.submit);
  const order: string[] = [];
  const pending = first.submit("delay").then(result => order.push(result));
  await first.done.then(result => order.push(result.status));
  await pending;
  assert.deepEqual(order, ["accepted", "completed"]);
  const timed = a.begin();
  assert.ok(timed.submit);
  assert.equal(await timed.submit("silent"), "unknown");
  assert.equal((await timed.done).status, "completed");
  assert.equal(a.ended.aborted, true);
  assert.equal(await timed.submit("late"), "unavailable");
  const other = b.begin("alive");
  assert.equal((await other.done).status, "completed");
  assert.deepEqual(other.output, ["alive"]);
  const resumed = await native(t, driver, "a", a.sessionId);
  assert.notEqual(await resumed.pid(), pid);
  const fresh = await native(t, driver, "c");
  assert.equal(await fresh.pid(), pid);
});

test("ACP steering 已派发未回执时取消，运行时接到未知结果，不能遗留到下轮", async t => {
  const { rt, ask } = shared(t, "steering");
  const pid = await ask("b");
  assert.equal(await ask("s"), pid);
  const delivery = Promise.withResolvers<InputResult>();
  const turn = await rt.run({ ...run, input: "hold" }, {
    onInputReady(_, submit) { delivery.resolve(submit("pending")); },
    onEvent(e) { if (e.type === "output" && e.text.startsWith("{")) rt.cancel(e.run_id); },
  });
  assert.equal(turn.status, "cancelled");
  assert.equal(await delivery.promise, "unknown");
  assert.equal(await ask("b"), pid);
  assert.notEqual(await ask("s"), pid);
  assert.equal(await ask("c"), pid);
});

test("Codex 指定权限配置缺失时不能在另一模式下开始执行", async t => {
  const rt = setup(t, multiPeer("normal", undefined, { INITIAL_AGENT_MODE:"permission-profile:test" }));
  const result = await rt.run(run);
  assert.equal(result.type, "finished");
  assert.equal(result.status, "failed");
  assert.equal(result.code, "protocol_mismatch");
  assert.equal(result.text, "");
});

test("Codex 指定权限配置恢复时若退回可写模式，不向它发送输入", async t => {
  const rt = setup(t, multiPeer("profile", undefined, { INITIAL_AGENT_MODE:"permission-profile:test" }));
  const ok = await rt.run(run);
  assert.equal(ok.type, "finished");
  assert.equal(ok.status, "completed");
  const ref = rt.session("s").external_ref;
  await rt.release("s");
  const result = await rt.run({ ...run, run_id:"after" });
  assert.equal(result.type, "finished");
  assert.equal(result.status, "failed");
  assert.equal(result.code, "protocol_mismatch");
  assert.equal(result.text, "");
  assert.ok(ref && ref === rt.session("s").external_ref);
});

test("Codex 更换模型后的全量配置不再包含指定权限模式，控制和后续输入都不生效", async t => {
  const rt = setup(t, multiPeer("profile", undefined, { INITIAL_AGENT_MODE:"permission-profile:test" }), true);
  await rt.start("s");
  const changed = await rt.control({ run_id:"m", session_id:"s", action:"model", value:"two" });
  assert.equal(changed.status, "failed");
  assert.equal(rt.inspect("m")?.error_code, "protocol_mismatch");
  assert.equal((await rt.run(run)).status, "failed");
});

test("Codex 执行中偏离指定权限配置，不能按正常完成发布回答", async t => {
  const rt = setup(t, multiPeer("profile", undefined, { INITIAL_AGENT_MODE:"permission-profile:test" }));
  const result = await rt.run({ ...run, input:"profile-changed" });
  assert.equal(result.type, "finished");
  assert.equal(result.status, "failed");
  assert.equal(result.code, "protocol_mismatch");
  assert.equal(result.text, "");
});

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

// Deliberately misleading labels. Only the bridge identity, option kinds and unique IDs count.
const allow = { kind: "allow_once", optionId: "allow_once", name: "取消" };
const decline = { kind: "reject_once", optionId: "decline", name: "停止" };
const cancel = { kind: "reject_once", optionId: "cancel", name: "跳过并继续" };
function permission(options: typeof allow[], source = "command") {
  return "permission:" + JSON.stringify({ options, source });
}

async function checkChoice(rt: AgentRuntime, run_id: string, options: typeof allow[], selected: string | null,
  selection: PermissionDecision["selection"], { source = "command", session_id = "s", granted = false,
    status = "completed" } = {}) {
  const events: RunEvent[] = [];
  const approvals: (string | undefined)[] = [];
  const result = await rt.run({ session_id, run_id, input: permission(options, source) }, {
    async approve(request) { approvals.push(request.tool_call_id); return granted; },
    onEvent(event) { if (event.type === "activity") events.push(event); },
  });
  assert.equal(result.type, "finished");
  assert.deepEqual(JSON.parse(result.text), selected === null ?
    { outcome: "cancelled" } : { outcome: "selected", optionId: selected });
  assert.equal(result.status, status);
  const tool = events.find(e => e.type === "activity" && e.activity === "tool");
  assert.ok(tool?.type === "activity" && tool.activity === "tool" && tool.tool);
  const id = tool.tool.id;
  assert.doesNotMatch(JSON.stringify(events), /native-secret|private-|跳过并继续/);
  assert.deepEqual(approvals, options.includes(allow) ? [id] : []);
  assert.deepEqual(events.filter(e => e.type === "activity" && e.activity === "permission" && e.decision), [
    { type: "activity", activity: "permission", run_id, session_id, decision: { id, selection } },
  ]);
  return id;
}

test("ACP 审批选择在 Codex 明确拒绝单次操作，倒序选项与共享进程不影响另一会话的批准", async t => {
  const { rt, ask } = shared(t);
  assert.equal(await ask("s"), await ask("b"));
  const choices = [allow, cancel, decline];
  const results = await Promise.allSettled([
    checkChoice(rt, "deny", choices, "decline", "decline"),
    checkChoice(rt, "allow", choices, "allow_once", "allow_once", { session_id: "b", granted: true }),
  ]);
  const [a, b] = results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  assert.notEqual(a, b);
  const c = await checkChoice(rt, "reversed", [decline, cancel, allow], "decline", "decline");
  assert.notEqual(a, c);
  assert.equal((await rt.run({ ...run, run_id: "deny", input: permission(choices) })).type, "duplicate");
});

test("ACP 审批选择仅有 cancel 时不捏造 decline，命令和 MCP 同选项可有不同结果", async t => {
  const { rt } = shared(t);
  await checkChoice(rt, "command", [allow, cancel], "cancel", "cancel", { status: "cancelled" });
  await checkChoice(rt, "mcp", [allow, cancel], "cancel", "cancel", { source: "mcp" });
  await checkChoice(rt, "profile", [allow, { ...decline, optionId: "reject_permissions" }], "reject_permissions", "reject_once");
});

test("ACP 审批选择缺失或歧义时不放行，不签永久决定，不把协议取消报成已选 cancel", async t => {
  const { rt } = shared(t);
  const permanent = { ...decline, kind: "reject_always" };
  await checkChoice(rt, "absent", [allow, permanent], null, "unknown");
  await checkChoice(rt, "only-reject", [{ ...allow, kind: "allow_always" }, decline], "decline", "decline", { granted: true });
  await checkChoice(rt, "collision", [allow, { ...allow, optionId: "decline", kind: "allow_always" }, decline, cancel],
    "cancel", "cancel", { status: "cancelled" });
  await checkChoice(rt, "mismatch", [allow, permanent, cancel], "cancel", "cancel", { status: "cancelled" });
});

test("ACP 审批选择拒绝 Codex MCP 单次或持久放行编号的错误标注", async t => {
  const { rt } = shared(t);
  for (const optionId of ["allow_once", "allow_session", "allow_always"]) {
    await checkChoice(rt, "deny-" + optionId, [{ ...decline, optionId }, cancel], "cancel", "cancel", { source: "mcp" });
  }
  await checkChoice(rt, "persist", [{ ...allow, optionId: "allow_session" }, cancel], "cancel", "cancel",
    { source: "mcp", granted: true });
});

test("ACP 审批选择对其他桥保留原有一次性拒绝，不凭相同编号推断 Codex 语义", async t => {
  const { rt } = shared(t, "unknown");
  await checkChoice(rt, "generic", [allow, cancel, decline], "cancel", "reject_once", { source: "generic" });
  await checkChoice(rt, "opaque", [allow, { ...decline, optionId: "private-option" }], "private-option", "reject_once");
});

test("ACP 审批选择遇到明确停止、过期或请求撤销，不把迟到的允许交给后轮", async t => {
  const { rt, ask } = shared(t);
  for (const source of ["expired", "stop", "withdrawn"]) {
    const ready = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>();
    const decisions: PermissionDecision[] = [];
    const turn = rt.run({ ...run, run_id: source, input: permission([allow, cancel, decline], source) }, {
      approve() { ready.resolve(); return answer.promise; },
      onEvent(e) {
        if (e.type === "activity" && e.activity === "permission" && e.decision) decisions.push(e.decision);
        if (e.type === "output" && e.text === "withdrawn") answer.resolve(true);
      },
    });
    await Promise.race([ready.promise, turn]);
    if (source === "stop") assert.equal(rt.cancel(source), true);
    const result = await turn;
    assert.equal(result.status, source === "stop" ? "cancelled" : "completed");
    const receipt = ask("s", "permission-receipt");
    answer.resolve(true);
    assert.deepEqual(JSON.parse(await receipt), { outcome: "cancelled" });
    assert.deepEqual(decisions, []);
  }
});

test("ACP 审批选择在共享进程失联后不补写决定或冒充用户停止", async t => {
  const { rt, ask } = shared(t);
  assert.equal(await ask("s"), await ask("b"));
  const ready = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>();
  const decisions: PermissionDecision[] = [];
  const turn = rt.run({ ...run, input: permission([allow, cancel, decline]) }, {
    approve() { ready.resolve(); return answer.promise; },
    onEvent(e) { if (e.type === "activity" && e.activity === "permission" && e.decision) decisions.push(e.decision); },
  });
  await Promise.race([ready.promise, turn]);
  assert.equal((await rt.run({ session_id: "b", run_id: "other", input: "crash" })).status, "unknown");
  answer.resolve(true);
  assert.equal((await turn).status, "unknown");
  assert.deepEqual(decisions, []);
});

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

test("ACP 工具观测在共享进程中隔离同原生编号的审批", async t => {
  const { rt, ask } = shared(t);
  assert.equal(await ask("s"), await ask("b"));
  const ids = new Set<string>();
  await Promise.all(["s", "b"].map(async session_id => {
    const result = await rt.run({ session_id, run_id: session_id, input: "approve" }, {
      async approve(request) {
        if (request.tool_call_id) ids.add(request.tool_call_id);
        return request.input === "s";
      },
    });
    assert.equal(result.type, "finished");
    assert.equal(result.text, session_id === "s" ? "yes" : "no");
  }));
  assert.equal(ids.size, 2);
  assert.equal(ids.has("same"), false);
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
