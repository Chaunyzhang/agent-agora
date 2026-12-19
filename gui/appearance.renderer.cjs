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
const defaults = {
  theme: "light", layout: "standard", effect: "css", performance: "auto", shell: "classic", background: "plain", pages: {},
};
const custom = {
  theme: "dark", layout: "compact", effect: "webgl", performance: "eco", shell: "classic", background: "plain",
  pages: { contacts: { view: "list", palette: "skin" } },
};
const stored = value => ({ value: { value, dropped: false } });

require("./window-fixture.cjs")(null, async ({ win, read, until, home }) => {
  ipcMain.handle = handle;
  const view = win.webContents;
  const profile = app.getPath("userData");
  const file = join(profile, name);
  const files = () => readdirSync(profile).filter(entry => entry.startsWith(name));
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
  assert.deepEqual(surface, { methods: 32, appearance: "function function", node: "undefined undefined undefined" },
    "页面只应拿到具名桌面方法，没有 Node 能力");

  rmSync(file, { force: true });
  assert.deepEqual(await call("readAppearance"), stored({}));
  assert.deepEqual(files(), [], "读取不应创建文件");

  assert.deepEqual(await call("saveAppearance", custom), { value: custom });
  assert.deepEqual(files(), [name]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 2, ...custom });
  assert.deepEqual(await call("readAppearance"), stored(custom));

  const before = readFileSync(file, "utf8");
  // 主进程只核对格式。格式合规的未知编号（如 system、webgl2）由页面判断，见下方的界面检查。
  const invalid = [[], [null], ["dark"], [{}], [{ theme: "dark" }], [{ ...custom, theme: "System" }],
    [{ ...custom, effect: "webgl 2" }], [{ ...custom, path: join(home, name) }],
    [{ ...custom, pages: { contacts: { view: "list", palette: "skin", file: join(home, name) } } }],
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
  assert.deepEqual(await handlers["appearance-read"]({ sender: view, senderFrame: view.mainFrame }), stored(custom));

  const loaded = once(view, "did-finish-load");
  view.reload();
  await loaded;
  assert.deepEqual(await call("readAppearance"), stored(custom), "页面重载后仍读到已保存的偏好");

  writeFileSync(file, "{");
  assert.deepEqual(await call("readAppearance"), { error: "appearance_unreadable" });
  assert.equal(readFileSync(file, "utf8"), "{", "读取不应改写损坏的文件");
  const next = { ...defaults, effect: "canvas", performance: "high" };
  assert.deepEqual(await call("saveAppearance", next), { value: next });
  assert.deepEqual(await call("readAppearance"), stored(next));
  assert.deepEqual(files(), [name], "不应留下临时文件");

  // 页面逐项采用已存偏好。改文件后重载窗口，从 body 标记和设置里的提示核对实际生效的选择。
  const look = () => read(() => ({
    theme: document.body.dataset.theme, layout: document.body.dataset.layout,
    performance: document.body.dataset.performance,
    notice: document.querySelector(".preferences > small[role='status']")?.textContent ?? "",
  }));
  const reopen = async (content, theme) => {
    writeFileSync(file, content);
    const reloaded = once(view, "did-finish-load");
    view.reload();
    await reloaded;
    await until(expected => document.body.dataset.theme === expected, theme);
    return look();
  };
  // 旧版的四项文件：全部生效，没有提示。
  assert.deepEqual(await reopen(JSON.stringify({ theme: "dark", layout: "compact", effect: "webgl", performance: "eco" }), "dark"),
    { theme: "dark", layout: "compact", performance: "eco", notice: "" });
  // 一项不认识：只有这一项回到默认，其余照常生效，提示一次。
  const partly = await reopen(JSON.stringify({ version: 2, ...custom, layout: "wide" }), "dark");
  assert.deepEqual({ ...partly, notice: "" }, { theme: "dark", layout: "standard", performance: "eco", notice: "" });
  assert.match(partly.notice, /有几项无法识别.*其余照常生效/);
  // 格式不符的项由主进程丢弃，页面同样只退回这一项。
  const malformed = await reopen(JSON.stringify({ ...custom, performance: "Eco!", script: "alert(1)" }), "dark");
  assert.deepEqual({ ...malformed, notice: "" }, { theme: "dark", layout: "compact", performance: "auto", notice: "" });
  assert.match(malformed.notice, /有几项无法识别/);
  // 一个页面的视图和配色各自恢复：配色损坏保住树状视图，视图损坏保住雾蓝配色；消息页和全局各项不变，提示一次，不改写文件。
  const pageLook = async entry => {
    await read(id => document.querySelector("#" + id).click(), entry);
    await until(id => document.body.dataset.entry === id, entry);
    return read(() => ({ palette: document.body.dataset.palette, view: document.querySelector("#directory").dataset.view }));
  };
  for (const [contacts, expected] of [
    [{ view: "tree", palette: null }, { palette: "skin", view: "tree" }],
    [{ view: 7, palette: "mist" }, { palette: "mist", view: "list" }],
    [{ view: "grid", palette: "mist" }, { palette: "mist", view: "list" }],
  ]) {
    const content = JSON.stringify({ version: 2, ...custom, pages: { contacts, messages: { view: "list", palette: "mist" } } });
    const recovered = await reopen(content, "dark");
    assert.deepEqual({ ...recovered, notice: "" }, { theme: "dark", layout: "compact", performance: "eco", notice: "" });
    assert.match(recovered.notice, /有几项无法识别.*其余照常生效/, JSON.stringify(contacts));
    assert.equal((await pageLook("messages")).palette, "mist", "消息页不受影响");
    assert.deepEqual({ ...(await pageLook("contacts")) }, expected, JSON.stringify(contacts));
    assert.equal(readFileSync(file, "utf8"), content, "读取不应改写文件");
  }
  await read(() => document.querySelector("#messages").click());
  await until(() => document.body.dataset.entry === "messages");

  // 整份无法解析：全部回到默认并提示。
  await reopen("{", "light");
  // 默认外观在读取之前就已生效，等提示出现才算读完。
  await until(() => document.querySelector(".preferences > small[role='status']")?.textContent !== "");
  const damaged = await look();
  assert.deepEqual({ ...damaged, notice: "" }, { theme: "light", layout: "standard", performance: "auto", notice: "" });
  assert.match(damaged.notice, /无法识别，当前使用默认外观/);
  assert.equal(readFileSync(file, "utf8"), "{", "页面读取不应改写文件");

  assert.equal(existsSync(join(home, name)), false, "外观偏好不应写进产品目录");
  console.log("外观偏好经真实窗口读写：空选择、保存、重载后保留、非法参数、非本页来源、旧格式、未知编号和损坏文件均按约定处理，只写 Electron 用户目录。");
});
