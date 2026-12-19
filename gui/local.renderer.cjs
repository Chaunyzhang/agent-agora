// 真实窗口，模拟启动器和系统确认结果。只在明确确认后开始监听隔离的产品端点。
const { app, dialog, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { registerHooks } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const base = mkdtempSync(join(tmpdir(), "hd-local-"));
const home = join(base, "data");
mkdirSync(home, { mode: 0o700 });
process.env.HUBDEK_HOME = home;
app.setPath("userData", base);
app.setPath("sessionData", base);
// Chromium 在退出时仍可能写入 Session Storage。只对临时清理的瞬时文件系统错误有限重试。
app.once("quit", () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
const attempts = [], prompts = [], reads = [];
const subscriptions = [], contacts = [];
const profiles = ["claude", "codex"].map(agent => ({ agent, instance_id: agent, available: agent === "codex", enabled: false }));
const status = { state:"empty", version:"one", profiles };
let allow = false, mocked = false, hold, pause;
async function checkpoint(step) {
  if (pause?.step === step) {
    pause.reached.resolve();
    await pause.release.promise;
  }
}
dialog.showMessageBox = async (_win, opts) => {
  prompts.push(opts);
  await checkpoint("confirm");
  return { response: allow ? 1 : opts.cancelId };
};
const server = createServer(async (req, res) => {
  res.setHeader("hubdek-revision", new URL(req.url,"http://localhost").searchParams.get("revision"));
  if (req.method === "GET") {
    subscriptions.push(res);
    for (const type of ["reset", "ready"]) res.write(JSON.stringify({ type, cursor:"test.0" }) + "\n");
    return;
  }
  let raw = "";
  for await (const part of req) raw += part;
  const { action } = JSON.parse(raw);
  reads.push(action);
  res.end(JSON.stringify(action === "recent" ? { conversations: [] } : { contacts, profiles: [profiles[1]] }));
});
globalThis.mockLocal = ({ directory }) => {
  mocked = true;
  assert.equal(directory, home);
  return {
    inspect: async () => {
      if (pause) await checkpoint(++pause.reads === 1 ? "before" : "after");
      return hold ? hold.promise : structuredClone(status);
    },
    apply: async input => {
      attempts.push(input);
      if (status.state === "configured") return { ...status, error: "launch_failed" };
      server.listen(join(home, "product.sock"));
      await once(server, "listening");
      return { ...status, state: "running" };
    },
    start: async () => assert.fail("重开须绑定用户已确认的配置"),
  };
};
const inspectOnly = process.argv.includes("--inspect-only");
if (!inspectOnly) registerHooks({
  load(url, context, next) {
    if (url.endsWith("/product/local-launch.mjs")) return { format: "module", shortCircuit: true,
      source: "export const createLocalLauncher = globalThis.mockLocal;" };
    return next(url, context);
  },
});
async function test() {
  const opened = once(app,"browser-window-created");
  let inspect, start, duringNavigation;
  const handle = ipcMain.handle;
  ipcMain.handle = function(channel, fn) {
    if (channel === "local-inspect") inspect = fn;
    if (channel === "local-start") start = fn;
    if (channel === "local-apply") return handle.call(this, channel, (...args) => {
      const result = fn(...args);
      duringNavigation?.resolve(result);
      return result;
    });
    return handle.call(this, channel, fn);
  };
  await import("./main.js");
  ipcMain.handle = handle;
  const [,win] = await opened;
  const view = win.webContents;
  if (!view.getURL() || view.isLoadingMainFrame()) await once(view,"did-finish-load");
  const run = fn => view.executeJavaScript("(" + fn.toString() + ")()");
  const click = selector => view.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if(!el?.offsetWidth || el.disabled) throw Error("控件不可用 " + ${JSON.stringify(selector)});
    el.click();
  })()`);
  async function until(fn) {
    for (let i = 0; i < 230; i++) { if (await run(fn)) return; await delay(25); }
    assert.fail(String(fn));
  }
  await until(() => document.querySelector("#connection").dataset.state === "offline");
  assert.deepEqual(attempts, []);
  assert.ok(await run(() => !!document.querySelector("#local-connect")), "空白窗口缺少接入入口");
  if (inspectOnly) {
    await click("#local-connect");
    await until(() => !document.querySelector("#local-refresh").disabled);
    const text = await run(() => document.querySelector("#local-dialog").innerText);
    assert.doesNotMatch(text, /\/Users\/|\.sock|token=/);
    assert.ok(text.includes("登录") && text.includes("检测"));
    assert.deepEqual(prompts, []);
    assert.deepEqual(readdirSync(home), []);
    console.log("实际启动器只读检测，空目录仍为空，未触发确认或启动。", text.split("\n").filter(Boolean).slice(0,3));
    return;
  }
  assert.ok(mocked, "只允许在模拟启动器中确认");
  const inspectPage = () => view.mainFrame.executeJavaScript("window.hubdek.localInspect()");
  async function preventJump() {
    const url = view.getURL();
    const started = once(view, "did-start-navigation");
    const prevented = once(view, "will-navigate");
    await view.mainFrame.executeJavaScript(`{
      const a = document.createElement("a");
      a.href = "missing-navigation-target.html";
      a.click();
    }`, true);
    await Promise.all([started, prevented]);
    assert.equal(view.getURL(), url);
  }
  const watchdog = setTimeout(() => { console.error("未完成已拦截跳转核验"); app.exit(4); }, 12000);
  assert.equal((await inspectPage()).state, "empty");
  await preventJump();
  const retained = await inspectPage();
  console.log("原页面阻止跳转后重新诊断", retained.state, retained.error, "主框架加载中", view.isLoadingMainFrame());
  assert.equal(retained.state, "empty");
  // 真实的第二次跳转可能连同第一次重载一起取消。拦截瞬间仍在加载，
  // 此时不能取得授权，停止加载后留下的本地文档才可以重新诊断。
  const waiting = Promise.withResolvers();
  view.session.webRequest.onBeforeRequest((request, next) => {
    if (request.resourceType === "mainFrame") waiting.resolve(next);
    else next({});
  });
  const stopped = once(view, "did-stop-loading");
  view.reload();
  const release = await waiting.promise;
  let atBlock;
  view.once("will-navigate", () => {
    assert.ok(view.isLoadingMainFrame());
    atBlock = inspect({ sender: view, senderFrame: view.mainFrame });
  });
  await preventJump();
  assert.equal((await atBlock).error, "restricted_launch");
  release({});
  await stopped;
  view.session.webRequest.onBeforeRequest(null);
  assert.equal((await inspectPage()).state, "empty", "重载取消、原页保留后应恢复诊断");
  clearTimeout(watchdog);
  // 暂停主文档请求，让旧页面在新导航开始后通过原按钮和 preload 提交。
  const errors = [];
  allow = true;
  for (const when of ["加载后", "提交后", "提交前", "另一次跳转被阻止后"]) {
    await until(() => document.querySelector("#connection").dataset.state === "offline");
    await click("#local-connect");
    await until(() => !!document.querySelector("#local-profiles input[value=codex]"));
    await click("#local-profiles input[value=codex]");
    const previous = view.mainFrame;
    const blocked = Promise.withResolvers();
    duringNavigation = Promise.withResolvers();
    pause = { step:"confirm", reads:0, reached:Promise.withResolvers(), release:Promise.withResolvers() };
    const navigation = once(view, "did-start-navigation");
    const commit = once(view, "did-navigate");
    const finished = once(view, "did-finish-load");
    const count = prompts.length;
    view.session.webRequest.onBeforeRequest((request, next) => {
      if (request.resourceType === "mainFrame") blocked.resolve(next);
      else next({});
    });
    const timeout = setTimeout(() => { console.error("未完成导航间隙核验", when); app.exit(4); }, 12000);
    view.reload();
    await navigation;
    const resume = await blocked.promise;
    if (when === "另一次跳转被阻止后") {
      // 保持真正的重载在途，另行模拟一次被拦截的导航事件，不能使旧页重新获得权限。
      assert.ok(view.isLoadingMainFrame());
      let prevented = false;
      const event = { frame:previous, isMainFrame:true, isSameDocument:false, preventDefault(){ prevented = true; } };
      view.emit("did-start-navigation",event);
      view.emit("will-navigate",event);
      assert.equal(prevented,true);
      assert.ok(view.isLoadingMainFrame(), "主文档重载仍在途");
      assert.equal((await inspectPage()).error, "restricted_launch");
    }
    await previous.executeJavaScript('document.getElementById("local-submit").click()');
    await Promise.race([duringNavigation.promise, pause.reached.promise]);
    if (when !== "提交前") {
      resume({});
      await (when === "提交后" ? commit : finished);
    }
    pause.release.resolve();
    const outcome = await duringNavigation.promise;
    if (when === "提交前") resume({});
    await finished;
    clearTimeout(timeout);
    view.session.webRequest.onBeforeRequest(null);
    console.log("旧页面提交，新文档" + when + "允许确认", { prompts:prompts.length - count,
      apply:attempts.length, state:outcome.state, error:outcome.error });
    errors.push(outcome.error);
    duringNavigation = pause = null;
  }
  assert.deepEqual(attempts, [], "导航间隙旧页面不得保存或启动");
  assert.deepEqual(prompts, [], "导航间隙旧页面不得发起确认");
  assert.ok(errors.every(error => error === "restricted_launch"));
  assert.equal(server.listening, false);
  // 确认框打开时拦截跳转。原页可以重新诊断，旧确认不能因此生效。
  await until(() => document.querySelector("#connection").dataset.state === "offline");
  await click("#local-connect");
  await until(() => !!document.querySelector("#local-profiles input[value=codex]"));
  await click("#local-profiles input[value=codex]");
  duringNavigation = Promise.withResolvers();
  pause = { step:"confirm", reads:0, reached:Promise.withResolvers(), release:Promise.withResolvers() };
  await click("#local-submit");
  await pause.reached.promise;
  await preventJump();
  assert.equal((await inspectPage()).state, "empty");
  pause.release.resolve();
  assert.equal((await duringNavigation.promise).error, "restricted_launch");
  assert.deepEqual(attempts, [], "拦截跳转不得使旧确认复活");
  await until(() => !document.querySelector("#local-close").disabled);
  await click("#local-close");
  duringNavigation = pause = null;
  console.log("确认等待中拦截跳转，原页重新诊断成功，旧确认失效。");
  allow = false;
  hold = Promise.withResolvers();
  const before = inspect({ sender: view, senderFrame: view.mainFrame });
  const loaded = once(view, "did-finish-load");
  view.reload();
  await loaded;
  hold.resolve({ ...status, state:"running" });
  hold = null;
  assert.deepEqual(await before, { state:"unavailable", profiles:[], version:"", error:"restricted_launch" });
  console.log("等待接入结果期间页面重载，不回传旧页面的启动状态。");
  status.state = "configured";
  profiles[1].enabled = allow = true;
  for (const step of ["confirm", "after", "before"]) {
    pause = { step, reads:0, reached:Promise.withResolvers(), release:Promise.withResolvers() };
    const count = prompts.length;
    const result = start({ sender: view, senderFrame: view.mainFrame }, status.version);
    await pause.reached.promise;
    const reloaded = once(view, "did-finish-load");
    view.reload();
    await reloaded;
    pause.release.resolve();
    const response = await result;
    assert.deepEqual(attempts, [], "页面重载后旧授权不得保存或启动 " + step);
    assert.equal(response.error, "restricted_launch");
    assert.equal(prompts.length - count, step === "before" ? 0 : 1);
    assert.equal(server.listening, false);
    pause = null;
  }
  console.log("在首次检查、确认框等待、二次检查期间重载，旧请求均未调用 apply 或启动。");
  status.state = "empty";
  profiles[1].enabled = allow = false;
  const initial = prompts.length;
  await until(() => document.querySelector("#connection").dataset.state === "offline");
  await click("#local-connect");
  await until(() => !!document.querySelector("#local-profiles input[value=codex]"));
  assert.ok(await run(() => document.querySelector("#local-profiles input[value=claude]").disabled &&
    document.querySelector("#local-submit").disabled && document.querySelector("#local-dialog").innerText.includes("登录")));
  await click("#local-profiles input[value=codex]");
  await click("#local-submit");
  await until(() => document.querySelector("#local-status").innerText.includes("取消"));
  assert.equal(prompts.length - initial, 1);
  assert.deepEqual(attempts, []);
  status.state = "external";
  await click("#local-refresh");
  await until(() => document.querySelector("#local-status").innerText.includes("外部"));
  assert.ok(await run(() => document.querySelector("#local-submit").disabled));
  status.state = "configured";
  profiles[1].enabled = true;
  allow = true;
  await click("#local-refresh");
  await until(() => document.querySelector("#local-submit").innerText === "启动后台");
  await click("#local-submit");
  await until(() => document.querySelector("#local-status").innerText.includes("启动失败"));
  assert.deepEqual(attempts, [{ version: "one", enabled: ["codex"] }]);
  status.state = "empty";
  status.version = "two";
  profiles[1].enabled = false;
  await click("#local-refresh");
  await until(() => !document.querySelector("#local-profiles input[value=codex]").disabled);
  await click("#local-profiles input[value=codex]");
  await click("#local-submit");
  await until(() => document.body.dataset.entry === "contacts" && !document.querySelector("#local-dialog").open &&
    !document.querySelector("#directory .create").disabled);
  assert.deepEqual(attempts, [{ version: "one", enabled: ["codex"] }, { version: "two", enabled: ["codex"] }]);
  assert.equal(prompts.length - initial, 3);
  assert.deepEqual(reads, ["recent","contacts"]);
  console.log("离线空白、诊断、原生确认取消、外部管理、重开失败、确认接入后回通讯录通过，仅有列表读取。");

  const push = name => {
    const contact = { name, session_id:name, contact_id:name, conversation_id:"chat-" + name };
    contacts.push(contact);
    const stream = subscriptions.at(-1);
    if (!stream.destroyed) stream.write(JSON.stringify({ type:"contact", contact, cursor:"test."+contacts.length })+"\n");
  };
  const guard = setTimeout(() => { console.error("订阅交接未完成"); app.exit(4); }, 15000);
  const [first] = subscriptions;
  push("校对");
  await until(() => document.querySelector("#people")?.innerText.includes("校对"));
  await preventJump();
  await inspectPage();
  push("设计");
  console.log("阻止跳转后通知订阅", { closed:first.destroyed, contacts:contacts.length,
    connection:await run(() => document.querySelector("#connection").dataset.state) });
  assert.ok(!first.destroyed, "阻止跳转不应丢失联系人订阅");
  await until(() => document.querySelector("#people").innerText.includes("设计"));
  assert.equal(subscriptions.length,1);

  // 暂停新页脚本，确认旧订阅在文档提交时断开，无须等下一次 watch 覆盖。
  // 构建后的入口文件名带内容哈希。从本次产物的页面里取真实入口，不按固定文件名猜。
  const built = join(__dirname, "dist", "renderer", "index.html");
  assert.equal(view.getURL(), pathToFileURL(built).href, "窗口应加载本次构建的页面");
  const entries = (readFileSync(built, "utf8").match(/<script\b[^>]*>/g) ?? [])
    .filter(tag => /\btype="module"/.test(tag)).map(tag => /\bsrc="([^"]+)"/.exec(tag)?.[1]);
  assert.equal(entries.length, 1, "构建页面应只有一个模块入口");
  assert.ok(entries[0], "模块入口应是外部脚本");
  const entry = new URL(entries[0], pathToFileURL(built)).href;
  const script = Promise.withResolvers();
  view.session.webRequest.onBeforeRequest((req,next) => {
    if (req.url === entry) script.resolve(next);
    else next({});
  });
  const oldClosed = once(first,"close");
  const committed = once(view,"did-navigate");
  const reloaded = once(view,"did-finish-load");
  view.reload();
  await committed;
  const resume = await script.promise;
  await oldClosed;
  assert.equal(subscriptions.length,1);
  view.session.webRequest.onBeforeRequest(null);
  resume({});
  await reloaded;
  await until(() => document.querySelector("#connection").dataset.state === "online");
  await click("#contacts");
  assert.equal(subscriptions.length,2);
  push("编辑");
  await until(() => document.querySelectorAll("#people .person").length === 3);
  const closed = once(subscriptions[1],"close");
  win.destroy();
  await closed;
  clearTimeout(guard);
  console.log("拦截前后同一订阅连续收件，新页面脚本启动前旧订阅已断开，新页面继续收件，销毁后清理。");
}
test().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => {
  server.close();
  server.closeAllConnections();
  app.exit(process.exitCode ?? 0);
});
