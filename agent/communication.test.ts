import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { allowList } from "../allow-list.ts";
import { startGateway } from "../gateway-server.ts";
import { acp } from "./adapters/acp.ts";
import { startCommunication } from "./communication.ts";
import { connectTools } from "./contact.ts";
import { connectGateway } from "./gateway-client.ts";
import type { Letter } from "./inbox.ts";
import { AgentRuntime } from "./runtime.ts";

const local = { timeout: 10_000 };
const peer = join(import.meta.dirname, "fixtures", "acp-peer.ts");

async function setup(t: TestContext, addresses?: ReadonlySet<string>) {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-contact-"));
  const cursorFile = join(dir, "inbox");
  const entries = new Map(["A", "B", "C"].map(from => [
    "access-" + from, { from, read: [from], write: ["A", "B", "C"] },
  ]));
  const database = join(dir, "messages");
  const gateway = await startGateway({ database, authenticate: allowList(entries) });
  const chat = await startCommunication(gateway.url, addresses);
  const adapter = acp({ agent: "peer", command: process.execPath, args: [peer, "normal"] });
  const rt = new AgentRuntime(join(dir, "runs"), new Map([["one", adapter]]));
  for (const id of ["A", "B", "C", "unlisted"]) rt.open(id, "one", dir);
  const a = chat.join(rt, "A", { token: "access-A" });
  const b = chat.join(rt, "B", { token: "access-B", title: "支付" });
  const c = chat.join(rt, "C", { token: "access-C", targets: ["A"], title: "登录" });
  t.after(async () => {
    await chat.close();
    await rt.close();
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { chat, rt, a, b, c, entries, gateway, database, cursorFile };
}

test("发现只列已加入的其他会话，同品牌按地址和标题区分，状态跟随运行时", local, async t => {
  const { chat, rt, a, b, c } = await setup(t);
  assert.deepEqual(a.list().sessions.map(s => [s.address, s.title, s.state]), [
    ["B", "支付", "offline"], ["C", "登录", "offline"],
  ]);
  assert.deepEqual(c.list().sessions.map(s => s.address), ["A"]);
  await assert.rejects(c.send({ to: "B", content: "hidden" }), /target_unavailable/);
  assert.throws(() => chat.join(rt, "B", { token: "other" }), /already_joined/);
  assert.throws(() => chat.join(rt, "missing", { token: "other" }), /session_missing/);
  await rt.start("B");
  assert.equal(a.list().sessions[0].state, "idle");
  assert.doesNotMatch(JSON.stringify(a.list()), /access-|instance|cwd|external_ref|test-session/);
  await b.leave();
  await assert.rejects(a.send({ to: "B", content: "gone" }), /target_unavailable/);
  await assert.rejects(connectTools(b.mcp), /connection_failed/);
  await assert.rejects(b.send({ to: "C", content: "stale" }), /left/);
});

test("官方 MCP 客户端发现工具，绑定发件方，拒绝伪造、越权与同号异文", local, async t => {
  const { a, b, entries } = await setup(t);
  const client = await connectTools(a.mcp);
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ["discover", "send", "reply"]);
  const list = await client.callTool({ name: "discover", arguments: {} });
  assert.deepEqual(list.structuredContent, {
    self: "A", next: null,
    sessions: a.list().sessions.map(({ address, agent, title }) => ({ address, agent, title })),
  });
  const send = async (args: object) =>
    CallToolResultSchema.parse(await client.callTool({ name: "send", arguments: { ...args } }));
  const input = { to: "B", content: "hello", request_id: "once" };
  assert.equal((await send({ ...input, from: "C" })).isError, true);
  const sent = await send(input);
  assert.equal(sent.structuredContent?.status, "stored");
  assert.equal(sent.structuredContent?.from, "A");
  assert.deepEqual((await send(input)).structuredContent, sent.structuredContent);
  assert.match(JSON.stringify(await send({ ...input, content: "changed" })), /id_conflict/);
  assert.notEqual((await b.send({ ...input, to: "A" })).id, sent.structuredContent?.id);
  entries.get("access-A")!.write = [];
  const denied = await send(input);
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /forbidden/);
  assert.doesNotMatch(JSON.stringify(denied), /access-A/);
});

test("正式消息实时推送，流式片段不触发，显式执行一次，输出不自动回发", local, async t => {
  const { a, b, rt, gateway } = await setup(t);
  const received = Promise.withResolvers<Letter>();
  let calls = 0;
  const inbox = await b.listen({ async onMessage(letter, run) {
    calls++;
    try {
      const outcome = await run();
      assert.equal(outcome.type, "finished");
      assert.equal(outcome.status, "completed");
      assert.equal(outcome.session_id, "B");
      assert.deepEqual(JSON.parse(outcome.text), {
        id: letter.id, from: "A", content: "/help 是什么意思", reply_to: null,
      });
      assert.equal((await run()).type, "duplicate");
      received.resolve(letter);
    } catch (error) { received.reject(error); throw error; }
  } });
  assert.equal(a.list().sessions[0].receiving, true);
  assert.equal(rt.status("B").connected, false);
  await assert.rejects(b.listen({ onMessage() {} }), /already_listening/);
  const sender = await connectGateway({ url: gateway.url, token: "access-A" });
  try { for (let n = 0; n < 1000; n++) sender.publish("B", n); }
  finally { sender.close(); }
  const sent = await a.send({ to: "B", content: "/help 是什么意思" });
  const letter = await received.promise;
  assert.equal(letter.id, sent.id);
  assert.equal(letter.replay, false);
  assert.equal(await inbox.close(), "closed");
  assert.equal(calls, 1);
  assert.equal(inbox.cursor?.id, sent.id);
  assert.equal(a.list().sessions[0].receiving, false);
  const next = await b.send({ to: "A", content: "explicit", reply_to: sent.id });
  const reply = Promise.withResolvers<Letter>();
  const back = await a.listen({ onMessage(msg) { reply.resolve(msg); } });
  assert.equal((await reply.promise).id, next.id);
  assert.equal((await reply.promise).seq, 2);
  assert.equal((await reply.promise).reply_to, sent.id);
  assert.equal(rt.status("A").connected, false);
  await back.close();
});

test("磁盘游标按处理结果推进，掉线补收、失败重放和重新订阅去重", local, async t => {
  const { a, b, rt, cursorFile } = await setup(t);
  const first = await a.send({ to: "B", content: "first" });
  const read = Promise.withResolvers<void>();
  const inbox = await b.listen({ cursorFile, onMessage(letter) {
    assert.equal(letter.replay, true);
    read.resolve();
  } });
  await read.promise;
  await inbox.close();
  assert.equal(JSON.parse(readFileSync(cursorFile, "utf8")).id, first.id);
  const second = await a.send({ to: "B", content: "second" });
  const failed = await b.listen({ cursorFile, async onMessage(letter, run) {
    assert.equal(letter.id, second.id);
    await run();
    throw new Error("application unavailable");
  } });
  assert.equal(await failed.done, "receive_failed");
  assert.equal(JSON.parse(readFileSync(cursorFile, "utf8")).id, first.id);
  const again = Promise.withResolvers<string>();
  const next = await b.listen({ cursorFile, async onMessage(letter, run) {
    const outcome = await run();
    again.resolve(letter.content + ":" + outcome.type);
  } });
  assert.equal(await again.promise, "second:duplicate");
  await next.close();
  assert.equal(rt.status("B").state, "idle");
  writeFileSync(cursorFile, JSON.stringify({ to: "B", seq: 2, id: "mismatch" }));
  await assert.rejects(b.listen({ cursorFile, onMessage() {} }), /invalid_cursor/);
});

test("并发到达时逐条交付，先补收再实时，网关掉线明确结束", local, async t => {
  const { a, b, gateway } = await setup(t);
  await Promise.all(Array.from({ length: 25 }, (_, n) => a.send({ to: "B", content: String(n) })));
  const barrier = Promise.withResolvers<void>(), all = Promise.withResolvers<void>();
  const letters: Letter[] = [];
  const inbox = await b.listen({ async onMessage(letter) {
    letters.push(letter);
    if (letters.length === 1) await barrier.promise;
    if (letters.length === 26) all.resolve();
  } });
  await a.send({ to: "B", content: "live" });
  assert.equal(letters.length, 1);
  barrier.resolve();
  await all.promise;
  assert.deepEqual(letters.map(m => m.seq), Array.from({ length: 26 }, (_, i) => i + 1));
  assert.ok(letters.slice(0, 25).every(m => m.replay));
  assert.equal(letters[25].replay, false);
  await gateway.close();
  assert.equal(await inbox.done, "gateway_closed");
  await assert.rejects(a.send({ to: "B", content: "lost" }), /gateway_unavailable/);
});

test("批量发送遇到网关不可用立即停止，重启后从原位置按原请求号续传", local, async t => {
  const { a, b, gateway, database, entries } = await setup(t);
  const items = Array.from({ length: 5 }, (_, i) => ({
    action: "send", input: { to: "B", content: "消息-" + i },
  }));
  const batch = (start: number) => promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "contact.ts"), "batch",
    JSON.stringify({ batch_id: "gateway-down", items, start, details: true }),
  ], { env: { HUBDEK_MCP_URL: a.mcp.url, HUBDEK_MCP_TOKEN: a.mcp.token } });
  await gateway.close();
  async function interrupted(start: number) {
    const error = await batch(start).then(() => assert.fail("expected failed batch"),
      (error: { code: number; stdout: string }) => error);
    assert.equal(error.code, 1);
    const result = JSON.parse(error.stdout);
    assert.equal(result.stored, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].index, start);
    assert.equal(result.failures[0].code, "gateway_unavailable");
    assert.equal(result.resume_from, start);
    return result;
  }
  const stopped = await interrupted(0);
  const later = await interrupted(2);
  const restored = await startGateway({ database, authenticate: allowList(entries),
    port: Number(new URL(gateway.url).port) });
  try {
    const done = JSON.parse((await batch(stopped.resume_from)).stdout);
    assert.equal(done.stored, items.length);
    assert.equal(done.resume_from, null);
    for (const failed of [stopped, later]) {
      const receipt = done.results[failed.resume_from];
      assert.ok(receipt.request_id);
      assert.equal(receipt.request_id, failed.failures[0].request_id);
      assert.equal((await b.read(receipt.id)).content, items[failed.resume_from].input.content);
    }
    t.diagnostic("gateway down: 1 failure, resume_from 0 or 2; restored: " + done.stored + " stored");
  } finally { await restored.close(); }
});

test("ACP 创建和恢复均按会话传入工具，未协商 HTTP 时拒绝", local, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-acp-mcp-"));
  const base = { agent: "peer", command: process.execPath, args: [peer, "mcp"] };
  const rt = new AgentRuntime(join(dir, "runs"), new Map([
    ["ok", acp({ ...base, mcpServers: s => [{ name: s.session_id, command: process.execPath, args: [], env: [] }] })],
    ["unsupported", acp({ ...base, mcpServers: [{ type: "http", name: "a", url: "http://127.0.0.1", headers: [] }] })],
  ]));
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true }); });
  rt.open("alpha", "ok", dir);
  for (const run_id of ["open", "resume"]) {
    const output = await rt.run({ session_id: "alpha", run_id, input: "tools" });
    assert.equal(output.type, "finished");
    assert.equal(output.text, '["alpha"]');
    await rt.release("alpha");
  }
  for (const [input, expected] of [["approve-known", "once"], ["approve-unknown", "deny"]]) {
    const output = await rt.run({ session_id: "alpha", run_id: input, input }, {
      approve: async req => req.tool === "hubdek: send" &&
        (req.input as { arguments: { to: string } }).arguments.to === "B",
    });
    assert.equal(output.type, "finished");
    assert.equal(output.text, expected);
  }
  rt.open("beta", "unsupported", dir);
  await assert.rejects(rt.start("beta"), /unsupported/);
});

test("命令行发现和发送只写 JSON，失效凭证返回非零退出码", local, async t => {
  const { a } = await setup(t);
  const call = (name: string, args: object, token: string = a.mcp.token) => promisify(execFile)(
    process.execPath, [join(import.meta.dirname, "contact.ts"), name, JSON.stringify(args)],
    { env: { HUBDEK_MCP_URL: a.mcp.url, HUBDEK_MCP_TOKEN: token } },
  );
  const sessions = JSON.parse((await call("discover", {})).stdout);
  assert.equal(sessions.self, "A");
  const sent = JSON.parse((await call("send", { to: "B", content: "msg" })).stdout);
  assert.equal(sent.status, "stored");
  await assert.rejects(call("discover", {}, "wrong"), { code: 1 });
});

test("凭证错配拒绝写入，目标离开后旧凭证不能访问重新加入的会话", local, async t => {
  const { a, b, chat, rt } = await setup(t);
  const old = await connectTools(b.mcp);
  t.after(() => old.close());
  await b.leave();
  const mismatch = chat.join(rt, "B", { token: "access-C" });
  await assert.rejects(mismatch.send({ to: "A", content: "incorrect sender" }), /forbidden/);
  await assert.rejects(mismatch.listen({ onMessage() {} }), /forbidden/);
  await mismatch.leave();
  const replacement = chat.join(rt, "B", { token: "access-B" });
  assert.notEqual(replacement.mcp.token, b.mcp.token);
  await assert.rejects(old.callTool({ name: "discover", arguments: {} }));
  const got = Promise.withResolvers<Letter>();
  const inbox = await a.listen({ onMessage(letter) { got.resolve(letter); } });
  await replacement.send({ to: "A", content: "correct" });
  assert.equal((await got.promise).seq, 1);
  await inbox.close();
});

test("MCP 发现独立地址并分页，不伪造会话或扩大已有目标限制", local, async t => {
  const addresses = Array.from({ length: 49 }, (_, i) => "box-" + i);
  const { a, c, entries } = await setup(t, new Set(addresses));
  entries.get("access-A")!.write.push("box-48");
  const client = await connectTools(a.mcp);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const first = await call("discover", {});
  assert.deepEqual(first.structuredContent?.addresses, addresses.slice(0, 48));
  assert.equal(first.structuredContent?.next, 50);
  const last = await call("discover", { offset: 50 });
  assert.deepEqual(last.structuredContent, { self: "A", sessions: [], addresses: ["box-48"], next: null });
  const sent = await call("send", { to: "box-48", content: "test" });
  assert.equal(sent.structuredContent?.status, "stored");
  assert.equal(c.list().addresses, undefined);
  await assert.rejects(c.send({ to: "box-48", content: "denied" }), /target_unavailable/);
});
