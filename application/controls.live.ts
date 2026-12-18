// Opt-in. Only synthetic prompts, an empty working directory and one disposable test file.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { serve } from "./api.ts";
import { startApplication } from "./host.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-ctl-"));
  const cwd = join(root, "empty"), directory = join(root, "app");
  mkdirSync(cwd);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { cwd: realpathSync(cwd), directory };
}

test("Codex ACP 管理 CLI 查询、活动流、原生控制与幂等回执", { timeout: 210_000 }, async t => {
  const { directory, cwd } = temp(t);
  const close = await serve({ directory, instances: { codex: {
    adapter: "acp", agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
    env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
      CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
      ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}) },
  } }, allowControl: s => s.session_id === "A" });
  const cli = async (action: string, data: object) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [join(import.meta.dirname, "api.ts"), action, JSON.stringify(data)], { env: { HUBDEK_HOME: directory } });
    return stdout.trim().split("\n").map(line => JSON.parse(line));
  };
  try {
    const [info] = await cli("describe", { instance_id: "codex" });
    assert.equal(info.capabilities.resident, true);
    const session = { session_id: "A" };
    for (const session_id of ["A", "B"]) {
      await cli("open", { session_id, instance_id: "codex", cwd });
      await cli("configure", { session_id, settings: { join_communication: true } });
    }
    await cli("start", session);
    const req = { ...session, run_id: "query", input:
      "Isolated test. Only use hubdek discover once to list other sessions. Do not use other tools. Reply with just the other address.",
      stream: true, allow_communication: true, include_activity: true, timeout_ms: 90_000 };
    const frames = await cli("run", req);
    const result = frames.pop();
    assert.equal(result.status, "completed");
    assert.ok(result.text.includes("B"));
    const events = frames.filter(f => f.type === "activity").map(f => f.activity);
    assert.ok(events.includes("tool"));
    assert.equal((await cli("run", req))[0].type, "duplicate");
    const [state] = await cli("status", session);
    const model = state.actions.find((a: { name: string }) => a.name === "model");
    assert.ok(state.resume && model?.values.length);
    t.diagnostic(JSON.stringify({ state: state.state, resume: state.resume, models: model.values.length,
      events, duplicate: true, text: result.text.slice(0, 32) }));
    // Confirm the advertised current selection or an available session-local choice.
    const value = model.values.includes(model.current) ? model.current : model.values[0];
    const op = { ...session, run_id: "model", control: "model", value };
    assert.equal((await cli("control", op))[0].status, "completed");
    assert.equal((await cli("control", op))[0].type, "duplicate");
    assert.equal((await cli("status", session))[0].actions.find((a: { name: string }) => a.name === "model").current, value);
    t.diagnostic("model control confirmed, duplicate suppressed");
    if (state.actions.some((a: { name: string }) => a.name === "compact")) {
      const [result] = await cli("control", { ...session, run_id: "compact", control: "compact" });
      assert.equal(result.status, "completed");
      t.diagnostic("native compact confirmed");
    } else t.diagnostic("compact not advertised");
  } finally { await close(); }
});

test("Claude SDK 仅批准测试文件的读取，验证活动、重复请求和原会话恢复", { timeout: 210_000 }, async t => {
  const { directory, cwd } = temp(t);
  const path = join(cwd, "probe.txt");
  const proof = randomUUID().slice(0, 8);
  writeFileSync(path, proof);
  const app = await startApplication({ directory, instances: { sdk: {
    adapter: "claude-sdk", native_tools: ["Read"],
    env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
  } } });
  const events: string[] = [];
  const approvals: string[] = [];
  try {
    app.open("B", "sdk", cwd);
    await app.start("B");
    const input = "Local test. Use Read exactly once to read " + path + ". Reply only with the file text.";
    const result = await app.run("B", "read", input, {
      onEvent(event) { if (event.type === "activity") events.push(event.activity); },
      async approve({ session_id, run_id, tool, input }) {
        const ok = session_id === "B" && run_id === "read" && tool === "Read" &&
          (input as { file_path: string }).file_path === path;
        if (ok) approvals.push(tool);
        return ok;
      },
    });
    assert.equal(result.status, "completed", app.inspect("B", "read").error_code ?? undefined);
    assert.ok(result.type === "finished" && result.text.trim() === proof);
    assert.deepEqual(approvals, ["Read"]);
    assert.ok(events.includes("permission"));
    assert.equal((await app.run("B", "read", input)).type, "duplicate");
    const status = app.status("B");
    assert.ok(status.resume);
    await app.stop("B");
    await app.start("B");
    const next = await app.run("B", "recall", "No tools. Repeat the exact verification text from your last answer.");
    assert.ok(next.type === "finished" && next.text.trim() === proof);
    t.diagnostic(JSON.stringify({ approvals, events, duplicate: true, resume: status.resume,
      actions: status.actions.map(a => a.name), originalTextMatched: true }));
  } finally { await app.close(); }
});
