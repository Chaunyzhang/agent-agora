import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { on, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { allowList } from "../allow-list.ts";
import { setting } from "../naming.ts";
import { startGateway } from "../gateway-server.ts";
import { acp } from "./adapters/acp.ts";
import { claudeSdk } from "./adapters/claude-sdk.ts";
import type { Adapter } from "./contract.ts";
import { connectGateway, replyOnce, storeReply } from "./gateway-client.ts";
import { AgentRuntime } from "./runtime.ts";

const local = { timeout: 30_000 };
const viaACP = setting("TEST_AGENT") === "opencode";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-bridge-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const entries = new Map([
    ["alpha", { from: "A", read: ["A"], write: ["B"] }],
    ["beta", { from: "B", read: ["B"], write: ["A"] }],
  ]);
  const gw = await startGateway({ database: join(dir, "messages.sqlite3"), authenticate: allowList(entries) });
  const ws = new WebSocket(gw.url, { headers: { Authorization: "Bearer alpha" } });
  await once(ws, "open");
  const frames = on(ws, "message", { close: ["close"] });
  const send = (packet: unknown) => ws.send(JSON.stringify(packet));
  async function next() {
    const item = await frames.next();
    assert.ok(!item.done);
    return JSON.parse(item.value[0].toString());
  }
  t.after(async () => {
    ws.terminate();
    await gw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function ask(id: string, content = "question-" + id) {
    send({ type: "send", to: "B", id, content });
    assert.equal((await next()).type, "stored");
    return { url: gw.url, token: "beta", address: "B", message_id: id, session_id: "s", run_id: "r-" + id };
  }
  return { ask, url: gw.url, cwd, dir, database: join(dir, "runtime.sqlite3"), entries, next, send };
}

// The executable and gateway are real. Only the remote model is replaced by this loopback SSE endpoint.
async function model(t: TestContext, dir: string) {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url?.split("?")[0] !== "/v1/messages") { res.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) =>
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
    send("message_start", { message: { id: "msg_" + requests.length, type: "message", role: "assistant",
      model: "claude-sonnet-4-6", content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } } });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const text of ["Aero", "Jade"]) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      if (body.includes("question-stop") && !body.includes("question-after-stop")) return;
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    send("message_stop", {});
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port;
  const env = {
    HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir,
    ANTHROPIC_API_KEY: "example-test-only", ANTHROPIC_BASE_URL: url, CLAUDE_CONFIG_DIR: dir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  };
  const config = {
    model: "anthropic/claude-sonnet-4-6", small_model: "anthropic/claude-sonnet-4-6",
    permission: { "*": "deny" }, enabled_providers: ["anthropic"],
    provider: { anthropic: { options: { baseURL: url + "/v1", apiKey: "example-test-only" } } },
  };
  const adapter = viaACP ? acp({
    agent: "opencode", command: "opencode", args: ["acp"], env: {
      ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    },
  }) : claudeSdk({ env, model: "claude-sonnet-4-6" });
  return { adapter, requests };
}

test((viaACP ? "OpenCode ACP" : "Claude SDK") + " 经本机模型与网关收发两轮，重启续聊，预览不入库", local, async t => {
  const { ask, database, dir, cwd, next, send } = await setup(t);
  const { adapter, requests } = await model(t, dir);
  const drivers = new Map([["local", adapter]]);
  send({ type: "subscribe", to: "A", live: true, afterSeq: 0 });
  assert.equal((await next()).type, "subscribed");
  let previous: string | null = null;
  for (const id of ["one", "two"]) {
    const target = await ask(id);
    const rt = new AgentRuntime(database, drivers, { timeoutMs: 12_000 });
    try {
      assert.equal(rt.open("s", "local", cwd).external_ref, previous);
      const returned = await replyOnce(rt, target);
      assert.equal(returned.result.status, "completed", rt.inspect(target.run_id)?.error_code ?? undefined);
      assert.equal(returned.delivery, "stored");
      previous = rt.session("s").external_ref;
      assert.ok(previous);
      let packet = await next();
      let preview = "";
      while (packet.type === "live") {
        assert.equal(packet.data.run_id, target.run_id);
        preview = packet.data.mode === "replace" ? packet.data.text : preview + packet.data.text;
        packet = await next();
      }
      assert.equal(preview, "AeroJade");
      assert.equal(packet.type, "message");
      assert.equal(packet.message.from, "B");
      assert.equal(packet.message.content, preview);
      assert.equal(packet.message.reply_to, id);
      const count = requests.length;
      assert.equal((await replyOnce(rt, target)).result.type, "duplicate");
      assert.equal(requests.length, count);
    } finally { await rt.close(); }
  }
  assert.ok(requests.some(body => ["question-one", "AeroJade", "question-two"].every(s => body.includes(s))));
  send({ type: "read", to: "A" });
  assert.deepEqual((await next()).messages.map((m: { reply_to: string }) => m.reply_to), ["one", "two"]);
});

test((viaACP ? "OpenCode ACP 拦截聊天中的斜杠命令" : "Claude SDK 原样传递斜杠聊天") + "，压缩仍需单独授权", local, async t => {
  const { ask, database, dir, cwd } = await setup(t);
  const { adapter, requests } = await model(t, dir);
  let authorized = false;
  const rt = new AgentRuntime(database, new Map([["local", adapter]]), {
    timeoutMs: 12_000, allowControl: () => authorized,
  });
  try {
    rt.open("s", "local", cwd);
    for (const [i, text] of ["/compact", "/help 是什么意思", "  /compact", "/tmp 是什么目录"].entries()) {
      const before = requests.length;
      const reply = await replyOnce(rt, await ask("slash-" + i, text));
      assert.equal(reply.result.type, "finished");
      if (viaACP) {
        assert.equal(reply.result.status, "failed");
        assert.equal(reply.result.code, "command_as_text");
        assert.equal(reply.delivery, "none");
        assert.equal(requests.length, before);
      } else {
        assert.equal(reply.result.status, "completed");
        assert.equal(reply.delivery, "stored");
        assert.equal(reply.result.text, "AeroJade");
        assert.ok(requests.slice(before).some(body => {
          const last = JSON.parse(body).messages?.at(-1);
          return last?.role === "user" && (last.content === text || (Array.isArray(last.content) &&
            last.content.some((part: { type: string; text?: string }) => part.type === "text" && part.text === text)));
        }), "model must receive the exact chat text");
      }
    }
    const compact = { session_id: "s", run_id: "manual", action: "compact" };
    await assert.rejects(rt.control(compact), /forbidden/);
    if (!viaACP) {
      authorized = true;
      const result = await rt.control(compact);
      assert.equal(result.status, "completed");
    }
  } finally { await rt.close(); }
});

test("网关读权限不足不执行，写入拒绝后用原包补交，不再次调用 Agent", local, async t => {
  const { ask, cwd, database, entries, send, next } = await setup(t);
  let calls = 0;
  const driver: Adapter = {
    agent: "example", adapter: "test", capabilities: {},
    async execute(ctx) {
      calls++;
      ctx.emit({ type: "output", mode: "append", text: "start" });
      ctx.emit({ type: "output", mode: "replace", text: "answer" });
      return { status: "completed" };
    },
  };
  const rt = new AgentRuntime(database, new Map([["local", driver]]));
  rt.open("s", "local", cwd);
  const target = await ask("one");
  try {
    await assert.rejects(replyOnce(rt, { ...target, token: "alpha" }), /forbidden/);
    assert.equal(calls, 0);
    const access = entries.get("beta")!;
    access.write = [];
    const result = await replyOnce(rt, target);
    assert.equal(result.delivery, "rejected");
    assert.equal(result.error, "forbidden");
    assert.equal(result.reply.content, "answer");
    access.write = ["A"];
    entries.set("other", { from: "C", read: [], write: ["A"] });
    await assert.rejects(storeReply({ ...target, token: "other" }, result.reply), /forbidden/);
    await storeReply(target, result.reply);
    await storeReply(target, result.reply);
    await assert.rejects(storeReply(target, { ...result.reply, content: "changed" }), /id_conflict/);
    assert.equal((await replyOnce(rt, target)).delivery, "none");
    assert.equal(calls, 1);
    send({ type: "read", to: "A" });
    assert.equal((await next()).messages.length, 1);
  } finally { await rt.close(); }
});

test((viaACP ? "OpenCode ACP" : "Claude SDK") + " 正文输出中请求打断，按外部回执处理", local, async t => {
  const { ask, database, dir, cwd, send, next } = await setup(t);
  const { adapter } = await model(t, dir);
  let connections = 0;
  const rt = new AgentRuntime(database, new Map([["local", adapter]]), {
    timeoutMs: 12_000,
    observe(event) { if (event.operation === "agent.connected") connections++; },
  });
  try {
    rt.open("s", "local", cwd);
    const target = await ask("stop");
    let requested = false;
    const { result, delivery } = await replyOnce(rt, target, {
      onEvent(e) { if (e.type === "output") requested = rt.cancel(e.run_id); },
    });
    assert.ok(requested);
    assert.equal(result.type, "finished");
    assert.equal(result.text, "Aero");
    assert.equal(result.status, "cancelled");
    assert.equal(delivery, "stored");
    send({ type: "read", to: "A" });
    const history = await next();
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].content, "Aero");
    assert.equal(JSON.parse(history.messages[0].meta).status, "cancelled");
    const ref = rt.session("s").external_ref;
    assert.ok(ref);
    assert.equal(rt.status("s").connected, true);
    const follow = await replyOnce(rt, await ask("after-stop"));
    assert.equal(follow.result.status, "completed");
    assert.equal(follow.delivery, "stored");
    assert.equal(rt.session("s").external_ref, ref);
    assert.equal(connections, 1);
  } finally { await rt.close(); }
});

test("大量预览、失败和断线都不会增加正式消息数，未知执行禁止重跑", local, async t => {
  const { ask, database, cwd, send, next } = await setup(t);
  const driver: Adapter = {
    agent: "example", adapter: "test", capabilities: { preview: true },
    async execute(ctx) {
      for (let i = 0; i < 1000; i++) ctx.emit({ type: "output", mode: "append", text: "a" });
      if (ctx.run.input === "question-fail") return { status: "failed", code: "provider_error" };
      throw new Error("disconnected");
    },
  };
  const rt = new AgentRuntime(database, new Map([["local", driver]]));
  try {
    rt.open("s", "local", cwd);
    const failed = await replyOnce(rt, await ask("fail"));
    assert.equal(failed.result.status, "failed");
    assert.equal(failed.delivery, "none");
    const target = await ask("disconnect");
    const interrupted = await replyOnce(rt, target);
    assert.equal(interrupted.result.status, "unknown");
    assert.equal(interrupted.delivery, "none");
    assert.equal((await replyOnce(rt, target)).result.type, "duplicate");
    send({ type: "read", to: "A" });
    assert.deepEqual((await next()).messages, []);
  } finally { await rt.close(); }
});

test("独立读写和预览可以使用不同地址，发送身份取自凭证", local, async t => {
  const { url, entries, send, next } = await setup(t);
  entries.get("alpha")!.write.push("X");
  entries.get("alpha")!.read.push("Y");
  entries.get("beta")!.read.push("X");
  entries.get("beta")!.write.push("Y");
  send({ type: "send", id: "question", to: "X", content: "hello" });
  assert.equal((await next()).type, "stored");
  for (const to of ["A", "Y"]) {
    send({ type: "subscribe", to, live: true });
    assert.equal((await next()).type, "subscribed");
  }
  const gateway = await connectGateway({ url, token: "beta" });
  try {
    const question = await gateway.read("X", "question");
    assert.equal(question.from, "A");
    assert.equal(question.content, "hello");
    await assert.rejects(gateway.read("Y", "question"), /forbidden/);
    assert.ok(gateway.publish("A", "preview only"));
    assert.deepEqual(await next(), { type: "live", from: "B", to: "A", data: "preview only" });
    const stored = await gateway.send({ id: "independent", to: "Y", content: "final only" });
    assert.equal(stored.from, "B");
    assert.equal(stored.to, "Y");
    assert.deepEqual(await next(), { type: "message", message: stored });
    send({ type: "read", to: "A" });
    assert.deepEqual((await next()).messages, []);
  } finally { gateway.close(); }
});

test("执行只返回本地结果，调用方可在结束后只发送选定的正文", local, async t => {
  const { ask, database, cwd, send, next } = await setup(t);
  const target = await ask("draft");
  send({ type: "subscribe", to: "A", live: true });
  assert.equal((await next()).type, "subscribed");
  const driver: Adapter = {
    agent: "example", adapter: "test", capabilities: { preview: true },
    async execute(ctx) {
      ctx.emit({ type: "output", mode: "append", text: "private draft" });
      return { status: "completed" };
    },
  };
  const rt = new AgentRuntime(database, new Map([["local", driver]]));
  const gateway = await connectGateway(target);
  try {
    rt.open("s", "local", cwd);
    const origin = await gateway.read("B", target.message_id);
    const result = await rt.run({ session_id: "s", run_id: "draft", input: origin.content });
    assert.equal(result.type, "finished");
    assert.equal(result.text, "private draft");
    send({ type: "read", to: "A" });
    assert.deepEqual((await next()).messages, []);
    await gateway.send({ id: "chosen", to: "A", content: "public", reply_to: origin.id });
    const published = await next();
    assert.equal(published.type, "message");
    assert.equal(published.message.content, "public");
    assert.equal(published.message.reply_to, origin.id);
  } finally { gateway.close(); await rt.close(); }
});

test((viaACP ? "OpenCode ACP" : "Claude SDK") + " 常驻十轮、双会话隔离、空闲进程退出后按原会话恢复", { timeout: 60_000 }, async t => {
  const { database, dir, cwd } = await setup(t);
  const { adapter, requests } = await model(t, dir);
  const children : ChildProcess[] = [];
  const capture = (event: unknown) => {
    const { process: child } = event as { process: ChildProcess };
    child.once("spawn", () => children.push(child));
  };
  subscribe("child_process", capture);
  const rt = new AgentRuntime(database, new Map([["local", adapter]]), {
    timeoutMs: 15_000, allowControl: (_, req) => ["model", "compact"].includes(req.action),
  });
  try {
    rt.open("a", "local", cwd);
    rt.open("b", "local", cwd);
    assert.equal(rt.status("a").connected, false);
    assert.equal(children.length, 0);
    const started = await rt.start("a");
    assert.equal(started.connected, true);
    assert.equal(started.resume, true);
    const select = started.actions.find(a => a.name === "model");
    const choice = viaACP ? "anthropic/claude-haiku-4-5" : "haiku";
    assert.ok(select?.values?.includes(choice));
    assert.equal(children.length, 1);
    const child = children[0]!;
    assert.ok(child.pid);
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      const result = await rt.run({ session_id: "a", run_id: "a" + i, input: "onlyAlpha-" + i });
      times.push(performance.now() - start);
      assert.equal(result.type, "finished");
      assert.equal(result.status, "completed");
      assert.equal(result.text, "AeroJade");
      assert.equal(children.length, 1);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      process.kill(child.pid, 0);
    }
    const ref = rt.session("a").external_ref;
    assert.ok(ref);
    assert.ok(requests.some(body => body.includes("onlyAlpha-0") && body.includes("onlyAlpha-9")));
    assert.equal((await rt.run({ session_id: "b", run_id: "b1", input: "onlyBravo" })).status, "completed");
    assert.notEqual(rt.session("b").external_ref, ref);
    const bravo = requests.filter(body => body.includes("onlyBravo"));
    assert.ok(bravo.length && bravo.every(body => !body.includes("onlyAlpha")));
    assert.equal(children.length, 2);
    const change = { session_id: "a", run_id: "choose", action: "model", value: choice };
    assert.equal((await rt.control(change)).status, "completed");
    assert.equal((await rt.control(change)).type, "duplicate");
    assert.equal(rt.status("a").actions.find(a => a.name === "model")?.current, choice);
    for (const id of ["a", "b"]) {
      assert.equal((await rt.run({ session_id: id, run_id: "check-" + id, input: "chosen-" + id })).status, "completed");
    }
    const outgoing = (tag: string) => requests.filter(body => body.includes(tag)).map(body => JSON.parse(body).model);
    const modelsA = outgoing("chosen-a"), modelsB = outgoing("chosen-b");
    t.diagnostic(`models on requests after switch: A=${modelsA.join(",")} B=${modelsB.join(",")}`);
    assert.ok(modelsA.some(m => m.includes("haiku")));
    assert.ok(modelsB.some(m => m.includes("sonnet")));
    assert.ok(requests.every(body => !body.includes("onlyAlpha") || !body.includes("onlyBravo")));
    const actions = rt.status("b").actions.map(a => a.name);
    t.diagnostic(`session operations after chat: ${actions.join(", ")}`);
    const compact = await rt.control({ session_id: "b", run_id: "compact", action: "compact" });
    assert.equal(compact.type, "finished");
    if (actions.includes("compact")) {
      assert.equal(compact.status, "completed", JSON.stringify(compact));
    } else {
      assert.equal(compact.status, "failed");
      assert.equal(compact.code, "unsupported");
      assert.ok(requests.every(body => !body.includes('"/compact"')));
    }
    await rt.release("b");
    assert.equal(rt.status("b").connected, false);
    assert.equal(rt.status("a").connected, true);
    const lost = once(child, "close");
    assert.equal(child.kill("SIGKILL"), true);
    await lost;
    assert.equal(rt.status("a").connected, false);
    assert.equal((await rt.run({ session_id: "a", run_id: "reconnect", input: "returnAlpha" })).status, "completed");
    assert.equal(rt.session("a").external_ref, ref);
    assert.ok(requests.some(body => body.includes("returnAlpha") && body.includes("onlyAlpha-9") && !body.includes("onlyBravo")));
    assert.equal(children.length, 3);
    assert.notEqual(child.pid, children[2]!.pid);
    const median = times.slice(1).sort((a, b) => a-b)[4]!;
    t.diagnostic(`10 turns on PID ${child.pid}, median of turns 2–10 ${median.toFixed(1)} ms, resumed on PID ${children[2]!.pid}`);
  } finally {
    unsubscribe("child_process", capture);
    await rt.close();
  }
  for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null);
});
