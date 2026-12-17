import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startApplication } from "../application/host.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

const command = { action: "exchange", request_id: "round-1", from: "A", to: "B", content: "23 + 19?" };

test("未显式配置的一问一答不执行，无效配对拒绝启动", async t => {
  const directory = mkdtempSync(join(tmpdir(), "no-pair-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = { directory, instances: {} };
  await assert.rejects(serveProduct({ ...options, exchangePair: ["A", "B"] }), /invalid_exchange_pair/);
  await assert.rejects(serveProduct({ ...options, exchangePair: ["A", "A"], grants: { sessions: [] } }), /invalid_exchange_pair/);
  const close = await serveProduct(options);
  try { await assert.rejects(productClient(directory).call(command), /forbidden/); }
  finally { await close(); }
});

for (const namespace of ["hubdek", "agora"] as const) test(namespace + " · SDK 和 ACP 只授权一问一答，重启不重跑", {
  timeout: 45_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "pair-"));
  // An unmarked custom directory with existing sessions predates the rename.
  const directory = namespace === "agora" ? root : join(root, ".hubdek");
  const calls: string[] = [];
  // A local model stream for the Claude SDK. No real providers or local credentials.
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return res.writeHead(404).end();
    const { messages } = JSON.parse(body);
    const last = JSON.stringify(messages.at(-1).content);
    const incoming = /message:[a-f0-9]{64}/.exec(last)?.[0];
    const start = !calls.length;
    calls.push(last);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (type: string, fields: object) =>
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    emit("message_start", { message: { id: "msg_" + calls.length, type: "message", role: "assistant",
      model: "claude-sonnet-4-6", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } });
    emit("content_block_start", { index: 0, content_block: start ?
      { type: "tool_use", name: "mcp__" + namespace + "__send", id: "tool_1", input: {} } : { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: start ?
      { type: "input_json_delta", partial_json: JSON.stringify({ to: command.to, content: command.content }) } :
      { type: "text_delta", text: incoming ?? "no_id" } });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", { delta: { stop_reason: start ? "tool_use" : "end_turn" }, usage: { output_tokens: 4 } });
    emit("message_stop", {});
    res.end();
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => { api.close(); api.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const instances = {
    sdk: { adapter: "claude-sdk" as const, model: "claude-sonnet-4-6", env: {
      HOME: directory, TMPDIR: directory, CLAUDE_CONFIG_DIR: directory, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port, ANTHROPIC_API_KEY: "example-test-only",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    } },
    peer: { adapter: "acp" as const, agent: "test", command: process.execPath,
      args: [join(import.meta.dirname, "fixtures/exchange-acp.ts")] },
  };
  const app = await startApplication({ directory, instances });
  try {
    for (const id of ["A", "B", "C"]) {
      app.open(id, id === "A" ? "sdk" : "peer", directory);
      await app.configure(id, { join_communication: true });
    }
    await app.send("A", { to: "B", content: command.content });
  } finally { await app.close(); }
  const options = { directory, instances, exchangePair: ["A", "B"], grants: {
    sessions: [{ session_id: "A", enabled: ["send"] }, { session_id: "B", enabled: ["reply"] }],
  } };
  const { call } = productClient(directory);
  const startPair = async () => {
    for (const session_id of ["A", "B"]) await call({ action: "start", session_id });
  };
  const close = await serveProduct(options);
  try {
    await assert.rejects(call(command), /offline/);
    await assert.rejects(call({ ...command, to: "C" }), /forbidden/);
    await assert.rejects(call({ ...command, from: "B", to: "A" }), /forbidden/);
    await startPair();
    assert.equal(calls.length, 0);
    const results = await Promise.allSettled([call(command), call(command)]);
    const success = results.find(r => r.status === "fulfilled");
    assert.ok(success, String(results.find(r => r.status === "rejected")?.reason));
    assert.match(String(results.find(r => r.status === "rejected")?.reason), /session_busy/);
    const { question, reply, confirmed } = success.value;
    t.diagnostic(JSON.stringify({ question, reply, confirmed }));
    assert.deepEqual([question.seq, question.from, question.to, question.reply_to, question.content],
      [2, "A", "B", null, command.content]);
    assert.deepEqual([reply.seq, reply.from, reply.to, reply.reply_to, reply.content],
      [3, "B", "A", question.id, "42"]);
    assert.equal(confirmed, true);
    assert.ok(calls[0].includes(namespace + " 的 send"));
    assert.match(calls[1], /stored/);
    assert.ok(calls[2].includes(reply.id));
    await assert.rejects(call(command), /exchange_duplicate/);
    await assert.rejects(call({ ...command, content: "different" }), /run_conflict/);
    assert.deepEqual((await call({ action: "recent" })).conversations, []);
    for (const { contact_id } of (await call({ action: "contacts" })).contacts) {
      assert.deepEqual((await call({ action: "history", target: { contact_id } })).messages, []);
    }
  } finally { await close(); }
  const reopened = await serveProduct(options);
  try {
    await startPair();
    await assert.rejects(call(command), /exchange_duplicate/);
    assert.deepEqual((await call({ action: "recent" })).conversations, []);
  } finally { await reopened(); }
  assert.equal(calls.length, 3);
  const db = new DatabaseSync(join(directory, "messages.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS count FROM messages").get()!.count, 3); }
  finally { db.close(); }
  const runtime = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try {
    const runs = runtime.prepare("SELECT session_id FROM runs ORDER BY rowid").all();
    assert.deepEqual(runs.map(row => row.session_id), ["A", "B", "A"]);
  } finally { runtime.close(); }
});
