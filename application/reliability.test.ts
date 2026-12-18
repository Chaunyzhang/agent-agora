import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer, type VerifyClientCallbackAsync } from "ws";
import { childEnvironment } from "../agent/adapters/environment.ts";
import { startCommunication } from "../agent/communication.ts";
import type { Hooks, Run } from "../agent/contract.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { SessionStore } from "../agent/session-store.ts";
import { serve } from "./api.ts";

const local = { timeout: 25_000 };
const temp = () => mkdtempSync(join(tmpdir(), "hubdek-rel-"));

// Control just the remote peer. Use real TCP sockets, application membership and disk stores.
async function member(t: TestContext, verifyClient?: VerifyClientCallbackAsync) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const dir = temp();
  const rt = new AgentRuntime(join(dir, "runs"), new Map([["p", {
    adapter: "test", agent: "test", capabilities: {}, async execute() { throw new Error("unexpected_turn"); },
  }]]));
  rt.open("A", "p", dir);
  const chat = await startCommunication("ws://127.0.0.1:" + address.port, new Set(["B"]));
  t.after(async () => {
    for (const client of server.clients) client.terminate();
    await chat.close();
    await rt.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { server, a: chat.join(rt, "A", { token: "local" }) };
}

test("请求超时后淘汰仍显示 OPEN 的连接，不自动重发，下一请求重新握手", local, async t => {
  const { server, a } = await member(t);
  const seen: string[] = [];
  const held = Promise.withResolvers<() => void>();
  let connections = 0;
  server.on("connection", ws => {
    const number = ++connections;
    ws.on("message", data => {
      const message = JSON.parse(data.toString());
      if (message.type === "read") {
        held.resolve(() => ws.send(JSON.stringify({ type: "history", requestId: message.requestId,
          messages: [{ id: message.id, from: "B", to: "A", content: "earlier" }] })));
        return;
      }
      seen.push(message.id);
      if (seen.length === 1) return; // Keep the socket open, withhold only the first receipt.
      t.diagnostic("next request on connection " + number + ", send frames received " + seen.length);
      ws.send(JSON.stringify({ type: "stored", requestId: message.requestId, message }));
    });
  });
  const packet = { to: "B", content: "one", request_id: "retry" };
  const timeout = assert.rejects(a.send(packet), /unconfirmed/);
  await delay(1500); // The concurrent read has a later deadline on the same socket.
  const read = a.read("old").then(m => m.content, error => error.message);
  const acknowledge = await held.promise;
  assert.equal(connections, 1);
  await timeout;
  assert.equal(seen.length, 1);
  const result = await a.send(packet);
  assert.deepEqual(seen, [result.id, result.id]);
  assert.equal(connections, 2);
  let left = false;
  const exit = a.leave().then(() => { left = true; });
  await delay(50);
  const premature = left;
  acknowledge();
  assert.equal(await read, "earlier");
  await exit;
  t.diagnostic("leave returned before old read = " + premature);
  assert.equal(premature, false);
});

test("退出时不再收件，但已发送的请求仍能取得迟到的正式回执", local, async t => {
  const { server, a } = await member(t);
  const received = Promise.withResolvers<() => void>();
  server.on("connection", ws => ws.on("message", raw => {
    const message = JSON.parse(raw.toString());
    received.resolve(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stored", requestId: message.requestId, message }));
    });
  }));
  const pending = a.send({ to: "B", content: "one" }).then(r => r.status, e => e.message);
  const acknowledge = await received.promise;
  const exit = a.leave();
  await assert.rejects(a.send({ to: "B", content: "two" }), /left/);
  await delay(50);
  acknowledge();
  const outcome = await pending;
  await exit;
  t.diagnostic("ack during leave = " + outcome);
  assert.equal(outcome, "stored");
});

test("发件握手悬挂时退出，收件立即关闭，迟到来信不误报回调失败", local, async t => {
  let connections = 0;
  const held = Promise.withResolvers<() => void>();
  const { server, a } = await member(t, (_info, accept) => {
    if (++connections === 1) accept(true);
    else held.resolve(() => accept(true));
  });
  const reader = Promise.withResolvers<WebSocket>();
  server.on("connection", ws => ws.once("message", () => {
    reader.resolve(ws);
    ws.send(JSON.stringify({ type: "subscribed", to: "A" }));
  }));
  let calls = 0;
  const inbox = await a.listen({ onMessage() { calls++; } });
  const ws = await reader.promise;
  const sent = a.send({ to: "B", content: "pending" }).catch(e => e.message);
  const release = await held.promise;
  const exit = a.leave();
  ws.send(JSON.stringify({ type: "message", message: { seq: 1, id: "late", from: "B", to: "A", content: "late" } }));
  const reason = await inbox.done;
  release();
  await exit;
  t.diagnostic("inbox.done = " + reason);
  assert.equal(calls, 0);
  assert.equal(reason, "closed");
  assert.equal(await sent, "left");
});

async function application(t: TestContext) {
  const dir = temp();
  const finish = await serve({ directory: dir, instances: { local: {
    adapter: "acp", agent: "peer", command: process.execPath,
    args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"],
  } } });
  t.after(async () => { await finish(); rmSync(dir, { recursive: true, force: true }); });
  const socketPath = join(dir, "app.sock");
  async function post(body: object) {
    const req = request({ socketPath, method: "POST", agent: false });
    const incoming = once(req, "response");
    req.end(JSON.stringify({ session_id: "A", ...body }));
    const [res] = await incoming;
    assert.equal(res.statusCode, 200);
    return res;
  }
  for (const command of [{ action: "open", instance_id: "local", cwd: dir }, { action: "start" }]) {
    const res = await post(command);
    res.resume();
    await once(res, "end");
  }
  return { dir, post };
}

for (const single of [true, false]) {
  test(single ? "单条预览超过 1 MiB 时仍返回完整终态" : "慢客户端积压超限时抑制预览，仍返回完整终态", local, async t => {
    const { post } = await application(t);
    const chunk = "文".repeat(single ? 400_000 : 32_000);
    const count = single ? 1 : 40;
    // The provider emits a burst much larger than the local preview budget.
    t.mock.method(AgentRuntime.prototype, "run", async ({ session_id, run_id }: Run, hooks: Hooks) => {
      const ids = { session_id, run_id };
      for (let i = 0; i < count; i++) hooks.onEvent?.({ ...ids, type: "output", mode: "append", text: chunk });
      hooks.onEvent?.({ ...ids, type: "output", mode: "append", text: "tail" });
      return { ...ids, type: "finished", status: "completed", text: chunk.repeat(count) + "tail" };
    });
    const res = await post({ action: "run", input: "large", stream: true, preview_interval_ms: 0, run_id: "large" });
    if (!single) await delay(80);
    res.setEncoding("utf8");
    let raw = "";
    for await (const data of res) raw += data;
    const frames = raw.trimEnd().split("\n").map(line => JSON.parse(line));
    const result = frames.pop();
    assert.equal(result.type, "finished");
    assert.equal(result.status, "completed");
    assert.ok(result.text === chunk.repeat(count) + "tail");
    assert.ok(frames.length < count && frames.every(e => e.type === "output" && e.text === chunk));
    t.diagnostic("previews=" + frames.length + ", final bytes=" + Buffer.byteLength(result.text));
  });
}

function cli(dir: string, id: string) {
  return promisify(execFile)(process.execPath, [join(import.meta.dirname, "api.ts"), "run",
    JSON.stringify({ session_id: "A", run_id: id, input: "中文输出", stream: true })],
    { env: childEnvironment({ HUBDEK_HOME: dir }) });
}

test("CLI 原样传出跨数据块的中文、U+2028 和 U+2029，预览和终态都完整", local, async t => {
  const { dir } = await application(t);
  const text = "甲\u2028" + "文".repeat(50_000) + "\u2029乙";
  t.mock.method(AgentRuntime.prototype, "run", async ({ session_id, run_id }: Run, hooks: Hooks) => {
    const ids = { session_id, run_id };
    hooks.onEvent?.({ ...ids, type: "output", mode: "append", text });
    return { ...ids, type: "finished", status: "completed", text };
  });
  const { code, stdout } = await cli(dir, "unicode").then(({ stdout }) => ({ code: 0, stdout }),
    (error: { code: number; stdout: string }) => error);
  t.diagnostic("CLI exit=" + code + ", stdout bytes=" + Buffer.byteLength(stdout));
  assert.equal(code, 0);
  const frames = stdout.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(frames.map(f => f.type), ["output", "finished"]);
  assert.ok(frames.every(f => f.text === text));
});

test("CLI 在 HTTP 200 的预览后遇到回执写入错误，保留错误帧并以非零退出", local, async t => {
  const { dir } = await application(t);
  const normal = await cli(dir, "normal");
  assert.equal(JSON.parse(normal.stdout.trimEnd().split("\n").at(-1)!).type, "finished");
  const duplicate = await cli(dir, "normal");
  assert.equal(JSON.parse(duplicate.stdout).type, "duplicate");
  t.mock.method(SessionStore.prototype, "finish", () => { throw new Error("receipt_write_failed"); });
  const failed = await cli(dir, "fault").then(({ stdout }) => ({ code: 0, stdout }),
    (error: { code: number; stdout: string }) => error);
  const frames = failed.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(frames[0].type, "output");
  assert.equal(frames[0].text, "中文输出");
  assert.deepEqual(frames.at(-1), { type: "error", error: "receipt_write_failed" });
  t.diagnostic("output -> error, CLI exit=" + failed.code);
  assert.equal(failed.code, 1);
});
