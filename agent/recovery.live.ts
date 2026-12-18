// Opt-in only. Real credentials and models, no tool approvals. Shared Codex crashes are also tested in application/live.ts.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acp } from "./adapters/acp.ts";
import { claudeSdk } from "./adapters/claude-sdk.ts";
import { AgentRuntime } from "./runtime.ts";
import { setting } from "../naming.ts";

const agent = setting("RECOVERY_AGENT");
test("real " + agent + " timeout, cancel, crash, durable deduplication and native resume", {
  timeout: 420_000, skip: agent !== "codex" && agent !== "claude",
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-recover-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const driver = agent === "claude" ? claudeSdk() : acp({
    agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
    env: {
      INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
      CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
      ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}),
    },
  });
  // Count actual entries into execute, including after reopening the database.
  const calls: string[] = [];
  const connect = driver.connect!;
  driver.connect = session => {
    const link = connect(session);
    const execute = link.execute.bind(link);
    link.execute = ctx => { calls.push(ctx.run.run_id); return execute(ctx); };
    return link;
  };
  const children: ChildProcess[] = [];
  const capture = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => children.push(child));
  };
  subscribe("child_process", capture);
  t.after(() => unsubscribe("child_process", capture));
  function crash() {
    const live = children.filter(c => c.exitCode === null && c.signalCode === null);
    assert.equal(live.length, 1);
    const pid = live[0].pid!;
    const ps = (...args: string[]) => execFileSync("ps", args, { encoding: "utf8" }).trim();
    assert.equal(Number(ps("-p", String(pid), "-o", "ppid=")), process.pid);
    let target = pid;
    if (agent === "codex") {
      const apps = ps("-axo", "pid=,ppid=,comm=").split("\n").map(row => row.trim().split(/\s+/, 3))
        .filter(([, parent, name]) => Number(parent) === pid && name.split("/").pop() === "codex");
      assert.equal(apps.length, 1);
      target = Number(apps[0][0]);
      const args = ps("-p", String(target), "-o", "ppid=,command=");
      assert.ok(Number(args.split(/\s+/)[0]) === pid && /\bcodex\s+app-server\b/.test(args));
    } else assert.ok(live[0].spawnargs.includes("--output-format") && live[0].spawnargs.includes("stream-json"));
    process.kill(target, "SIGKILL");
    console.log("killed owned " + agent + " pid=" + target);
  }
  const open = (timeoutMs = 90_000) => new AgentRuntime(join(dir, "runtime.sqlite3"), new Map([["one", driver]]), { timeoutMs });
  const session_id = "test-" + randomUUID(), token = randomUUID().slice(0, 8);
  let rt = open();
  t.after(async () => {
    try { await rt.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  rt.open(session_id, "one", cwd);
  async function check(run_id: string, input: string) {
    const r = await rt.run({ session_id, run_id, input });
    assert.equal(r.type, "finished");
    assert.equal(r.status, "completed", "code" in r ? r.code : r.status);
    assert.ok(r.text.trim() === token, "unexpected native context");
  }
  await check("seed", "No tools. Remember this verification code and reply only with it: " + token);
  const ref = rt.session(session_id).external_ref;
  assert.ok(ref);
  console.log("seed verified, native ID prefix=" + ref.slice(0, 8));
  await rt.close();
  rt = open(12_000);
  for (const run_id of ["timeout", "cancel", "crash"]) {
    await rt.start(session_id);
    const request = { session_id, run_id, input: "Test " + randomUUID() +
      ". No tools. Immediately print every number from 1 to 2000, one per line. Do not skip or abbreviate." };
    const start = performance.now();
    let chunks = 0, triggered = false, failure: unknown;
    const result = await rt.run(request, { onEvent(event) {
      if (event.type !== "output" || !event.text || ++chunks > 1) return;
      try {
        if (run_id === "cancel") triggered = rt.cancel(run_id);
        if (run_id === "crash") { crash(); triggered = true; }
      } catch (error) { failure = error; }
    } });
    if (failure) throw failure;
    const row = rt.inspect(run_id)!;
    console.log(run_id, Math.round(performance.now() - start) + "ms", "chunks=" + chunks,
      row.status, row.error_code, "released=" + !!row.released_at);
    assert.equal(result.type, "finished");
    assert.ok(run_id === "timeout" || triggered);
    assert.equal(row.status, run_id === "cancel" ? "cancelled" : "unknown");
    assert.equal(row.error_code, run_id === "cancel" ? null : run_id === "timeout" ? "timeout" : "disconnected");
    assert.ok(row.released_at);
    assert.equal((await rt.run(request)).type, "duplicate");
    if (run_id !== "cancel") { await rt.close(); rt = open(); }
    assert.equal((await rt.run(request)).type, "duplicate");
    assert.equal(calls.filter(id => id === run_id).length, 1);
    await check("after-" + run_id, "No tools. What was the original verification code? Output only the 8-character code.");
    assert.equal(rt.session(session_id).external_ref, ref);
    assert.deepEqual(rt.inspect(run_id), row);
    console.log(run_id, "duplicate x2, execute x1, original native ID and verification code matched");
  }
  assert.equal(calls.length, 7);
  console.log("execute=" + calls.join(","));
});
