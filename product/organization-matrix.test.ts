// 第三条独立性回归矩阵：组织只提供发现和发送路径，执行许可和接力额度各有唯一来源。
// 每行只改一项，逐项核对四个公开字段、实际收发和执行记录。期望值按行手写，不调用被测的组织翻译函数。
// 执行证据取自 request_activity 的执行编号和运行库 runs 表，不看消息是否落盘、模型自述或有没有文字回复。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

// 脚本化的协议替身：收到 JSON 指令时按原样调用会话自己的通信工具；被触发处理来信时回复发件人。
const peer = { adapter: "acp" as const, agent: "fixture", command: process.execPath,
  args: [join(import.meta.dirname, "fixtures/peer-acp.ts"), "permissions"] };
type Options = Parameters<typeof serveProduct>[0];
type Name = "A" | "B" | "C";
type Contact = { session_id: string; contact_id: string };
type Run = { run_id: string; session_id: string };
type Attempt = { from: string; to: string; action: string; delivery: string; message_id: string | null;
  relay: string; reason: string | null; run: Run | null };
type Activity = { state: string; root_run: Run | null; attempts: Attempt[] };

async function until(check: () => Promise<boolean>) {
  const signal = AbortSignal.timeout(10000);
  while (!await check()) await setTimeout(20, undefined, { signal });
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "org-matrix-"));
  const { call } = productClient(directory);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { await stop?.(); rmSync(directory, { recursive: true, force: true }); });
  const people = {} as Record<Name, Contact>;
  const id = (name: Name) => people[name].session_id;
  const nameOf = (session: string) => (Object.keys(people) as Name[]).find(name => id(name) === session) ?? session;
  let seen = new Set<string>();

  async function open(config: Partial<Options> = {}) {
    await stop?.();
    stop = undefined;
    stop = await serveProduct({ directory, instances: { peer }, owner: "me", acpIsolationVerified: true, ...config });
  }
  async function prepare() {
    await open();
    for (const name of ["A", "B", "C"] as const) {
      people[name] = await call({ action: "create", instance_id: "peer", title: name, request_id: name });
      await call({ action: "join", session_id: people[name].session_id });
    }
  }
  // 每行重启一次后台，三人都已加入并启动。
  async function row(config: Partial<Options>) {
    await open(config);
    for (const name of ["A", "B", "C"] as const) {
      await call({ action: "start", session_id: id(name) });
      const contact = (await call({ action: "contacts" })).contacts
        .find((one: Contact & { joined: boolean; connected: boolean }) => one.session_id === id(name));
      assert.deepEqual([contact.joined, contact.connected], [true, true], name + " 应已加入并连接");
    }
  }
  // 公开接口上的四项：发现路径、发送路径、执行许可、接力上限。
  async function grants() {
    const result: Record<string, [boolean, boolean, boolean, number]> = {};
    for (const x of ["A", "B", "C"] as const) for (const y of ["A", "B", "C"] as const) {
      if (x === y) continue;
      const p = await call({ action: "permissions", session_id: id(x), target_session_id: id(y) });
      result[x + ">" + y] = [p.actions.discover.path, p.actions.send.path, p.execution.allowed, p.relay.peer_turns];
    }
    return result;
  }
  // 由用户给发起方一条新请求，等原请求收尾。
  async function request(from: Name, command: object) {
    const request_id = randomUUID();
    const target = { contact_id: people[from].contact_id };
    await call({ action: "send", target, request_id, content: JSON.stringify(command) });
    await until(async () => (await call({ action: "turn", request_id })).status === "replied");
    const turn = await call({ action: "turn", request_id });
    const { messages } = await call({ action: "history", target });
    const output = messages.find((one: { id: string }) => one.id === turn.reply_id).content as string;
    let activity!: Activity;
    await until(async () => {
      activity = await call({ action: "request_activity", view: "session", request_id });
      return activity.state === "closed";
    });
    assert.equal(activity.root_run?.session_id, id(from), "原请求由发起方自己执行");
    return { request_id, output, activity };
  }
  // 目标会话完整视图里由发件人发来的正式消息编号。
  async function letters(from: Name, to: Name) {
    type Message = { id: string; seq: number; peer?: { from: string; to: string } };
    const all: Message[] = [];
    let cursor: string | undefined;
    do {
      const page = await call({ action: "history", view: "session", limit: 50, ...(cursor && { cursor }),
        target: { contact_id: people[to].contact_id } });
      all.push(...page.messages);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return all.sort((x, y) => x.seq - y.seq)
      .filter(one => one.peer?.from === id(from) && one.peer.to === id(to)).map(one => one.id);
  }
  type Expect = "triggered" | "peer_execution_denied" | "peer_turn_limit" | "action_denied";
  // A 给 B 发一条，按期望核对回执、目标收件、执行编号。返回这次请求产生的执行编号，供与运行库对账。
  async function send(from: Name, to: Name, expect: Expect) {
    const before = await letters(from, to);
    const { output, activity, request_id } = await request(from, { action: "send",
      args: { to: id(to), content: `${from} 给 ${to}` } });
    const after = await letters(from, to);
    const root = activity.root_run!.run_id;
    const runs = activity.attempts.flatMap(one => one.run ? [one.run] : []);
    if (expect === "action_denied") {
      assert.equal(output, "action_denied", `${from}>${to} 应拒绝发送`);
      assert.deepEqual(after, before, `${from}>${to} 拒绝后目标不应新增消息`);
      assert.equal(activity.attempts.some(one => one.to === id(to) && one.delivery === "stored"), false);
      assert.deepEqual(runs, [], `${from}>${to} 拒绝后不应触发任何执行`);
      return { request_id, activity, own: [root], target: [] as string[] };
    }
    const stored = JSON.parse(output);
    assert.deepEqual([stored.status, stored.from, stored.to], ["stored", id(from), id(to)]);
    assert.deepEqual(after, [...before, stored.id], `${from}>${to} 目标应恰好新增这一条`);
    const [first] = activity.attempts;
    assert.deepEqual([first!.from, first!.to, first!.action, first!.delivery, first!.message_id],
      [id(from), id(to), "send", "stored", stored.id]);
    if (expect === "triggered") {
      assert.deepEqual([first!.relay, first!.reason], ["scheduled", null], `${from}>${to} 应安排目标执行`);
      assert.equal(first!.run?.session_id, id(to));
      assert.notEqual(first!.run?.run_id, root, "目标的新执行不是发起方自己的执行");
      // 只有这一个新执行；目标的回信不再触发发起方。
      assert.deepEqual(runs.map(run => nameOf(run.session_id)), [to]);
      return { request_id, activity, own: [root], target: [first!.run!.run_id] };
    }
    assert.deepEqual([first!.relay, first!.reason, first!.run], ["blocked", expect, null],
      `${from}>${to} 应只投信，原因 ${expect}`);
    assert.deepEqual(runs, [], `${from}>${to} 不应触发任何执行`);
    return { request_id, activity, own: [root], target: [] as string[] };
  }
  async function discover(from: Name) {
    const { output } = await request(from, { action: "discover", args: {} });
    return (JSON.parse(output).sessions as { address: string }[]).map(one => nameOf(one.address)).sort();
  }
  // 停下后台，只读运行库，返回自上次以来每个会话新增的执行编号。
  async function runs() {
    await stop?.();
    stop = undefined;
    const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT run_id,session_id FROM runs ORDER BY rowid").all() as Run[];
      const fresh = rows.filter(one => !seen.has(one.run_id));
      seen = new Set(rows.map(one => one.run_id));
      const by = { A: [], B: [], C: [] } as Record<Name, string[]>;
      for (const one of fresh) by[nameOf(one.session_id) as Name].push(one.run_id);
      for (const name of ["A", "B", "C"] as const) by[name].sort();
      return by;
    } finally { db.close(); }
  }
  return { call, id, prepare, row, grants, send, discover, letters, runs };
}

// 手写的模板连线：平铺三人两两相连；层级中 A、B 同在研发部，C 是下级测试部负责人，只与负责人 A 相连。
const templates = {
  flat: {
    links: ["A>B", "B>A", "A>C", "C>A", "B>C", "C>B"],
    organization: (id: (name: Name) => string) => ({ template: "flat",
      members: (["A", "B", "C"] as const).map(name => ({ session_id: id(name) })) }),
    found: { A: ["B", "C"], B: ["A", "C"] },
  },
  hierarchy: {
    links: ["A>B", "B>A", "A>C", "C>A"],
    organization: (id: (name: Name) => string) => ({ template: "hierarchy",
      nodes: [{ id: "eng", name: "研发部" }, { id: "qa", name: "测试部", parent: "eng" }],
      members: [{ session_id: id("A"), node: "eng", lead: true }, { session_id: id("B"), node: "eng" },
        { session_id: id("C"), node: "qa", lead: true }] }),
    found: { A: ["B", "C"], B: ["A"] },
  },
};

// 按手写清单给出六个方向的期望：[发现, 发送, 执行, 上限]。
function expected(links: string[], { exec = [], turns, noDiscover = [], noSend = [] }:
  { exec?: string[]; turns: number; noDiscover?: string[]; noSend?: string[] }) {
  const result: Record<string, [boolean, boolean, boolean, number]> = {};
  for (const x of ["A", "B", "C"]) for (const y of ["A", "B", "C"]) {
    if (x === y) continue;
    const pair = x + ">" + y;
    result[pair] = [links.includes(pair) && !noDiscover.includes(pair), links.includes(pair) && !noSend.includes(pair),
      exec.includes(pair), turns];
  }
  return result;
}

for (const [template, shape] of Object.entries(templates)) {
  test(`组织授权矩阵 · ${template}：发现、发送、执行许可、接力额度逐项独立`, async t => {
    const p = setup(t);
    await p.prepare();
    const { id } = p;
    const organization = shape.organization(id);
    const pairs = (...list: string[]) => list.map(pair => {
      const [from, to] = pair.split(">") as [Name, Name];
      return { from: id(from), to: id(to) };
    });
    const withhold = (from: Name, to: Name, action: string) => [{ from: id(from), to: id(to), action }];

    // 基线：A、B 互相可发，没有执行许可，上限 1。错误的“可发送即获执行权”实现在这里必然失败。
    await p.row({ organization, peerTurns: 1 });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1 }));
    const base = [await p.send("A", "B", "peer_execution_denied"), await p.send("B", "A", "peer_execution_denied")];
    assert.deepEqual(await p.runs(), { A: [...base[0]!.own].sort(), B: [...base[1]!.own].sort(), C: [] });

    // 单向授权：只有 A 能触发 B。B 发给 A 只投信，C 没有新执行。
    await p.row({ organization, peerTurns: 1, peerExecution: pairs("A>B") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["A>B"] }));
    const one = [await p.send("A", "B", "triggered"), await p.send("B", "A", "peer_execution_denied")];
    assert.deepEqual(await p.runs(), { A: one[0]!.own, B: [...one[0]!.target, ...one[1]!.own].sort(), C: [] });

    // 额度隔离：保持单向授权，上限改为 0。路径和执行许可不变，只投信，原因是额度而非许可。
    await p.row({ organization, peerTurns: 0, peerExecution: pairs("A>B") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 0, exec: ["A>B"] }));
    const zero = await p.send("A", "B", "peer_turn_limit");
    const pending = await p.letters("A", "B");
    assert.deepEqual(await p.runs(), { A: zero.own, B: [], C: [] });
    // 恢复上限 1：旧消息不重跑，旧请求的记录不变；新请求才能触发。
    await p.row({ organization, peerTurns: 1, peerExecution: pairs("A>B") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["A>B"] }));
    assert.deepEqual(await p.call({ action: "request_activity", view: "session", request_id: zero.request_id }),
      zero.activity);
    assert.deepEqual(await p.letters("A", "B"), pending);
    const restored = await p.send("A", "B", "triggered");
    assert.deepEqual(await p.runs(), { A: restored.own, B: restored.target, C: [] });

    // 撤销执行：从单向状态只撤 A→B 的执行许可。消息照常保存，B 不执行，反向和 C 不变。
    await p.row({ organization, peerTurns: 1, peerExecution: [] });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1 }));
    const revoked = [await p.send("A", "B", "peer_execution_denied"), await p.send("B", "A", "peer_execution_denied")];
    assert.deepEqual(await p.runs(), { A: revoked[0]!.own, B: revoked[1]!.own, C: [] });

    // 撤销发送：只撤 A→B 的发送路径。发现、反向发送、执行许可和上限保持原值。
    await p.row({ organization: { ...organization, withhold: withhold("A", "B", "send") }, peerTurns: 1,
      peerExecution: pairs("A>B") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["A>B"], noSend: ["A>B"] }));
    const unsent = [await p.send("A", "B", "action_denied"), await p.send("B", "A", "peer_execution_denied")];
    assert.deepEqual(await p.runs(), { A: unsent[0]!.own, B: unsent[1]!.own, C: [] });

    // 撤销发现：只撤 A 对 B 的发现。B 从 A 的发现结果中消失，按已知地址仍可发送并按许可触发一次。
    await p.row({ organization: { ...organization, withhold: withhold("A", "B", "discover") }, peerTurns: 1,
      peerExecution: pairs("A>B") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["A>B"], noDiscover: ["A>B"] }));
    assert.deepEqual(await p.discover("A"), shape.found.A.filter(name => name !== "B"));
    assert.deepEqual(await p.discover("B"), shape.found.B);
    const hidden = await p.send("A", "B", "triggered");
    const afterHidden = await p.runs();
    assert.equal(afterHidden.A.length, 2, "A 的发现与发送各一次自己的执行");
    assert.ok(afterHidden.A.includes(hidden.own[0]!));
    assert.equal(afterHidden.B.length, 2, "B 的发现一次，加上被 A 触发一次");
    assert.ok(afterHidden.B.includes(hidden.target[0]!));
    assert.deepEqual(afterHidden.C, []);

    // 换方向：只授权 B→A。结果只随授权方向变化，原来的 A→B 不再触发。
    await p.row({ organization, peerTurns: 1, peerExecution: pairs("B>A") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["B>A"] }));
    const swapped = [await p.send("B", "A", "triggered"), await p.send("A", "B", "peer_execution_denied")];
    assert.deepEqual(await p.runs(),
      { A: [...swapped[0]!.target, ...swapped[1]!.own].sort(), B: swapped[0]!.own, C: [] });

    // 换对象：只授权 A→C。C 被触发一次，原目标 B 只收信不执行。
    await p.row({ organization, peerTurns: 1, peerExecution: pairs("A>C") });
    assert.deepEqual(await p.grants(), expected(shape.links, { turns: 1, exec: ["A>C"] }));
    const other = [await p.send("A", "C", "triggered"), await p.send("A", "B", "peer_execution_denied")];
    assert.deepEqual(await p.runs(), { A: [...other[0]!.own, ...other[1]!.own].sort(), B: [], C: other[0]!.target });
  });
}
