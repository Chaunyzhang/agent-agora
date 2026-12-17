import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

test("空目录和仅新目录选 .hubdek，旧目录原地使用，两个目录并存须明确指定", t => {
  const root = temp(t), prior = join(root, ".agora"), current = join(root, ".hubdek");
  assert.equal(desktopHome(root, {}), current);
  assert.deepEqual(readdirSync(root), []);
  mkdirSync(prior);
  assert.equal(desktopHome(root, {}), prior);
  mkdirSync(current);
  assert.throws(() => desktopHome(root, {}), { message: "ambiguous_home" });
  assert.equal(desktopHome(root, { HUBDEK_HOME: prior }), prior);
  assert.equal(desktopHome(root, { AGORA_HOME: current }), current);
  assert.equal(desktopHome(root, { HUBDEK_HOME: "alt", AGORA_HOME: "alt" }), join(root, "alt"));
  assert.deepEqual(readdirSync(prior), []);
  assert.deepEqual(readdirSync(current), []);
  const fresh = temp(t);
  mkdirSync(join(fresh, ".hubdek"));
  assert.equal(desktopHome(fresh, {}), join(fresh, ".hubdek"));
});

test("冲突和空配置报错，不回退或新建目录", t => {
  const root = temp(t);
  assert.throws(() => desktopHome(root, { HUBDEK_HOME: "a", AGORA_HOME: "b" }),
    { message: "conflicting_configuration" });
  for (const env of [{ HUBDEK_HOME: "" }, { AGORA_HOME: "  " }]) {
    assert.throws(() => desktopHome(root, env), { message: "invalid_home" });
  }
  assert.deepEqual(readdirSync(root), []);
});

test("Electron 沿用原有偏好，保留自定义路径和已有的 Hubdek 配置", t => {
  const appData = temp(t), current = join(appData, "Hubdek"), prior = join(appData, "agent-agora");
  function launch(userData = current, sessionData = userData, override = false) {
    const paths = { appData, userData, sessionData };
    const app = {
      getPath: name => paths[name],
      setPath(name, value) { paths[name] = value; },
      commandLine: { hasSwitch: key => key === "user-data-dir" && override },
    };
    configureDesktop(app);
    assert.equal(app.name, "Hubdek");
    return [paths.userData, paths.sessionData];
  }
  assert.deepEqual(launch(), [current, current]);
  mkdirSync(prior);
  assert.deepEqual(launch(), [prior, prior]);
  const custom = join(appData, "custom");
  assert.deepEqual(launch(custom), [custom, custom]);
  assert.deepEqual(launch(current, custom), [prior, custom]);
  assert.deepEqual(launch(current, current, true), [current, current]);
  mkdirSync(current);
  writeFileSync(join(current, "Preferences"), "{}");
  assert.deepEqual(launch(), [current, current]);
});
