import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { brand, dataHome, mcpAccess, mcpProfile, setting } from "../naming.ts";
import { serve } from "./api.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("新目录使用 .hubdek，原目录保留，双目录必须显式选择", async t => {
  const root = temp(t), current = join(root, ".hubdek"), prior = join(root, ".agora");
  assert.equal(dataHome(root, {}), current);
  assert.equal(mcpProfile(current).name, "hubdek");
  mkdirSync(prior, { mode: 0o700 });
  assert.equal(dataHome(root, {}), prior);
  assert.equal(mcpProfile(prior).name, "agora");
  mkdirSync(current, { mode: 0o700 });
  assert.throws(() => dataHome(root, {}), /ambiguous_home/);
  assert.equal(dataHome(root, { HUBDEK_HOME: prior }), prior);
  assert.equal(dataHome(root, { AGORA_HOME: current }), current);
  assert.throws(() => dataHome(root, { AGORA_HOME: prior, HUBDEK_HOME: current }), /conflicting_configuration/);
  assert.throws(() => dataHome(root, { HUBDEK_HOME: "" }), /invalid_home/);
  for (const entry of ["application/api.ts", "product/server.ts"]) {
    await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", entry)],
      { cwd: root, env: {}, timeout: 5000 }), /ambiguous_home/);
  }
  assert.deepEqual(readdirSync(prior), []);
  assert.deepEqual(readdirSync(current), []);
});

test("旧配置仍有效，新旧值冲突时拒绝启动，不混用不同前缀的令牌和地址", () => {
  assert.equal(brand, "Hubdek");
  for (const key of ["ACTIONS", "ACCESS", "INSTANCES", "SOCKET", "DB", "PORT", "LOG_DIR", "COMMUNICATION",
    "RUN_TIMEOUT_MS", "ALLOW_CONTROL", "ALLOW_RECOVERY", "RECOVERY_AGENT", "TEST_AGENT"]) {
    const prior = { ["AGORA_" + key]: "original" };
    assert.equal(setting(key, prior), "original");
    assert.equal(setting(key, { ...prior, ["HUBDEK_" + key]: "original" }), "original");
    assert.throws(() => setting(key, { ...prior, ["HUBDEK_" + key]: "other" }),
      { message: "conflicting_configuration" });
  }
  const url = "http://127.0.0.1:1234/mcp", token = "local-only";
  assert.deepEqual(mcpAccess({ AGORA_MCP_URL: url, AGORA_MCP_TOKEN: token }), { url, token });
  assert.deepEqual(mcpAccess({ HUBDEK_MCP_URL: url, HUBDEK_MCP_TOKEN: token }), { url, token });
  assert.throws(() => mcpAccess({ HUBDEK_MCP_URL: url, AGORA_MCP_TOKEN: token }), /incomplete_mcp_access/);
});

test("自定义目录重启后不切换工具名，不接受伪造的标记链接", async t => {
  const root = temp(t), directory = join(root, "custom");
  const options = { directory, instances: {} };
  const close = await serve(options);
  await close();
  assert.equal(mcpProfile(directory).name, "hubdek");
  assert.equal(mcpProfile(dataHome(root, { AGORA_HOME: directory })).name, "hubdek");
  const reopen = await serve(options);
  await reopen();
  const old = join(root, "old");
  mkdirSync(old, { mode: 0o700 });
  const marker = join(old, ".hubdek-mcp");
  symlinkSync(join(directory, ".hubdek-mcp"), marker);
  await assert.rejects(serve({ directory: old, instances: {} }), /invalid_mcp_profile/);
  assert.ok(!existsSync(join(old, "runtime.sqlite3")));
});
