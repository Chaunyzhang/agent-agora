import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { connectTools } from "../agent/contact.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { startApplication } from "../application/host.ts";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";
import { key } from "./store.ts";

const instance_id = "local";
const fixture = join(import.meta.dirname, "../agent/fixtures/acp-peer.ts");
const create = (title: string) => ({ action: "create", title, instance_id, request_id: title });
const initial = (title: string) => ({ title, auto_start: false, join_communication: false });

async function product(t: TestContext, mode = "application") {
  const directory = mkdtempSync(join(tmpdir(), "settings-"));
  const options = { directory, instances: { local: { adapter: "acp" as const,
    agent: "fixture", command: process.execPath, args: [fixture, mode] } } };
  let close: Awaited<ReturnType<typeof serveProduct>> | undefined;
  t.after(async () => {
    await close?.();
    rmSync(directory, { recursive: true, force: true });
  });
  const { call } = productClient(directory);
  close = await serveProduct(options);
  return {
    directory, call,
    read: (session_id: string) => call({ action: "session_settings", session_id }),
    update: (session_id: string, expected: object, changes: object) =>
      call({ action: "update_session", session_id, expected, changes }),
    async restart(sessions?: string[]) {
      await close!();
      close = await serveProduct({ ...options, sessions });
    },
    async runs() {
      await close!();
      const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
      try { return db.prepare("SELECT status FROM runs ORDER BY rowid").all().map(row => row.status); }
      finally { db.close(); }
    },
  };
}

test("从产品详情区分保存设置与实际状态，联系人列表仍只给摘要", async t => {
  const { call, read } = await product(t);
  const { session_id } = await call(create("B"));
  const [contact] = (await call({ action: "contacts" })).contacts;
  assert.equal("settings" in contact, false);
  assert.deepEqual(await read(session_id), { session_id, instance_id, settings: initial("B"),
    joined: false, connected: false, receiving: false, can_edit: true, can_change_communication: true, blocked: null });
});

// Observe only the isolated ACP fixture's handshake. Its own tool client can
// check visibility and revocation without prompting the peer or sending mail.
async function fixtureTools(t: TestContext, start: () => Promise<unknown>) {
  let handshake: (() => string) | undefined;
  function observe(event: unknown) {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (child.spawnargs[1] !== fixture || !child.stdin) return;
      const writes = t.mock.method(child.stdin, "write").mock;
      handshake = () => {
        writes.restore();
        return Buffer.concat(writes.calls.map(call => Buffer.from(call.arguments[0]))).toString();
      };
    });
  }
  subscribe("child_process", observe);
  try { await start(); } finally { unsubscribe("child_process", observe); }
  assert.ok(handshake);
  const setup = handshake().trim().split("\n").map(line => JSON.parse(line)).find(p => p.params?.mcpServers);
  const [server] = setup.params.mcpServers;
  const client = await connectTools({ url: server.url, token: server.headers[0].value.slice("Bearer ".length) });
  t.after(() => client.close());
  return client;
}

test("改名后发现同步，退出通信使旧工具失效，再加入仍保留星标和双方历史", async t => {
  const { call, read, restart, update, runs } = await product(t);
  const a = await call(create("A")), b = await call(create("B"));
  const { session_id, contact_id } = b, target = { contact_id };
  for (const peer of [a, b]) await call({ action: "join", session_id: peer.session_id });
  await call({ action: "star", contact_id, starred: true });
  await call({ action: "start", session_id });
  await call({ action: "send", request_id: "earlier", target, content: "earlier" });
  await restart();
  const history = () => call({ action: "history", target });
  const original = await history();
  assert.equal(original.messages.length, 2);
  const observer = await fixtureTools(t, () => call({ action: "start", session_id: a.session_id }));
  const old = await fixtureTools(t, () => call({ action: "start", session_id }));
  async function discover() {
    const { structuredContent } = await observer.callTool({ name: "discover", arguments: {} });
    assert.ok(structuredContent && typeof structuredContent === "object" && "sessions" in structuredContent);
    return structuredContent.sessions;
  }
  const renamed = await update(session_id, (await read(session_id)).settings, { title: "新名" });
  const visible = [{ address: session_id, agent: b.agent, title: "新名" }];
  assert.deepEqual(await discover(), visible);
  assert.ok((await old.listTools()).tools.length > 0);
  const left = await update(session_id, renamed.settings, { join_communication: false });
  assert.deepEqual(await discover(), []);
  await assert.rejects(old.listTools());
  assert.deepEqual(await history(), original);
  await update(session_id, left.settings, { join_communication: true });
  assert.deepEqual(await discover(), visible);
  await assert.rejects(old.listTools());
  assert.equal((await call(create("B"))).starred, true);
  assert.deepEqual(await history(), original);
  assert.deepEqual(await runs(), ["completed"]);
});

test("两个窗口改同品牌中的 B，旧值冲突、重复保存和重交创建都不能覆盖改名", async t => {
  const { directory, call, read, restart } = await product(t);
  const a = await call(create("A")), b = await call(create("B")), c = await call(create("C"));
  const other = productClient(directory);
  const edit = { action: "update_session", session_id: b.session_id, expected: initial("B"), changes: { title: "新名称" } };
  const saved = await call(edit);
  assert.deepEqual(saved.settings, initial("新名称"));
  assert.deepEqual(await other.call(edit), saved);
  await assert.rejects(other.call({ ...edit, changes: { title: "过时" } }), /settings_conflict/);
  await assert.rejects(other.call({ ...edit, changes: { auto_start: true } }), /settings_conflict/);
  assert.deepEqual(await other.call(create("B")), { ...b, name: "新名称" });
  await restart();
  assert.deepEqual(await call(create("B")), { ...b, name: "新名称" });
  await assert.rejects(call({ ...create("B"), title: "新名称" }), /id_conflict/);
  assert.deepEqual(await read(b.session_id), saved);
  for (const peer of [a, c]) assert.deepEqual((await read(peer.session_id)).settings, initial(peer.name));
});

test("设置严格校验字段和原值，清除标题后仍按原创建回执重试", async t => {
  const { call, read, update } = await product(t);
  const { session_id } = await call(create("A"));
  const expected = initial("A");
  for (const patch of [{}, { title: "  " }, { title: "x".repeat(257) }, { title: "a\0b" }, { title: "\ud800" },
    { auto_start: 1 }, { join_communication: "true" }, { title: "X", cwd: "/" }, { instance_id: "other" }]) {
    await assert.rejects(update(session_id, expected, patch), /invalid_request/);
  }
  for (const old of [{ title: "A" }, { ...expected, joined: false }, { ...expected, auto_start: null }]) {
    await assert.rejects(update(session_id, old, { title: "X" }), /invalid_request/);
  }
  await assert.rejects(call({ action: "session_settings", session_id, include_cwd: true }), /invalid_request/);
  await assert.rejects(call({ action: "update_session", session_id, changes: expected }), /invalid_request/);
  assert.deepEqual((await read(session_id)).settings, expected);
  const renamed = await update(session_id, expected, { title: "  保留  " });
  assert.equal(renamed.settings.title, "保留");
  const cleared = await update(session_id, renamed.settings, { title: null });
  assert.equal(cleared.settings.title, null);
  assert.equal((await call(create("A"))).name, session_id);
});

test("无创建回执的存量会话保留原设置，改名后旧创建请求仍被拒绝", async t => {
  const directory = mkdtempSync(join(tmpdir(), "settings-"));
  const owner = "owner", session_id = key("session", owner, "external-session");
  const options = { directory, instances: { local: { adapter: "claude-sdk" as const } } };
  const app = await startApplication(options);
  try {
    app.open(session_id, instance_id, directory);
    await app.configure(session_id, { title: "external-session", join_communication: true });
  } finally { await app.close(); }
  const close = await serveProduct({ ...options, owner });
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }); });
  const { call } = productClient(directory);
  const read = () => call({ action: "session_settings", session_id });
  const { settings } = await read();
  assert.deepEqual(settings, { ...initial("external-session"), join_communication: true });
  await call({ action: "update_session", session_id, expected: settings, changes: { title: "新名" } });
  await assert.rejects(call(create("external-session")), /id_conflict/);
  assert.deepEqual((await read()).settings, { ...settings, title: "新名" });
});

test("白名单可见会话只读且隐藏启动配置，原加入操作仍然可用", async t => {
  const { call, read, update, restart } = await product(t);
  const a = await call(create("A")), b = await call(create("B"));
  await restart([a.session_id]);
  assert.deepEqual(await read(a.session_id), { session_id: a.session_id, instance_id: null, settings: initial("A"),
    joined: false, connected: false, receiving: false, can_edit: false, can_change_communication: false, blocked: "forbidden" });
  await assert.rejects(read(b.session_id), /not_found/);
  await assert.rejects(update(b.session_id, initial("B"), { title: "X" }), /not_found/);
  for (const changes of [{ title: "X" }, { auto_start: true }, { join_communication: true }]) {
    await assert.rejects(update(a.session_id, initial("A"), changes), /forbidden/);
  }
  assert.deepEqual((await read(a.session_id)).settings, initial("A"));
  await assert.rejects(call({ action: "update_session", session_id: a.session_id, expected: initial("A"),
    changes: { join_communication: false }, expected_joined: false }), /forbidden/);
  assert.equal((await call({ action: "join", session_id: a.session_id })).joined, true);
  await restart([]);
  await assert.rejects(read(a.session_id), /not_found/);
  await restart();
  assert.deepEqual((await read(a.session_id)).settings, { ...initial("A"), join_communication: true });
  assert.deepEqual((await read(b.session_id)).settings, initial("B"));
});

test("仅 B 自动启动，停机保留设置，关闭自动启动不打断连接，切换通信不执行", async t => {
  const { call, read, update, restart, runs } = await product(t);
  const a = await call(create("A")), b = await call(create("B")), c = await call(create("C"));
  const { session_id } = b;
  const saved = await update(session_id, initial("B"), { auto_start: true, join_communication: true });
  assert.deepEqual([saved.settings.auto_start, saved.joined, saved.connected, saved.receiving], [true, true, false, false]);
  await restart();
  for (const peer of [a, c]) assert.equal((await read(peer.session_id)).connected, false);
  const live = await read(session_id);
  assert.deepEqual(live, { ...saved, connected: true, receiving: true });
  await call({ action: "stop", session_id });
  assert.deepEqual(await read(session_id), saved);
  await call({ action: "start", session_id });
  const off = await update(session_id, saved.settings, { auto_start: false });
  assert.deepEqual(off, { ...live, settings: { ...saved.settings, auto_start: false } });
  const leave = await update(session_id, off.settings, { join_communication: false });
  assert.deepEqual(leave, { ...off, joined: false, receiving: false, settings: initial("B") });
  assert.deepEqual((await call({ action: "inspect", session_id })).registered_tools, []);
  assert.equal((await call(create("B"))).blocked, "not_joined");
  assert.deepEqual(await update(session_id, leave.settings, { join_communication: true }), off);
  assert.ok((await call({ action: "inspect", session_id })).registered_tools.includes("discover"));
  await restart();
  assert.deepEqual(await read(session_id), { ...off, connected: false, receiving: false });
  assert.deepEqual(await runs(), []);
});

test("不支持续接的在线会话提前拒绝整个通信变更，允许独立改名和自动启动", async t => {
  const { call, read, update, runs } = await product(t, "no-load");
  const { session_id } = await call(create("A"));
  await call({ action: "start", session_id });
  const before = await read(session_id);
  assert.deepEqual([before.can_edit, before.can_change_communication, before.blocked], [true, false, "resume_unavailable"]);
  await assert.rejects(update(session_id, before.settings, { title: "X", auto_start: true, join_communication: true }),
    /resume_unavailable/);
  await assert.rejects(call({ action: "join", session_id }), /resume_unavailable/);
  assert.deepEqual(await read(session_id), before);
  const after = await update(session_id, before.settings, { title: "B", auto_start: true });
  assert.deepEqual(after, { ...before, settings: { ...initial("B"), auto_start: true } });
  assert.deepEqual(await runs(), []);
});

test("执行中和断线后未核实的会话拒绝变更，其他会话仍可改", async t => {
  const { call, read, update, restart, runs } = await product(t);
  const { session_id, contact_id } = await call(create("A"));
  const other = await call(create("B"));
  const expected = { ...initial("A"), join_communication: true };
  await call({ action: "join", session_id });
  await call({ action: "start", session_id });
  const check = async (reason: string) => {
    const state = await read(session_id);
    assert.deepEqual([state.can_edit, state.can_change_communication, state.blocked], [false, false, reason]);
    await assert.rejects(update(session_id, expected, { title: "X", auto_start: true, join_communication: false }),
      { message: reason });
    await assert.rejects(call({ action: "join", session_id }), { message: reason });
    assert.deepEqual((await read(session_id)).settings, expected);
  };
  const send = (content: string) => call({ action: "send", request_id: content, target: { contact_id }, content });
  await send("stop");
  try {
    await check("session_busy");
    assert.equal((await update(other.session_id, initial("B"), { title: "C" })).settings.title, "C");
  } finally { await call({ action: "cancel", request_id: "stop" }); }
  await restart();
  await call({ action: "start", session_id });
  await send("disconnect");
  await restart();
  await check("session_uncertain");
  assert.deepEqual(await runs(), ["cancelled", "unknown"]);
});

async function failedJoin(t: TestContext) {
  const p = await product(t);
  const { call, read, update } = p;
  const { session_id } = await call(create("A"));
  await call({ action: "start", session_id });
  const expected = initial("A"), changes = { join_communication: true };
  // Inject a single failed release between the L1 settings commit and joining.
  t.mock.method(AgentRuntime.prototype, "release", async () => { throw new Error("cleanup_unconfirmed"); }, { times: 1 });
  await assert.rejects(update(session_id, expected, changes), /cleanup_unconfirmed/);
  const partial = await read(session_id);
  assert.deepEqual(partial.settings, { ...expected, ...changes });
  assert.deepEqual([partial.joined, partial.connected, partial.receiving], [false, true, false]);
  const correction = { action: "update_session", session_id, expected: partial.settings,
    changes: { join_communication: partial.joined }, expected_joined: partial.joined };
  return { ...p, session_id, expected, changes, partial, correction };
}

test("落盘后未能切换成员时，旧请求仅回读，重新确认通信意愿才能修复", async t => {
  const { read, update, runs, session_id, expected, changes, partial } = await failedJoin(t);
  assert.deepEqual(await update(session_id, expected, changes), partial);
  await assert.rejects(update(session_id, partial.settings, { title: "X" }), /communication_mismatch/);
  assert.deepEqual(await read(session_id), partial);
  const repaired = await update(session_id, partial.settings, changes);
  assert.deepEqual(repaired, { ...partial, joined: true, receiving: true });
  assert.deepEqual(await runs(), []);
});

test("另一窗口已恢复加入，按旧成员状态修正不得退出、重连或撤销工具", async t => {
  const { directory, call, read, runs, session_id, partial, correction } = await failedJoin(t);
  const other = productClient(directory);
  const tools = await fixtureTools(t, () => other.call({ action: "join", session_id }));
  const restored = await read(session_id);
  assert.deepEqual(restored, { ...partial, joined: true, receiving: true });
  assert.ok((await tools.listTools()).tools.length);
  const release = t.mock.method(AgentRuntime.prototype, "release").mock;
  const start = t.mock.method(AgentRuntime.prototype, "start").mock;
  const result = await call(correction).then(() => "updated", error => error.message);
  const state = await read(session_id);
  const authorized = await tools.listTools().then(r => r.tools.length > 0, () => false);
  assert.deepEqual({ result, state, authorized, releases: release.callCount(), starts: start.callCount() },
    { result: "communication_mismatch", state: restored, authorized: true, releases: 0, starts: 0 });
  assert.deepEqual(await runs(), []);
});

test("按实际成员修正只允许匹配目标，成员未变时仅更新保存值且可幂等重试", async t => {
  const { call, read, runs, session_id, partial, correction } = await failedJoin(t);
  const release = t.mock.method(AgentRuntime.prototype, "release").mock;
  const start = t.mock.method(AgentRuntime.prototype, "start").mock;
  for (const extra of [{ changes: { title: "X" } }, { expected_joined: true }, { expected_joined: 0 },
    { expected_joined: null }, { expected_joined: "false" }]) {
    await assert.rejects(call({ ...correction, ...extra }), /invalid_request/);
  }
  await assert.rejects(call({ ...correction, expected_joined: true, changes: { join_communication: true } }),
    /communication_mismatch/);
  assert.deepEqual(await read(session_id), partial);
  const corrected = { ...partial, settings: initial("A") };
  assert.deepEqual(await call(correction), corrected);
  assert.deepEqual(await call(correction), corrected);
  assert.deepEqual(await read(session_id), corrected);
  assert.deepEqual([release.callCount(), start.callCount()], [0, 0]);
  assert.deepEqual(await runs(), []);
});

test("加入后重连失败如实保留已保存和离线状态，撤回通信设置后显式启动", async t => {
  // This ACP peer supports loadSession but has no HTTP MCP capability.
  const { call, read, update, runs } = await product(t, "mcp");
  const { session_id } = await call(create("A"));
  await call({ action: "start", session_id });
  const expected = initial("A"), changes = { join_communication: true };
  await assert.rejects(update(session_id, expected, changes), /unsupported/);
  const partial = await read(session_id);
  assert.deepEqual(partial.settings, { ...expected, ...changes });
  assert.deepEqual([partial.joined, partial.connected, partial.receiving], [true, false, false]);
  assert.deepEqual(await update(session_id, expected, changes), partial);
  await update(session_id, partial.settings, { join_communication: false });
  assert.equal((await call({ action: "start", session_id })).connected, true);
  assert.deepEqual((await read(session_id)).settings, expected);
  assert.deepEqual(await runs(), []);
});

test("已入会并连上但收件失败，重复设置不冒充恢复，显式启动恢复订阅", async t => {
  const { directory, call, read, update, runs } = await product(t);
  const { session_id } = await call(create("A"));
  await call({ action: "start", session_id });
  const file = join(directory, createHash("sha256").update(session_id).digest("hex") + ".cursor");
  writeFileSync(file, "invalid", { flag: "wx" });
  const expected = initial("A"), changes = { join_communication: true };
  await assert.rejects(update(session_id, expected, changes), /invalid_cursor/);
  const partial = await read(session_id);
  assert.deepEqual(partial.settings, { ...expected, ...changes });
  assert.deepEqual([partial.joined, partial.connected, partial.receiving], [true, true, false]);
  rmSync(file);
  assert.deepEqual(await update(session_id, partial.settings, changes), partial);
  await call({ action: "start", session_id });
  assert.deepEqual(await read(session_id), { ...partial, receiving: true });
  assert.deepEqual(await runs(), []);
});
