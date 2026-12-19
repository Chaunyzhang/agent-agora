// 外观偏好的隔离测试。只读写本次临时目录，不启动 Electron，不接触产品数据。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appearanceStore, checkAppearance } from "../appearance-store.js";

const file = "appearance.json";
const defaults = {
  theme: "light", layout: "standard", effect: "css", performance: "auto", shell: "classic", background: "plain", pages: {},
};
const custom = {
  theme: "dark", layout: "compact", effect: "webgl", performance: "eco", shell: "classic", background: "plain",
  pages: { contacts: { view: "list", palette: "skin" } },
};
// 页面目前登记的全部选项。主进程不核对名单，这里逐项确认都能原样保存和读回。
const options = {
  theme: ["light", "dark"],
  layout: ["standard", "compact"],
  effect: ["css", "canvas", "webgl", "auto"],
  performance: ["auto", "eco", "balanced", "high"],
  shell: ["classic"],
  background: ["plain"],
};
// 从未保存过时读到空选择，由页面用默认值补齐。
const empty = { value: {}, dropped: false };
const stored = value => ({ value, dropped: false });
const onDisk = value => ({ version: 2, ...value });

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

// 原条件是首次读取返回默认值。默认值改由页面按登记清单给出，主进程不再知道具体选项，这里改为返回空选择。
test("首次读取返回空选择，不创建目录或文件，返回值互不影响", async t => {
  const root = temp(t);
  const profile = join(root, "profile");
  const store = appearanceStore(() => profile);
  const first = await store.read();
  assert.deepEqual(first, empty);
  first.value.theme = "dark";
  assert.deepEqual(await store.read(), empty);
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
  assert.deepEqual(JSON.parse(readFileSync(join(profile, file), "utf8")), onDisk(custom), "保存时带格式版本号");
  if (process.platform !== "win32") assert.equal(statSync(join(profile, file)).mode & 0o777, 0o600);
  assert.deepEqual(await appearanceStore(() => profile).read(), stored(custom));
});

test("每个字段的每个合法选项都能保存并读回", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  for (const [field, values] of Object.entries(options)) {
    for (const value of values) {
      const next = { ...defaults, [field]: value };
      assert.deepEqual(await store.save(next), next);
      assert.deepEqual(await store.read(), stored(next));
    }
  }
  const pages = {};
  for (let index = 0; index < 32; index += 1) pages[`page-${index}`] = { view: `view-${index}`, palette: "skin" };
  for (const next of [{ ...defaults, pages }, { ...defaults, pages: { messages: { view: "list", palette: "warm" } } }]) {
    assert.deepEqual(await store.save(next), next);
    assert.deepEqual(await store.read(), stored(next));
  }
  assert.deepEqual(readdirSync(root), [file]);
});

// 主进程只核对编号格式，不核对名单。格式合规但页面不认识的编号可以保存，由页面在读取时逐项退回默认。
// 原先这些编号在主进程被拒绝；它们在页面侧的退回由视觉测试「偏好：……逐项回到默认」核对。
test("格式合规的编号一律可保存，是否认识由页面判断", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  const unknown = [
    { ...defaults, theme: "system" }, { ...defaults, layout: "wide" }, { ...defaults, effect: "canvas2d" },
    { ...defaults, effect: "webgl2" }, { ...defaults, performance: "max" }, { ...defaults, shell: "top-nav" },
    { ...defaults, background: "stars" }, { ...defaults, theme: "a".repeat(32) },
  ];
  for (const value of unknown) {
    assert.deepEqual(await store.save(value), value);
    assert.deepEqual(await store.read(), stored(value));
  }
});

test("非法偏好和多余参数一律拒绝，不写入也不覆盖已有偏好", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  await store.save(custom);
  const before = readFileSync(join(root, file), "utf8");

  let touched = false;
  const getter = { ...defaults };
  Object.defineProperty(getter, "theme", { enumerable: true, get() { touched = true; return "dark"; } });
  class Preference {
    theme = "dark"; layout = "compact"; effect = "css"; performance = "auto"; shell = "classic"; background = "plain";
    pages = {};
  }
  const { performance: _dropped, ...partial } = defaults;
  const { theme: _theme, layout: _layout, effect: _effect, performance: _performance, ...newOnly } = defaults;
  const legacy = { theme: "dark", layout: "compact", effect: "webgl", performance: "eco" };
  const page = { view: "list", palette: "skin" };
  const pageGetter = { view: "list" };
  Object.defineProperty(pageGetter, "palette", { enumerable: true, get() { touched = true; return "skin"; } });
  const crowded = {};
  for (let index = 0; index < 33; index += 1) crowded[`page-${index}`] = page;
  const invalid = [
    undefined, null, "dark", 1, true, [], Object.values(defaults), JSON.stringify(defaults),
    {}, { theme: "dark" }, partial, newOnly,
    // 保存必须给出完整的选择。旧的四项格式只用于读取。
    legacy,
    { ...defaults, theme: "Dark" }, { ...defaults, theme: "" }, { ...defaults, theme: "a".repeat(33) },
    { ...defaults, theme: "1dark" }, { ...defaults, theme: "dark_mode" }, { ...defaults, theme: "dark mode" },
    { ...defaults, theme: "../dark" }, { ...defaults, shell: "-classic" }, { ...defaults, background: "url(x)" },
    { ...defaults, theme: ["dark"] }, { ...defaults, layout: 1 }, { ...defaults, effect: null },
    { ...defaults, performance: true }, { ...defaults, theme: new String("dark") },
    { ...defaults, shell: undefined }, { ...defaults, background: {} },
    // 按页面的选择：只认编号作键、恰好两个编号字段的普通对象，最多 32 页。
    { ...defaults, pages: null }, { ...defaults, pages: [] }, { ...defaults, pages: "contacts" },
    { ...defaults, pages: crowded }, { ...defaults, pages: { Contacts: page } }, { ...defaults, pages: { "": page } },
    { ...defaults, pages: { __proto__: null, "../x": page } }, { ...defaults, pages: { contacts: null } },
    { ...defaults, pages: { contacts: {} } }, { ...defaults, pages: { contacts: { view: "list" } } },
    { ...defaults, pages: { contacts: { ...page, css: "x" } } }, { ...defaults, pages: { contacts: { ...page, view: "List" } } },
    { ...defaults, pages: { contacts: { ...page, palette: 1 } } }, { ...defaults, pages: { contacts: [page] } },
    { ...defaults, pages: { contacts: pageGetter } }, { ...defaults, pages: { [Symbol("x")]: page } },
    { ...defaults, pages: Object.create({ contacts: page }) }, { ...defaults, pages: { contacts: Object.create(page) } },
    // 路径、脚本、样式正文和产品权限字段都不属于外观偏好。
    { ...defaults, path: "/tmp/appearance.json" }, { ...defaults, file: "../product.db" },
    { ...defaults, css: "body{display:none}" }, { ...defaults, script: "alert(1)" },
    { ...defaults, can_manage: true }, { ...defaults, peer_turns: 32 },
    { ...defaults, [Symbol("extra")]: "x" },
    JSON.parse(JSON.stringify(defaults).slice(0, -1) + ',"__proto__":{"path":"/tmp"}}'),
    { ...defaults, version: 2 },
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
  assert.deepEqual(await store.read(), stored(custom));
});

test("校验结果是只含规定字段的新对象", () => {
  const bare = Object.assign(Object.create(null), custom);
  const checked = checkAppearance(bare);
  assert.deepEqual(checked, custom);
  assert.deepEqual(Object.keys(checked), ["theme", "layout", "effect", "performance", "shell", "background", "pages"]);
  assert.equal(Object.getPrototypeOf(checked), Object.prototype);
  assert.notEqual(checked.pages, custom.pages);
  assert.notEqual(checked.pages.contacts, custom.pages.contacts);
  assert.deepEqual(checkAppearance(Object.freeze({ ...defaults })), defaults);
  assert.throws(() => checkAppearance({ ...defaults, extra: 1 }), { message: "invalid_request" });
});

test("保存内容在调用当下确定，之后改动原对象不影响结果", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  const input = { ...custom, pages: { contacts: { ...custom.pages.contacts } } };
  const pending = store.save(input);
  input.theme = "light";
  input.path = "/tmp";
  input.pages.contacts.view = "cards";
  input.pages.messages = { view: "list", palette: "skin" };
  assert.deepEqual(await pending, custom);
  assert.deepEqual(await store.read(), stored(custom));
});

test("连续读写按调用顺序生效，最后一次保存留在磁盘上", async t => {
  const root = temp(t);
  const store = appearanceStore(() => root);
  const sequence = [custom, defaults, { ...defaults, effect: "canvas" }, { ...custom, performance: "high" }];
  const first = store.save(sequence[0]);
  const seen = store.read();
  const rest = sequence.slice(1).map(value => store.save(value));
  assert.deepEqual(await seen, stored(sequence[0]));
  assert.deepEqual(await Promise.all([first, ...rest]), sequence);
  assert.deepEqual(await store.read(), stored(sequence.at(-1)));
  assert.deepEqual(readdirSync(root), [file]);
});

// 原条件把缺字段、未知编号和多余字段的文件也整份判为无法读取。现在只有整份无法解析时才报错；
// 字段级的问题改为逐项丢弃并标出，其余选择照常读出，见下一条测试。
test("已存文件整份损坏时明确报错并保留原文件，重新保存后恢复", async t => {
  const broken = ["", "{", "null", "[]", '"dark"', "1", "true", "\u0000\u0001", JSON.stringify([defaults])];
  for (const text of broken) {
    const root = temp(t);
    writeFileSync(join(root, file), text);
    const store = appearanceStore(() => root);
    await rejects(store.read(), "appearance_unreadable");
    assert.equal(readFileSync(join(root, file), "utf8"), text);
    assert.deepEqual(readdirSync(root), [file]);
    assert.deepEqual(await store.save(custom), custom);
    assert.deepEqual(await store.read(), stored(custom));
    assert.deepEqual(readdirSync(root), [file]);
  }
});

test("已存文件逐项读取：旧的四项照常读出，格式不符或多余的项只丢弃这一项并标出，不改动原文件", async t => {
  const legacy = { theme: "dark", layout: "compact", effect: "webgl", performance: "eco" };
  const cases = [
    // 旧版只有四项，也没有版本号。缺的项从未保存过，不算问题。
    [legacy, stored(legacy)],
    [onDisk(custom), stored(custom)],
    [{ version: 2 }, empty],
    [{ theme: "dark" }, stored({ theme: "dark" })],
    // 格式合规的未知编号照常交给页面，由页面判断。
    [{ ...legacy, effect: "webgl2" }, stored({ ...legacy, effect: "webgl2" })],
    [{ ...legacy, theme: "Dark" }, { value: { layout: "compact", effect: "webgl", performance: "eco" }, dropped: true }],
    [{ ...legacy, layout: 1, shell: null }, { value: { theme: "dark", effect: "webgl", performance: "eco" }, dropped: true }],
    [{ ...legacy, path: "/tmp" }, { value: legacy, dropped: true }],
    [{ ...legacy, css: "body{display:none}", can_manage: true }, { value: legacy, dropped: true }],
    [{ ...legacy, version: "2" }, { value: legacy, dropped: true }],
    [{ ...legacy, version: 0 }, { value: legacy, dropped: true }],
    [{ ...legacy, version: 3 }, stored(legacy)],
    [{ ...legacy, pages: [] }, { value: legacy, dropped: true }],
    [{ ...legacy, pages: { contacts: { view: "cards", palette: "skin" }, Messages: { view: "list", palette: "skin" } } },
      { value: { ...legacy, pages: { contacts: { view: "cards", palette: "skin" } } }, dropped: true }],
    // 原预期是多一个字段就丢掉整页。复审 05 要求视图和配色各自恢复：仍丢弃多出的 css 并标出，
    // 但同页合法的视图和配色照常交给页面。
    [{ ...legacy, pages: { contacts: { view: "cards", palette: "skin", css: "x" }, messages: { view: "list", palette: "skin" } } },
      { value: { ...legacy, pages: { contacts: { view: "cards", palette: "skin" }, messages: { view: "list", palette: "skin" } } },
        dropped: true }],
    // 配色损坏保住视图，视图损坏保住配色；其他页面和全局各项不变。
    [{ ...legacy, pages: { contacts: { view: "tree", palette: null }, messages: { view: "list", palette: "mist" } } },
      { value: { ...legacy, pages: { contacts: { view: "tree" }, messages: { view: "list", palette: "mist" } } }, dropped: true }],
    [{ ...legacy, pages: { contacts: { view: 7, palette: "mist" }, messages: { view: "list", palette: "mist" } } },
      { value: { ...legacy, pages: { contacts: { palette: "mist" }, messages: { view: "list", palette: "mist" } } }, dropped: true }],
    [{ ...legacy, pages: { contacts: { view: "Tree!" } } },
      { value: { ...legacy, pages: {} }, dropped: true }],
    [{ ...legacy, pages: { contacts: { palette: "mist", css: "x" } } },
      { value: { ...legacy, pages: { contacts: { palette: "mist" } } }, dropped: true }],
    // 两项都不可用时整页丢弃。
    [{ ...legacy, pages: { contacts: { view: null, palette: 1 }, messages: { view: "list", palette: "mist" } } },
      { value: { ...legacy, pages: { messages: { view: "list", palette: "mist" } } }, dropped: true }],
    [{ ...legacy, pages: { contacts: [], messages: { view: "list", palette: "mist" } } },
      { value: { ...legacy, pages: { messages: { view: "list", palette: "mist" } } }, dropped: true }],
    // 格式合规但未登记的选项（如 grid、ocean）照常交给页面，由页面按登记清单退回默认。
    [{ ...legacy, pages: { contacts: { view: "grid", palette: "ocean" } } },
      stored({ ...legacy, pages: { contacts: { view: "grid", palette: "ocean" } } })],
  ];
  for (const [content, expected] of cases) {
    const root = temp(t);
    const text = JSON.stringify(content);
    writeFileSync(join(root, file), text);
    const store = appearanceStore(() => root);
    assert.deepEqual(await store.read(), expected, text);
    assert.equal(readFileSync(join(root, file), "utf8"), text, "读取不改写原文件");
  }

  const root = temp(t);
  const text = '{"theme":"dark","__proto__":{"path":"/tmp"},"layout":"compact"}';
  writeFileSync(join(root, file), text);
  const read = await appearanceStore(() => root).read();
  assert.deepEqual(read, { value: { theme: "dark", layout: "compact" }, dropped: true });
  assert.equal(Object.getPrototypeOf(read.value), Object.prototype);

  const many = {};
  for (let index = 0; index < 40; index += 1) many[`page-${index}`] = { view: "list", palette: "skin" };
  writeFileSync(join(root, file), JSON.stringify({ pages: many }));
  const limited = await appearanceStore(() => root).read();
  assert.equal(Object.keys(limited.value.pages).length, 32);
  assert.equal(limited.dropped, true);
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
  assert.deepEqual(await store.read(), empty);
  assert.deepEqual(readdirSync(two), []);
  current = one;
  assert.deepEqual(await store.read(), stored(custom));
});
