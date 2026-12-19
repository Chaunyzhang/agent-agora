// 外观偏好的隔离测试。只读写本次临时目录，不启动 Electron，不接触产品数据。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appearanceStore, checkAppearance } from "../appearance-store.js";

const file = "appearance.json";
const defaults = { theme: "light", layout: "standard", effect: "css", performance: "auto" };
const custom = { theme: "dark", layout: "compact", effect: "webgl", performance: "eco" };
const options = {
  theme: ["light", "dark"],
  layout: ["standard", "compact"],
  effect: ["css", "canvas", "webgl", "auto"],
  performance: ["auto", "eco", "balanced", "high"],
};

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-appearance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
// 错误只带固定代码，不带系统原文或路径。
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof Error);
  assert.equal(error.message, code);
  return true;
});

test("首次读取返回默认值，不创建目录或文件，返回值互不影响", async t => {
  const root = temp(t);
  const profile = join(root, "profile");
  const store = appearanceStore(() => profile);
  const first = await store.read();
  assert.deepEqual(first, defaults);
  first.theme = "dark";
  assert.deepEqual(await store.read(), defaults);
  assert.equal(existsSync(profile), false);
  assert.deepEqual(readdirSync(root), []);
});

test("保存成功返回偏好对象，只写一个文件，新的读取方仍能读到", async t => {
  const root = temp(t);
  const profile = join(root, "profile");
  const input = { ...custom };
  const saved = await appearanceStore(() => profile).save(input);
  assert.deepEqual(saved, custom);
  assert.notEqual(saved, input);
  assert.deepEqual(readdirSync(profile), [file]);
  assert.deepEqual(JSON.parse(readFileSync(join(profile, file), "utf8")), custom);
  if (process.platform !== "win32") assert.equal(statSync(join(profile, file)).mode & 0o777, 0o600);
  assert.deepEqual(await appearanceStore(() => profile).read(), custom);
});

test("四个字段的每个合法选项都能保存并读回", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  for (const [field, values] of Object.entries(options)) {
    for (const value of values) {
      const next = { ...defaults, [field]: value };
      assert.deepEqual(await store.save(next), next);
      assert.deepEqual(await store.read(), next);
    }
  }
  assert.deepEqual(readdirSync(root), [file]);
});

test("非法偏好和多余参数一律拒绝，不写入也不覆盖已有偏好", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  await store.save(custom);
  const before = readFileSync(join(root, file), "utf8");

  let touched = false;
  const getter = { ...defaults };
  Object.defineProperty(getter, "theme", { enumerable: true, get() { touched = true; return "dark"; } });
  class Preference { theme = "dark"; layout = "compact"; effect = "css"; performance = "auto"; }
  const { performance: _dropped, ...partial } = defaults;
  const invalid = [
    undefined, null, "dark", 1, true, [], Object.values(defaults), JSON.stringify(defaults),
    {}, { theme: "dark" }, partial,
    { ...defaults, theme: "Dark" }, { ...defaults, theme: "system" }, { ...defaults, theme: "" },
    { ...defaults, layout: "wide" }, { ...defaults, effect: "canvas2d" }, { ...defaults, effect: "webgl2" },
    { ...defaults, performance: "max" },
    { ...defaults, theme: ["dark"] }, { ...defaults, layout: 1 }, { ...defaults, effect: null },
    { ...defaults, performance: true }, { ...defaults, theme: new String("dark") },
    // 路径、脚本、样式正文和产品权限字段都不属于外观偏好。
    { ...defaults, path: "/tmp/appearance.json" }, { ...defaults, file: "../product.db" },
    { ...defaults, css: "body{display:none}" }, { ...defaults, script: "alert(1)" },
    { ...defaults, can_manage: true }, { ...defaults, peer_turns: 32 },
    { ...defaults, [Symbol("extra")]: "x" },
    JSON.parse('{"theme":"light","layout":"standard","effect":"css","performance":"auto","__proto__":{"path":"/tmp"}}'),
    Object.create(defaults), Object.assign(Object.create({ path: "/tmp" }), defaults),
    new Preference(), getter,
  ];
  for (const value of invalid) await rejects(store.save(value), "invalid_request");
  assert.equal(touched, false, "校验不应执行调用方的取值函数");

  await rejects(store.save(), "invalid_request");
  await rejects(store.save(defaults, file), "invalid_request");
  await rejects(store.save(defaults, { path: root }), "invalid_request");
  await rejects(store.read(file), "invalid_request");
  await rejects(store.read(undefined), "invalid_request");

  assert.equal(readFileSync(join(root, file), "utf8"), before);
  assert.deepEqual(readdirSync(root), [file]);
  assert.deepEqual(await store.read(), custom);
});

test("校验结果是只含四个字段的新对象", () => {
  const bare = Object.assign(Object.create(null), custom);
  const checked = checkAppearance(bare);
  assert.deepEqual(checked, custom);
  assert.deepEqual(Object.keys(checked), ["theme", "layout", "effect", "performance"]);
  assert.equal(Object.getPrototypeOf(checked), Object.prototype);
  assert.deepEqual(checkAppearance(Object.freeze({ ...defaults })), defaults);
  assert.throws(() => checkAppearance({ ...defaults, extra: 1 }), { message: "invalid_request" });
});

test("保存内容在调用当下确定，之后改动原对象不影响结果", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  const input = { ...custom };
  const pending = store.save(input);
  input.theme = "light";
  input.path = "/tmp";
  assert.deepEqual(await pending, custom);
  assert.deepEqual(await store.read(), custom);
});

test("连续读写按调用顺序生效，最后一次保存留在磁盘上", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  const sequence = [custom, defaults, { ...defaults, effect: "canvas" }, { ...custom, performance: "high" }];
  const first = store.save(sequence[0]);
  const seen = store.read();
  const rest = sequence.slice(1).map(value => store.save(value));
  assert.deepEqual(await seen, sequence[0]);
  assert.deepEqual(await Promise.all([first, ...rest]), sequence);
  assert.deepEqual(await store.read(), sequence.at(-1));
  assert.deepEqual(readdirSync(root), [file]);
});

test("已存文件损坏或不合规时明确报错并保留原文件，重新保存后恢复", async t => {
  const stored = ["", "{", "null", "[]", '"dark"', "\u0000\u0001", JSON.stringify({ theme: "dark" }),
    JSON.stringify({ ...defaults, effect: "webgl2" }), JSON.stringify({ ...defaults, path: "/tmp" })];
  for (const text of stored) {
    const root = temp(t);
    writeFileSync(join(root, file), text);
    const store = appearanceStore(() => root);
    await rejects(store.read(), "appearance_unreadable");
    assert.equal(readFileSync(join(root, file), "utf8"), text);
    assert.deepEqual(readdirSync(root), [file]);
    assert.deepEqual(await store.save(custom), custom);
    assert.deepEqual(await store.read(), custom);
    assert.deepEqual(readdirSync(root), [file]);
  }
});

test("目标不可读写时报固定代码，不留临时文件，不动原有内容", async t => {
  const root = temp(t);
  mkdirSync(join(root, file));
  writeFileSync(join(root, file, "keep"), "x");
  const store = appearanceStore(() => root);
  await rejects(store.read(), "appearance_unreadable");
  await rejects(store.save(custom), "appearance_unsaved");
  assert.deepEqual(readdirSync(root), [file]);
  assert.deepEqual(readdirSync(join(root, file)), ["keep"]);

  const blocker = join(root, "not-a-directory");
  writeFileSync(blocker, "x");
  await rejects(appearanceStore(() => join(blocker, "profile")).save(custom), "appearance_unsaved");
  assert.equal(readFileSync(blocker, "utf8"), "x");
  assert.deepEqual(readdirSync(root).sort(), [file, "not-a-directory"]);
});

test("目录无效时不读写当前工作目录", async () => {
  const relative = "hubdek-appearance-relative-" + process.pid;
  const directories = [() => "", () => relative, () => undefined, () => { throw new Error("/secret/profile"); }];
  for (const directory of directories) {
    const store = appearanceStore(directory);
    await rejects(store.read(), "appearance_unreadable");
    await rejects(store.save(custom), "appearance_unsaved");
  }
  assert.equal(existsSync(relative), false);
  assert.equal(existsSync(file), false);
});

test("用户目录在每次调用时取值", async t => {
  let current;
  const store = appearanceStore(() => current);
  const [one, two] = [temp(t), temp(t)];
  current = one;
  await store.save(custom);
  current = two;
  assert.deepEqual(await store.read(), defaults);
  assert.deepEqual(readdirSync(two), []);
  current = one;
  assert.deepEqual(await store.read(), custom);
});
