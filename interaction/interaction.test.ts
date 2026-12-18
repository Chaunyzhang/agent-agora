import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { launchHost } from "../application/daemon-fixture.ts";
import { SendError } from "../agent/packet.ts";
import { defineAction, type CommunicationAPI } from "./catalog.ts";
import { createInteraction } from "./invoke.ts";

function unexpected(): never { throw new Error("unexpected_call"); }
const unused: CommunicationAPI = { discover: unexpected, read: unexpected, send: unexpected };
const grants = () => ({
  sessions: [
    { session_id: "A", enabled: ["discover", "send", "reply"] },
    { session_id: "B", enabled: ["discover", "reply"] },
  ],
});

test("启动时收集动作，拒绝无效定义和重复 ID，新增动作无需修改原动作", async () => {
  const probe = defineAction({
    id: "probe", name: "测试", category: "感知",
    input: z.strictObject({ n: z.number() }),
    prepare({ session_id }, input) { return { execute: () => [session_id, input.n] }; },
  });
  assert.throws(() => createInteraction(unused, { actions: [probe, probe] }), /duplicate_action/);
  assert.throws(() => createInteraction(unused, { actions: [{ ...probe, id: "reply" }] }), /duplicate_action/);
  assert.throws(() => createInteraction(unused, { actions: [{ ...probe, name: " " }] }), /invalid_action/);
  const control = createInteraction(unused, { actions: [probe] });
  const a = control.bind("A");
  assert.deepEqual(a.list(), []);
  await assert.rejects(a.invoke("probe", { n: 1 }), /action_disabled/);
  await assert.rejects(a.invoke("absent"), /unknown_action/);
  control.configure({ sessions: [{ session_id: "A", enabled: ["probe"] }] });
  assert.equal(control.list().length, 4);
  assert.deepEqual(a.list(), [{ id: "probe", name: "测试", category: "感知" }]);
  await assert.rejects(a.invoke("probe", { n: "1" }), /invalid_request/);
  assert.deepEqual(await a.invoke("probe", { n: 2 }), ["A", 2]);
});

test("同会话在不同范围独立配置，未授权默认关闭，坏配置不影响原配置", async () => {
  const group = createInteraction(unused);
  const other = createInteraction(unused);
  const config = grants();
  group.configure({ ...config, enabled: ["discover", "reply"] });
  other.configure(config);
  config.sessions[0].enabled.length = 0;
  const a = group.bind("A");
  assert.deepEqual(a.list().map(d => d.id), ["discover", "reply"]);
  assert.deepEqual(other.bind("A").list().map(d => d.id), ["discover", "send", "reply"]);
  assert.deepEqual(group.bind("C").list(), []);
  await assert.rejects(group.bind("C").invoke("reply", { reply_to: "id", content: "no" }), /action_disabled/);
  assert.throws(() => group.configure({ sessions: [...config.sessions, ...config.sessions] }), /duplicate_session/);
  assert.throws(() => group.configure({ sessions: [{ session_id: "A", enabled: ["missing"] }] }), /unknown_action/);
  assert.throws(() => group.configure({ ...config, enabled: ["typo"] }), /unknown_action/);
  assert.throws(() => group.configure({ sessions: [{ session_id: "", enabled: [] }] }), /invalid_configuration/);
  assert.deepEqual(a.list().map(d => d.id), ["discover", "reply"]);
  group.configure({ sessions: [] });
  assert.deepEqual(a.list(), []);
  assert.equal(other.bind("A").list().length, 3);
});

test("动作校验拒绝伪造发件人、伪装回复、指定回复目标、无效正文及错配的收件记录", async () => {
  const service = createInteraction({ ...unused,
    read: (_, id) => ({ id: id === "other" ? "other" : "wrong", from: "B", to: id === "other" ? "C" : "A", content: "x" }),
  });
  service.configure(grants());
  const a = service.bind("A");
  const packet = { to: "B", content: "x" };
  await assert.rejects(a.invoke("discover", { offset: -1 }), /invalid_request/);
  await assert.rejects(a.invoke("send", { ...packet, from: "C" }), /invalid_request/);
  await assert.rejects(a.invoke("send", { ...packet, session_id: "C" }), /invalid_request/);
  await assert.rejects(a.invoke("send", { ...packet, reply_to: "m" }), /invalid_request/);
  await assert.rejects(a.invoke("send", { ...packet, content: "" }), /invalid_request/);
  await assert.rejects(a.invoke("reply", { ...packet, reply_to: "m" }), /invalid_request/);
  await assert.rejects(a.invoke("reply", { content: "x" }), /invalid_request/);
  for (const id of ["other", "m"]) {
    await assert.rejects(a.invoke("reply", { reply_to: id, content: "x" }), /message_unavailable/);
  }
});

test("外层规则拿到真实回复目标，拒绝和异步检查期间撤权均阻止发送", async () => {
  const entered = Promise.withResolvers<void>();
  const verdict = Promise.withResolvers<boolean>();
  const service = createInteraction({
    ...unused, read: () => ({ id: "m", from: "B", to: "A", content: "hello" }),
  }, {
    authorize(request) {
      if (request.action === "send") return false;
      assert.deepEqual(request, { session_id: "A", action: "reply", target: "B" });
      entered.resolve();
      return verdict.promise;
    },
  });
  service.configure(grants());
  const a = service.bind("A");
  await assert.rejects(a.invoke("send", { to: "B", content: "no" }), /action_denied/);
  const outcome = a.invoke("reply", { reply_to: "m", content: "hello" });
  await entered.promise;
  service.configure({ sessions: [] });
  verdict.resolve(true);
  await assert.rejects(outcome, /action_disabled/);
});

test("等待读取原信时，撤销回复权限即时生效，调用者也不能改写已校验的参数", async () => {
  const original = Promise.withResolvers<{ id: string; from: string; to: string; content: string }>();
  const sent: unknown[] = [];
  const service = createInteraction({
    ...unused, read: () => original.promise,
    send(from, packet) {
      sent.push(packet);
      return { status: "stored", id: "r", from, to: packet.to, request_id: "request" };
    },
  });
  service.configure(grants());
  const b = service.bind("B");
  const pending = b.invoke("reply", { reply_to: "m", content: "hi" });
  service.configure({ sessions: [] });
  original.resolve({ id: "m", from: "A", to: "B", content: "message" });
  await assert.rejects(pending, /action_disabled/);
  assert.deepEqual(sent, []);

  service.configure(grants());
  const input = { reply_to: "m", content: "original" };
  const retry = b.invoke("reply", input);
  input.reply_to = "forged";
  input.content = "changed";
  await retry;
  assert.deepEqual(sent, [{ to: "A", reply_to: "m", content: "original" }]);
});

test("未确认的发送保留原请求号和原错误，只调用一次", async () => {
  let calls = 0;
  const error = new SendError("unconfirmed", "retry");
  const service = createInteraction({ ...unused, send(_, packet) {
    calls++;
    assert.equal(packet.request_id, "retry");
    throw error;
  } });
  service.configure(grants());
  await assert.rejects(service.bind("A").invoke("send", { to: "B", content: "x", request_id: "retry" }),
    reason => reason === error);
  assert.equal(calls, 1);
});

test("独立进程通过公开接口验证发现、主动发送、受限回复与权限切换", { timeout: 25_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = await launchHost(dir, {
    local: { adapter: "acp", agent: "peer", command: process.execPath,
      args: [join(import.meta.dirname, "../agent/fixtures/acp-peer.ts"), "application"] },
  }, {
    rules: [
      { from: "A", discover: ["B"], send: ["B", "C"] },
      { from: "B", discover: ["A"], send: ["A"] },
      { from: "C", discover: [], send: ["B"] },
    ],
  });
  try {
    assert.notEqual(host.pid, process.pid);
    t.diagnostic("controller PID " + process.pid + ", application PID " + host.pid);
    for (const session_id of ["A", "B", "C"]) {
      await host.post("open", { session_id, instance_id: "local", cwd: dir });
      await host.post("configure", { session_id, settings: { title: session_id, join_communication: true } });
    }
    await host.post("start", { session_id: "A" });
    await host.post("start", { session_id: "B" });

    const service = createInteraction({
      discover: (session_id, offset) => host.post("discover", { session_id, offset }),
      read: async (session_id, message_id) => await host.post("read", { session_id, message_id }),
      send: async (session_id, message) => await host.post("send", { session_id, message }),
    });
    service.configure(grants());
    const a = service.bind("A"), b = service.bind("B");
    assert.deepEqual(await a.invoke("discover"), {
      self: "A", sessions: [{ address: "B", agent: "peer", title: "B" }], next: null,
    });
    assert.deepEqual(await b.invoke("discover", { offset: 1 }), { self: "B", sessions: [], next: null });
    assert.deepEqual(b.list().map(d => d.id), ["discover", "reply"]);
    const first = await a.invoke("send", { to: "B", content: "请回复" });
    assert.equal(first.status, "stored");
    const original = await host.post("read", { session_id: "B", message_id: first.id });
    assert.partialDeepStrictEqual(original, { seq: 1, from: "A", to: "B", reply_to: null, content: "请回复" });
    const reply = { reply_to: first.id, content: "收到", request_id: "b1" };
    await assert.rejects(b.invoke("send", { to: "A", content: "主动发信" }), /action_disabled/);
    await assert.rejects(b.invoke("reply", { ...reply, to: "C" }), /invalid_request/);
    await assert.rejects(b.invoke("reply", { ...reply, reply_to: "fake" }), /message_unavailable/);
    const second = await b.invoke("reply", reply);
    assert.equal(second.status, "stored");
    assert.deepEqual(await b.invoke("reply", reply), second);
    await assert.rejects(b.invoke("reply", { ...reply, content: "改写" }), /id_conflict/);
    const response = await host.post("read", { session_id: "A", message_id: second.id });
    assert.partialDeepStrictEqual(response, { seq: 2, from: "B", to: "A", reply_to: first.id, content: "收到" });
    t.diagnostic("A -> B stored seq 1, B -> A replied seq 2, retry reused id");

    const third = await a.invoke("send", { to: "C", content: "仅 C 可读" });
    await assert.rejects(b.invoke("reply", { ...reply, reply_to: third.id }), /message_unavailable/);
    const fourth = await host.post("send", { session_id: "C", message: { to: "B", content: "hi" } });
    await assert.rejects(b.invoke("reply", { reply_to: fourth.id, content: "x" }), /target_unavailable/);
    t.diagnostic("B blocked: direct send, forged target, missing message, C inbox, forbidden destination");

    const next = grants();
    next.sessions[1].enabled = ["send"];
    service.configure(next);
    await assert.rejects(b.invoke("discover"), /action_disabled/);
    await assert.rejects(b.invoke("reply", reply), /action_disabled/);
    const fifth = await b.invoke("send", { to: "A", content: "现在可主动发送" });
    assert.partialDeepStrictEqual(await host.post("read", { session_id: "A", message_id: fifth.id }),
      { seq: 5, from: "B", reply_to: null });
    t.diagnostic("same B handle after configuration change: send stored seq 5, reply and discover blocked");
  } finally { await host.stop(); }
});

test("同向并发按各自调用回传已校验的消息编号，不传正文，不让回调影响动作", async () => {
  const received: unknown[] = [];
  const calls: object[] = [];
  const first = Promise.withResolvers<void>();
  const handle = createInteraction({ ...unused, async send(from, packet) {
    if (packet.content === "one") await first.promise;
    if (packet.content === "unknown") throw new SendError("unconfirmed","r");
    return { status: "stored", id: "m" + packet.request_id, from,
      to: packet.content === "wrong" ? "C" : packet.to, request_id: packet.request_id! };
  } }, { defaults:["send"], authorize(request) { calls.push(request); return request.target === "B"; },
    onDelivery(request, result) {
      received.push([calls.indexOf(request), result]);
      throw new Error("observer");
    } }).bind("A");
  const send = (content: string, request_id: string, to = "B") => handle.invoke("send", { to, content, request_id });
  const slow = send("one","1");
  assert.equal((await send("two","2")).id,"m2");
  first.resolve();
  await slow;
  assert.deepEqual(received, [[1,{status:"stored",id:"m2"}],[0,{status:"stored",id:"m1"}]]);
  await assert.rejects(send("unknown","3"), /unconfirmed/);
  await assert.rejects(send("wrong","4"), /invalid_result/);
  await assert.rejects(send("blocked","5","D"), /action_denied/);
  assert.deepEqual(received.slice(2), [[2,{status:"unconfirmed"}],[3,{status:"unconfirmed"}]]);
});
