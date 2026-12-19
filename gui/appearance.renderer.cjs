// 真实窗口核对外观偏好。只写本次临时的 Electron 用户目录，不监听产品端点，产品目录不落外观文件。
const { app, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

// 记下主进程登记的处理函数，用来模拟非本页来源的调用。
const handlers = {};
const handle = ipcMain.handle;
ipcMain.handle = function(channel, fn) {
  handlers[channel] = fn;
  return handle.call(this, channel, fn);
};

const name = "appearance.json";
const defaults = { theme: "light", layout: "standard", effect: "css", performance: "auto" };
const custom = { theme: "dark", layout: "compact", effect: "webgl", performance: "eco" };

require("./window-fixture.cjs")(null, async ({ win, read, home }) => {
  ipcMain.handle = handle;
  const view = win.webContents;
  const profile = app.getPath("userData");
  const file = join(profile, name);
  const stored = () => readdirSync(profile).filter(entry => entry.startsWith(name));
  // 经页面里的 window.hubdek 调用，成功与拒绝分开带回。
  const call = (method, ...args) => read(async (method, args) => {
    try {
      return { value: await window.hubdek[method](...args) };
    } catch (error) {
      return { error: error.message };
    }
  }, method, args);

  const surface = await read(() => ({
    methods: Object.keys(window.hubdek).length,
    appearance: typeof window.hubdek.readAppearance + " " + typeof window.hubdek.saveAppearance,
    node: [typeof require, typeof process, typeof module].join(" "),
  }));
  assert.deepEqual(surface, { methods: 31, appearance: "function function", node: "undefined undefined undefined" },
    "页面只应拿到具名桌面方法，没有 Node 能力");

  rmSync(file, { force: true });
  assert.deepEqual(await call("readAppearance"), { value: defaults });
  assert.deepEqual(stored(), [], "读取不应创建文件");

  assert.deepEqual(await call("saveAppearance", custom), { value: custom });
  assert.deepEqual(stored(), [name]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), custom);
  assert.deepEqual(await call("readAppearance"), { value: custom });

  const before = readFileSync(file, "utf8");
  const invalid = [[], [null], ["dark"], [{}], [{ theme: "dark" }], [{ ...custom, theme: "system" }],
    [{ ...custom, effect: "webgl2" }], [{ ...custom, path: join(home, name) }],
    [{ ...custom, css: "body{display:none}" }], [{ ...custom, can_manage: true }]];
  for (const args of invalid) {
    assert.deepEqual(await call("saveAppearance", ...args), { error: "invalid_request" }, JSON.stringify(args));
  }
  assert.equal(readFileSync(file, "utf8"), before, "被拒绝的保存不应改动已有偏好");

  // 非本页来源直接进入主进程处理函数，读写都被拒绝。同一函数对本页来源照常工作。
  const foreign = [{ sender: view, senderFrame: null }, { sender: view, senderFrame: { url: view.getURL() } }];
  for (const event of foreign) {
    assert.deepEqual(await handlers["appearance-read"](event), { error: "forbidden" });
    assert.deepEqual(await handlers["appearance-save"](event, defaults), { error: "forbidden" });
  }
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(await handlers["appearance-read"]({ sender: view, senderFrame: view.mainFrame }), { value: custom });

  const loaded = once(view, "did-finish-load");
  view.reload();
  await loaded;
  assert.deepEqual(await call("readAppearance"), { value: custom }, "页面重载后仍读到已保存的偏好");

  writeFileSync(file, "{");
  assert.deepEqual(await call("readAppearance"), { error: "appearance_unreadable" });
  assert.equal(readFileSync(file, "utf8"), "{", "读取不应改写损坏的文件");
  const next = { ...defaults, effect: "canvas", performance: "high" };
  assert.deepEqual(await call("saveAppearance", next), { value: next });
  assert.deepEqual(await call("readAppearance"), { value: next });
  assert.deepEqual(stored(), [name], "不应留下临时文件");

  assert.equal(existsSync(join(home, name)), false, "外观偏好不应写进产品目录");
  console.log("外观偏好经真实窗口读写：默认值、保存、重载后保留、非法参数、非本页来源和损坏文件均按约定处理，只写 Electron 用户目录。");
});
