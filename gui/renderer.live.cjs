// 只读集成检查。连接已有产品服务，要求至少两个有正式消息的对话，不调用模型。
const { app } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const profile = mkdtempSync(join(tmpdir(), "hubdek-renderer-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.once("quit", () => rmSync(profile, { recursive: true, force: true }));

async function check() {
  const opened = once(app, "browser-window-created");
  await import("./main.js");
  const [, window] = await opened;
  const view = window.webContents;
  const evaluate = fn => view.executeJavaScript("(" + fn.toString() + ")()");
  if (!view.getURL() || view.isLoadingMainFrame()) await once(view, "did-finish-load");

  assert.equal(app.name, "Hubdek");
  assert.equal(app.getPath("userData"), profile);
  assert.equal(window.getTitle(), app.name);
  assert.equal(await evaluate(() => document.title), app.name);

  async function until(predicate, failure) {
    const deadline = Date.now() + 5000;
    while (!await evaluate(predicate)) {
      if (Date.now() >= deadline) assert.fail(failure);
      await delay(50);
    }
  }

  await until(() => document.querySelectorAll(".conversation").length >= 2, "需要已连接的后台和两个最近对话");
  await evaluate(() => {
    const rows = [...document.querySelectorAll(".conversation")].slice(0, 2);
    for (let n = 0; n < 20; n++) {
      const target = rows[n % rows.length];
      target.click();
      const marked = document.querySelectorAll("#conversations [aria-current=true]");
      if (!target.isConnected || marked.length !== 1 || marked[0] !== target ||
          target.dataset.id !== document.getElementById("history").dataset.id) {
        throw Error("切换后原按钮失效，或选中项与历史目标不一致");
      }
    }
  });
  window.hide();
  await until(() => document.hidden, "窗口没有隐藏");
  const expected = await evaluate(async () => {
    const row = document.querySelector(".conversation");
    row.click();
    const page = await window.hubdek.history(row.dataset.id);
    return page.messages.map(message => message.id);
  });
  assert.ok(expected.length > 0);
  const ids = () => [...document.querySelectorAll("#history article[data-id]")].map(row => row.dataset.id);
  await until(() => document.hidden && !!document.querySelector("#history article[data-id]"), "隐藏窗口未及时载入历史");
  assert.deepEqual(await evaluate(ids), expected);
  window.show();
  await until(() => !document.hidden, "窗口未恢复");
  assert.deepEqual(await evaluate(ids), expected);
  console.log("快速切换 20 次通过，选中项唯一，隐藏和恢复后历史消息编号与顺序一致。");
}

check().then(() => app.quit()).catch(error => {
  console.error(error);
  app.exit(1);
});
