import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { brand, dataHome, mcpAccess, setting, slug } from "../naming.ts";
import { serve } from "./api.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("目录只取明确配置或项目默认值，空配置拒绝启动", async t => {
  const root = temp(t);
  const neighbor = join(root, ".unrelated");
  mkdirSync(neighbor, { mode: 0o700 });
  assert.equal(dataHome(root, {}), join(root, ".hubdek"));
  assert.equal(dataHome(root, { OTHER_HOME: neighbor }), join(root, ".hubdek"));
  assert.equal(dataHome(root, { HUBDEK_HOME: "data" }), join(root, "data"));
  assert.equal(dataHome(root, { HUBDEK_HOME: neighbor }), neighbor);
  for (const entry of ["application/api.ts", "product/server.ts"]) {
    await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", entry)],
      { cwd: root, env: { HUBDEK_HOME: " " }, timeout: 5000 }), /invalid_home/);
  }
  assert.deepEqual(readdirSync(root), [".unrelated"]);
});

test("工具和配置只有一个名称，令牌和地址成对提供", () => {
  assert.equal(brand, "Hubdek");
  assert.equal(slug, "hubdek");
  for (const key of ["ACTIONS", "ACCESS", "INSTANCES", "SOCKET", "DB", "PORT", "LOG_DIR", "COMMUNICATION",
    "RUN_TIMEOUT_MS", "ALLOW_CONTROL", "ALLOW_RECOVERY", "RECOVERY_AGENT", "TEST_AGENT"]) {
    assert.equal(setting(key, { ["OTHER_" + key]: "foreign" }), undefined);
    assert.equal(setting(key, { ["HUBDEK_" + key]: "local" }), "local");
  }
  const url = "http://127.0.0.1:1234/mcp", token = "local-only";
  assert.deepEqual(mcpAccess({ HUBDEK_MCP_URL: url, HUBDEK_MCP_TOKEN: token }), { url, token });
  assert.throws(() => mcpAccess({ HUBDEK_MCP_URL: url, OTHER_MCP_TOKEN: token }), /incomplete_mcp_access/);
  assert.throws(() => mcpAccess({ HUBDEK_MCP_TOKEN: token }), /incomplete_mcp_access/);
});

test("自定义目录反复启动不写额外的命名文件", async t => {
  const directory = join(temp(t), "custom");
  for (let pass = 0; pass < 2; pass++) {
    const close = await serve({ directory, instances: {} });
    await close();
    assert.deepEqual(readdirSync(directory).sort(), ["application.sqlite3", "messages.sqlite3", "runtime.sqlite3"]);
  }
});
