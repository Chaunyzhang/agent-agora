import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { allowList } from "../allow-list.ts";
import { startGateway } from "../gateway-server.ts";
import { startCommunication } from "../agent/communication.ts";
import { previews } from "../agent/gateway-client.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { launchHost } from "./daemon-fixture.ts";

const local = { timeout: 20_000 };
const profile = { adapter: "acp", agent: "peer", command: process.execPath,
  args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] };

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-tx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("合并预览首片即时、替换覆盖旧文、收尾仅一次，零间隔保留原始片段", () => {
  const output: string[] = [];
  const buffered = previews(e => output.push(e.mode + " " + e.text));
  const base = { type: "output", run_id: "r", session_id: "s", mode: "append" } as const;
  const chunk = { ...base, text: "片段" };
  buffered.push(chunk);
  for (let n = 0; n < 1000; n++) buffered.push(chunk);
  assert.deepEqual(output, ["append 片段"]);
  buffered.push({ ...base, mode: "replace", text: "新" });
  buffered.push(chunk);
  buffered.flush();
  buffered.flush();
  assert.deepEqual(output, ["append 片段", "replace 新片段"]);
  assert.equal(chunk.text, "片段");
  const raw = previews(e => output.push(e.text), 0);
  raw.push(chunk);
  raw.push(chunk);
  assert.equal(output.length, 4);
});

async function pair(dir: string, url: string) {
  const runtime = new AgentRuntime(join(dir, "runs"), new Map([["p", {
    adapter: "test", agent: "test", capabilities: {}, async execute() { throw new Error("no_turn"); },
  }]]));
  const chat = await startCommunication(url);
  for (const id of ["A", "B"]) runtime.open(id, "p", dir);
  return {
    a: chat.join(runtime, "A", { token: "a" }), b: chat.join(runtime, "B", { token: "b" }),
    async close() { await chat.close(); await runtime.close(); },
  };
}

test("并发请求按凭证只握手一次，回执正确分流，撤权即时生效", local, async t => {
  const dir = temp(t);
  const entries = new Map(["A", "B"].map(from => [from.toLowerCase(), { from, read: [from], write: ["A", "B"] }]));
  const auth = allowList(entries);
  let opens = 0;
  const gw = await startGateway({ database: join(dir, "messages"), authenticate: req => { opens++; return auth(req); } });
  const chat = await pair(dir, gw.url);
  try {
    const sent = await Promise.all(Array.from({ length: 40 }, (_, n) => chat.a.send({ to: "B", content: String(n) })));
    assert.equal(opens, 1);
    await Promise.all(sent.map(async ({ id }, n) => {
      assert.equal((await chat.b.read(id)).content, String(n));
      assert.equal((await chat.b.send({ to: "A", content: "ok", reply_to: id })).from, "B");
    }));
    assert.equal(opens, 2);
    entries.delete("a");
    await assert.rejects(chat.a.send({ to: "B", content: "no" }), /forbidden/);
    await chat.b.leave();
    await assert.rejects(chat.b.read(sent[0].id), /left/);
  } finally { await chat.close(); await gw.close(); }
});

test("写入回执前断线不自动重发，调用方用原编号补交，后续读写自动重连", local, async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ids: string[] = [];
  server.on("connection", ws => ws.on("message", data => {
    const message = JSON.parse(data.toString());
    ids.push(message.id);
    if (ids.length === 1) return ws.terminate();
    ws.send(JSON.stringify({ type: "stored", requestId: message.requestId, message }));
  }));
  const chat = await pair(temp(t), "ws://127.0.0.1:" + address.port);
  try {
    const packet = { to: "B", content: "retry", request_id: "same" };
    await assert.rejects(chat.a.send(packet), /unconfirmed/);
    assert.equal(ids.length, 1);
    const sent = await chat.a.send(packet);
    assert.deepEqual(ids, [sent.id, sent.id]);
  } finally { await chat.close(); server.close(); }
});

test("游标异步落盘按序等待，写失败不公布进度，关闭等待最后一次写入", local, async t => {
  const dir = temp(t), file = join(dir, "cursor");
  const gw = await startGateway({ database: join(dir, "messages"), authenticate: req => ({
    from: req.headers.authorization === "Bearer a" ? "A" : "B", allow: () => true,
  }) });
  const chat = await pair(dir, gw.url);
  try {
    const first = await chat.a.send({ to: "B", content: "one" });
    const last = await chat.a.send({ to: "B", content: "two" });
    const failed = await chat.b.listen({ cursorFile: file, onMessage() { mkdirSync(file); } });
    assert.equal(await failed.done, "cursor_failed");
    assert.equal(failed.cursor, undefined);
    assert.ok(!readdirSync(dir).some(name => name.startsWith("cursor.")));
    rmSync(file, { recursive: true });
    const read = Promise.withResolvers<void>();
    const inbox = await chat.b.listen({ cursorFile: file, onMessage(letter) {
      if (letter.id === last.id) {
        assert.equal(JSON.parse(readFileSync(file, "utf8")).id, first.id);
        read.resolve();
      }
    } });
    await read.promise;
    await inbox.close();
    assert.equal(JSON.parse(readFileSync(file, "utf8")).id, last.id);
  } finally { await chat.close(); await gw.close(); }
});

test("独立客户端边收边查、跨会话拒查、取消截断、非流式请求及重启后查回执", local, async t => {
  const dir = temp(t);
  const ids = { session_id: "A", run_id: "turn" };
  let host = await launchHost(dir, { p: profile });
  try {
    for (const id of ["A", "B"]) await host.post("open", { session_id: id, instance_id: "p", cwd: dir });
    await host.post("start", { session_id: "A" });
    await assert.rejects(host.post("inspect", ids), /run_missing/);
    const req = request({ socketPath: join(dir, "app.sock"), method: "POST", agent: false });
    const response = once(req, "response");
    req.end(JSON.stringify({ ...ids, action: "run", stream: true, input: "stop" }));
    const [res] = await response;
    assert.equal(res.headers["content-type"], "application/x-ndjson");
    const frames = createInterface({ input: res })[Symbol.asyncIterator]();
    async function next() {
      const frame = await frames.next();
      assert.ok(!frame.done);
      return JSON.parse(frame.value);
    }
    const first = await next();
    assert.deepEqual(first, { ...ids, type: "output", mode: "append", text: "partial" });
    const receipt = await host.post("inspect", ids);
    assert.equal(receipt.status, "running");
    assert.equal(receipt.released_at, null);
    assert.equal((await host.post("list")).find(s => s.session_id === "A")?.state, "running");
    await assert.rejects(host.post("inspect", { ...ids, session_id: "B" }), /run_missing/);
    assert.equal((await host.post("cancel", ids)).requested, true);
    assert.deepEqual(await next(), { ...ids, type: "finished", status: "cancelled", text: "partial" });
    assert.ok((await frames.next()).done);
    const stopped = await host.post("inspect", ids);
    assert.ok(stopped.released_at);
    assert.equal(stopped.status, "cancelled");
    assert.ok(!("text" in stopped || "input_hash" in stopped));
    assert.equal((await host.post("run", { ...ids, input: "stop" })).type, "duplicate");
    const reply = await host.post("run", { ...ids, run_id: "next", input: "old" });
    assert.equal(reply.type, "finished");
    assert.equal(reply.text, "old");
    await host.stop();
    host = await launchHost(dir, { p: profile });
    assert.deepEqual(await host.post("inspect", ids), stopped);
  } finally { await host.stop(); }
});
