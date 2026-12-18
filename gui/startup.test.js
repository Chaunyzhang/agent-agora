import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { configureDesktop, desktopHome } from "./startup.js";

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-gui-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("从 gui 启动与产品后台共用项目根目录，其他启动目录原样使用", t => {
  const env = { HUBDEK_HOME: "custom" };
  assert.equal(desktopHome(import.meta.dirname, env), join(dirname(import.meta.dirname), "custom"));
  const root = temp(t);
  assert.equal(desktopHome(root, env), join(root, "custom"));
  assert.deepEqual(readdirSync(root), []);
});

test("默认目录固定，启动时不探测其他目录或创建数据", t => {
  const root = temp(t);
  mkdirSync(join(root, ".other"));
  assert.equal(desktopHome(root, { OTHER_HOME: root }), join(root, ".hubdek"));
  assert.deepEqual(readdirSync(root), [".other"]);
});

test("空目录设置明确报错", t => {
  const root = temp(t);
  for (const value of ["", "  "]) {
    assert.throws(() => desktopHome(root, { HUBDEK_HOME: value }), { message: "invalid_home" });
  }
  assert.deepEqual(readdirSync(root), []);
});

test("Electron 使用 Hubdek 名称，保留显式指定的偏好路径", () => {
  const app = { name: "", setPath: () => assert.fail("unexpected path override") };
  configureDesktop(app);
  assert.equal(app.name, "Hubdek");
});
