// Electron 窗口回归。只监听本次临时目录中的产品端点。
const { app } = require("electron");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");

module.exports = function exercise(dispatch, test) {
  const profile = mkdtempSync(join(tmpdir(), "hd-ui-"));
  // 受管窗口必须从全空的产品目录启动，不能混入 Chromium 偏好。
  const home = dispatch ? profile : join(profile, "data");
  process.env.HUBDEK_HOME = home;
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.once("quit", () => rmSync(profile, { recursive: true, force: true, maxRetries:5, retryDelay:40 }));
  let stream;
  const emit = event => stream.write(JSON.stringify(event) + "\n");
  const calls = [];
  const server = createServer(async (req, res) => {
  res.setHeader("hubdek-revision", new URL(req.url,"http://localhost").searchParams.get("revision"));
    if (req.method === "GET" && req.url.startsWith("/events?")) {
      stream = res;
      emit({ type: "reset", cursor: "test.0" });
      emit({ type: "ready", cursor: "test.0" });
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const op = JSON.parse(body);
    calls.push(op);
    try {
      res.end(JSON.stringify(await dispatch(op, emit)));
    } catch (err) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  const listen = async () => {
    server.listen(join(home, "product.sock"));
    await once(server, "listening");
  };
  async function check() {
    if (dispatch) await listen();
    app.on("web-contents-created", (_, view) => view.on("console-message", event => {
      if (event.level === "error") console.error(event.message);
    }));
    const opened = once(app, "browser-window-created");
    await import("./main.js");
    const [, win] = await opened;
    const view = win.webContents;
    const read = (fn, ...args) => view.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
    if (!view.getURL() || view.isLoadingMainFrame()) await once(view, "did-finish-load");
    const click = selector => read(s => {
      const node = document.querySelector(s);
      if (!node?.offsetWidth || node.disabled || node.matches(":disabled")) throw Error("控件不可用 " + s);
      node.click();
    }, selector);
    async function until(fn, ...args) {
      const end = Date.now() + 6000;
      while (!await read(fn, ...args)) {
        if (Date.now() > end) throw Error("未满足 " + String(fn) + " " + calls.map(c => c.action).join(","));
        await delay(20);
      }
    }
    await test({ win, read, click, until, calls, emit, home, listen });
  }
  setTimeout(() => app.exit(3), dispatch ? 22000 : 60000).unref();
  check().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    server.close();
    server.closeAllConnections();
    app.exit(process.exitCode ?? 0);
  });
};
