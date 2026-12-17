// Explicit real-model test. No user workspace, tools or command execution requested.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startApplication } from "../application/host.ts";
import { serveProduct } from "./server.ts";
import { productClient } from "./client.mjs";

const instances = {
  codex: { adapter: "acp" as const, agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
    env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
      CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
      ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}) } },
  claude: { adapter: "claude-sdk" as const, env: {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  } },
};

for (const brand of ["codex", "claude"]) test(brand + " · 产品接口聊天、断线补收、重复请求与重启续聊", {
  timeout: 300_000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "chat-live-"));
  const cwd = join(directory, "empty");
  mkdirSync(cwd);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const session_id = randomUUID(), code = randomUUID().slice(0, 8);
  const options = { directory, instances, runTimeoutMs: 100_000,
    grants: { sessions: [] }, replySessions: [session_id] };
  const existing = await startApplication({ directory, instances });
  try {
    existing.open(session_id, brand, cwd);
    await existing.configure(session_id, { title: brand + " 01", join_communication: true });
  } finally { await existing.close(); }

  const started = performance.now();
  const log = (line: string) => t.diagnostic(brand + " " + Math.round(performance.now() - started) + "ms " + line);
  const { call, events } = productClient(directory);
  let close = await serveProduct(options);
  t.after(() => close());
  const [contact] = (await call({ action: "contacts" })).contacts;
  const target = { contact_id: contact.contact_id };
  log("agent communication tools disabled; product reply allowed for this session only");
  const history = () => call({ action: "history", target });
  assert.equal((await history()).messages.length, 0);
  async function power(action: "start" | "stop") {
    const row = await call({ action, session_id });
    assert.equal(row.can_send, action === "start");
    assert.equal(row.connected, row.can_send);
    log(action + " connected=" + row.connected + " joined=" + row.joined + " receiving=" + row.receiving);
  }
  await power("start");
  assert.equal((await call({ action: "recent" })).conversations.length, 0);
  const first = { action: "send", request_id: randomUUID(), target,
    content: "你好，记住校验码 " + code + "。不要调用工具，只回复「你好 " + code + "」，不含引号。" };
  let cursor = "";
  for await (const e of events({ signal: AbortSignal.timeout(5000) })) {
    if (e.type === "ready") { cursor = e.cursor; break; }
  }
  assert.ok(cursor);
  const [a, b] = await Promise.all([call(first), call(first)]);
  assert.equal(a.stored, true);
  assert.equal(a.message_id, b.message_id);
  log("2 concurrent sends -> seq=" + a.seq + " same id; no window attached");
  let replayed = 0;
  for await (const e of events({ after: cursor, signal: AbortSignal.timeout(110_000) })) {
    assert.notEqual(e.type, "reset");
    if (e.cursor) cursor = e.cursor;
    if (e.type === "message" && e.message.id === a.message_id) replayed++;
    if (e.type === "turn" && e.turn.error) assert.fail(e.turn.status + " " + e.turn.error);
    if (e.type === "turn" && e.turn.status === "running") break;
  }
  assert.equal(replayed, 1);
  log("replay recovered original exactly once; disconnect during running");
  // Drop the client entirely. Graceful background shutdown must finish the owned turn.
  await close();
  close = await serveProduct(options);
  const old = await call(first);
  assert.equal(old.status, "replied", old.error ?? old.status);
  const prev = (await history()).messages;
  assert.equal(prev.length, 2);
  assert.equal(prev[1].reply_to, a.message_id);
  assert.ok(prev[1].content.includes(code), prev[1].content);
  log("reopened 2 messages; same request after restart -> " + old.status + "; reply=" + prev[1].content);
  for await (const e of events({ after: cursor, signal: AbortSignal.timeout(5000) })) {
    assert.equal(e.type, "reset");
    break;
  }
  await power("start");
  await power("stop");
  await power("start");
  const second = { action: "send", request_id: randomUUID(), target,
    content: "不要调用工具。上条消息让我记住的校验码是什么？只回复校验码。" };
  let previews = 0, done = false, recovered = 0;
  const signal = AbortSignal.timeout(110_000);
  for await (const e of events({ signal })) {
    if (e.cursor) cursor = e.cursor;
    if (e.type === "ready") assert.equal((await call(second)).stored, true);
    if (e.type === "turn" && e.turn.error) assert.fail(e.turn.status + " " + e.turn.error);
    if (e.type === "preview") { previews++; break; }
    if (e.type === "turn" && e.turn.status === "replied") assert.fail("no real preview");
  }
  log("client detached at first preview, resuming from the last durable event");
  for await (const e of events({ after: cursor, signal })) {
    assert.notEqual(e.type, "reset");
    if (e.type === "preview") previews++;
    if (e.type === "message" && !e.message.mine) recovered++;
    if (e.type === "turn" && e.turn.error) assert.fail(e.turn.status + " " + e.turn.error);
    if (e.type === "turn" && e.turn.status === "replied") done = true;
    if (done && e.type === "contact" && e.contact.can_send) break;
  }
  assert.ok(done && previews > 0);
  assert.equal(recovered, 1);
  const all = (await history()).messages;
  assert.equal(all.length, 4);
  assert.equal(all[3].reply_to, all[2].id);
  assert.ok(all[3].content.includes(code), all[3].content);
  log("recall=" + all[3].content + " previews=" + previews + " recovered=1 messages=4 reply_to=2/2");
  await power("stop");
  await close();
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT status FROM runs").all();
    assert.deepEqual(rows.map(r => r.status), ["completed", "completed"]);
    log("disk audit: 2 completed runs, 0 extra runs");
  } finally { db.close(); }
});
