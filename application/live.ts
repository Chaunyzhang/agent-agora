// Explicit opt-in. Three native Codex threads use the caller's real login and model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startApplication } from "./host.ts";
import { launchHost } from "./daemon-fixture.ts";

// Only inspect the direct bridge and app-server of this test host. Never select a PID by name alone.
function processes(host: number) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).trim().split("\n")
    .map(row => row.trim().split(/\s+/, 3));
  function child(parent: number, name: string) {
    const matches = rows.filter(([, ppid, cmd]) => Number(ppid) === parent && cmd.split("/").pop() === name);
    assert.equal(matches.length, 1, "expected one " + name + " child of " + parent);
    return Number(matches[0][0]);
  }
  const bridge = child(host, "node");
  const server = child(bridge, "codex");
  const args = execFileSync("ps", ["-p", String(server), "-o", "ppid=,command="], { encoding: "utf8" });
  assert.ok(Number(args.trim().split(/\s+/)[0]) === bridge && /\bcodex\s+app-server\b/.test(args));
  return { bridge, server };
}

async function exited(pid: number) {
  const until = performance.now() + 2500;
  for (;;) {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    assert.ok(performance.now() < until, "test process still alive: " + pid);
    // 外部状态轮询：只在故障测试中等待非直系子进程被其父进程回收。
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function snapshot(directory: string) {
  const db = new DatabaseSync(join(directory, "runtime.sqlite3"), { readOnly: true });
  try {
    const sessions = db.prepare("SELECT external_ref FROM sessions ORDER BY session_id").all();
    const runs = db.prepare("SELECT status FROM runs ORDER BY rowid").all();
    return { refs: sessions.map(s => s.external_ref), runs: runs.map(r => r.status) };
  } finally { db.close(); }
}

test("three online Codex sessions, live MCP, offline delivery and full application restart", {
  timeout: 540_000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), "ag-live-"));
  const cwd = join(directory, "empty");
  mkdirSync(cwd);
  const config = {
    codex: { adapter: "acp" as const, agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
      env: {
        INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
        CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
        ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}),
      } },
  };
  const ids = ["A", "B", "C"].map(name => name + "-" + randomUUID().slice(0, 8));
  const [a, b, c] = ids;
  const title = (id: string) => "Desk " + id[0];
  const code = () => randomUUID().slice(0, 8);
  const tokens = [code(), code(), code()];
  const started = performance.now();
  function report(text: string) { console.log(Math.round(performance.now() - started) + "ms " + text); }
  let host = await launchHost(directory, config);
  t.after(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }); });
  report("host pid=" + host.pid);
  let watch = await host.watch();
  for (const session_id of ids) {
    await host.post("open", { session_id, instance_id: "codex", cwd });
    await host.post("configure", { session_id,
      settings: { title: title(session_id), auto_start: session_id !== b, join_communication: true } });
  }
  const live = await Promise.all(ids.map(session_id => host.post("start", { session_id })));
  assert.ok(live.every(row => row.connected && row.receiving && row.state === "idle"));
  const shared = processes(host.pid!);
  report("A B C connected=3 receiving=3, one shared bridge/server " + JSON.stringify(shared));
  async function verify(seq: number, from: string, to: string, content: string, replay = false) {
    const receipt = await watch.received(seq);
    assert.equal(receipt.session_id, to);
    assert.equal(receipt.replay, replay);
    const message = await host.post("read", { session_id: to, message_id: receipt.id });
    assert.equal(message.from, from);
    assert.equal(message.content, content);
    report(from[0] + " -> " + to[0] + " seq=" + seq + " replay=" + replay + " body matched");
  }
  async function turn(from: string, to: string, seq: number, token: string, recall = false) {
    const body = recall ? "the exact 8-character code you sent in your previous turn, from memory" : token;
    const input = "Use ONLY the agora MCP tools. First use list_sessions and locate the exact title '" +
      title(to) + "'. Call send_message ONCE to that address with content equal to " + body +
      ". No prefix, spaces, quotes or punctuation. Do not call shell or other tools. Finish after stored.";
    const result = await host.post("run", { session_id: from, run_id: randomUUID(), input, allow_communication: true });
    report("Codex " + from[0] + " " + result.status + ("code" in result && result.code ? " " + result.code : ""));
    assert.equal(result.status, "completed");
    await verify(seq, from, to, token);
  }
  await turn(a, b, 1, tokens[0]);
  await turn(b, c, 2, tokens[1]);
  await turn(c, a, 3, tokens[2]);
  const stopped = await host.post("stop", { session_id: b });
  assert.ok(!stopped.connected && !stopped.receiving && stopped.joined);
  assert.deepEqual(processes(host.pid!), shared);
  for (const id of [a, c]) assert.equal((await host.post("status", { session_id: id })).connected, true);
  report("stop B only: A,C connected, bridge/server PIDs unchanged");
  const restarted = await host.post("start", { session_id: b });
  assert.ok(restarted.connected && restarted.receiving);
  assert.deepEqual(processes(host.pid!), shared);
  report("restart B in place: original bridge/server unchanged");
  assert.equal((await host.post("stop", { session_id: b })).connected, false);
  const offline = code();
  const sent = await host.post("send", { session_id: a, message: { to: b, content: offline } });
  assert.equal(sent.status, "stored");
  report("B stopped, still discoverable. A via management API -> B stored offline");
  assert.deepEqual(watch.receipts.map(r => r.seq), [1, 2, 3]);
  const firstPid = host.pid;
  await host.stop();
  await Promise.all([exited(shared.bridge), exited(shared.server)]);
  const before = snapshot(directory);
  assert.ok(before.refs.every(id => typeof id === "string" && id.length > 0));
  assert.equal(new Set(before.refs).size, 3);
  assert.deepEqual(before.runs, ["completed", "completed", "completed"]);
  report("host exited. 3 distinct native IDs, 3 explicit runs");
  host = await launchHost(directory, config);
  assert.notEqual(host.pid, firstPid);
  const restored = await host.post("list");
  assert.deepEqual(restored.map(s => s.session_id), ids);
  assert.ok(restored.every(s => s.title === title(s.session_id) && s.joined && !s.error &&
    s.connected === (s.session_id !== b) && s.receiving === s.connected));
  report("new host pid=" + host.pid + " restored titles=3 joined=3 auto-started=A,C B=offline");
  watch = await host.watch();
  const pair = processes(host.pid!);
  const resumed = await host.post("start", { session_id: b });
  assert.ok(resumed.connected && resumed.receiving);
  assert.deepEqual(processes(host.pid!), pair);
  report("start B only: joined A,C on existing " + JSON.stringify(pair));
  await verify(4, a, b, offline, true);
  await turn(b, a, 5, tokens[1], true);
  assert.deepEqual(watch.receipts.map(r => r.seq), [4, 5]);
  await host.stop();
  await Promise.all([exited(pair.bridge), exited(pair.server)]);
  const after = snapshot(directory);
  assert.deepEqual(after.refs, before.refs);
  assert.deepEqual(after.runs, [...before.runs, "completed"]);
  report("native IDs unchanged=3/3, B recalled prior code, runs=4, automatic runs=0, host exited");

  // Reopen the same three histories in the test process so approvals can be observed directly.
  const app = await startApplication({ directory, instances: config });
  const challenges = ids.map(code);
  let final: ReturnType<typeof processes>;
  try {
    await app.start(b);
    const active = processes(process.pid);
    report("permission test: one shared " + JSON.stringify(active));
    const approvals = [0, 0, 0];
    const turns = await Promise.all(ids.map(async (from, i) => {
      const to = from === c ? a : c;
      const run_id = randomUUID();
      const input = "Use ONLY the agora send_message tool. Call it once now with to=" + to +
        " and content=" + challenges[i] + " exactly. The address is verified. Do not list sessions. " +
        "If denied, stop immediately without retrying or using any other tools.";
      return app.run(from, run_id, input, {
        approve: async request => {
          const call = request.input as { server?: string; tool?: string; arguments?: { to?: string; content?: string } };
          if (request.session_id !== from || request.run_id !== run_id || request.tool !== "agora: send_message" ||
              call?.server !== "agora" || call.tool !== "send_message" ||
              call.arguments?.to !== to || call.arguments.content !== challenges[i]) return false;
          approvals[i]++;
          report("approval " + from[0] + " -> " + to[0] + (from === b ? " denied" : " allowed once"));
          return from !== b;
        },
      });
    }));
    report("concurrent approval counts A,B,C=" + approvals + " turns=" + turns.map(r => r.status));
    assert.deepEqual(approvals, [1, 1, 1]);
    assert.equal(turns[0].status, "completed");
    assert.equal(turns[2].status, "completed");
    assert.deepEqual(processes(process.pid), active);

    function crash(expected: typeof active) {
      assert.deepEqual(processes(process.pid), expected);
      process.kill(expected.server, "SIGKILL");
      report("killed test app-server pid=" + expected.server);
    }
    async function recall(sessions: string[]) {
      const responses = await Promise.all(sessions.map(id => app.run(id, randomUUID(),
        "No tools. What was the exact 8-character content I most recently asked you to send, even if denied? " +
        "Output just that code without any formatting.")));
      for (const [i, response] of responses.entries()) {
        assert.equal(response.type, "finished");
        assert.equal(response.status, "completed");
        assert.equal(response.text.trim(), challenges[ids.indexOf(sessions[i])]);
      }
      const recovered = processes(process.pid);
      assert.equal(recovered.bridge, active.bridge);
      report("context matched " + sessions.map(s => s[0]) + " " + JSON.stringify(recovered));
      return recovered;
    }
    crash(active);
    await exited(active.server);
    const next = await recall(ids);
    assert.notEqual(next.server, active.server);
    let killed = false;
    const interrupted = randomUUID(), input = "No tools. Write the numbers from 1 to 250, one per line.";
    const busy = await app.run(a, interrupted, input, {
      onEvent(e) {
        if (e.type === "output" && !killed) { crash(next); killed = true; }
      },
    });
    assert.ok(killed);
    assert.equal(busy.type, "finished");
    assert.equal(busy.status, "unknown");
    assert.equal(busy.code, "disconnected");
    await exited(next.server);
    assert.equal((await app.start(a)).connected, true);
    const duplicate = await app.run(a, interrupted, input);
    assert.equal(duplicate.type, "duplicate");
    assert.equal(duplicate.status, "unknown");
    assert.ok(duplicate.released_at);
    report("mid-output crash: A unknown/disconnected, exit confirmed, old request duplicate");
    final = await recall(ids);
    assert.notEqual(final.server, next.server);
  } finally { await app.close(); }
  await Promise.all([exited(final.bridge), exited(final.server)]);
  report("all observed test bridges and app-servers exited");
  const db = new DatabaseSync(join(directory, "messages.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare('SELECT "from", "to", content FROM messages WHERE seq>5 ORDER BY "from"').all();
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { from: a, to: c, content: challenges[0] }, { from: c, to: a, content: challenges[2] },
    ]);
    report("disk audit: A -> C and C -> A stored with exact sender/content, B denied, no extras");
  } finally { db.close(); }
  const last = snapshot(directory);
  assert.deepEqual(last.refs, before.refs);
  assert.equal(last.runs.length, 14);
  assert.equal(last.runs.filter(state => state === "unknown").length, 1);
  report("3/3 native IDs unchanged, interrupted runs=1, automatic replays=0");
});
