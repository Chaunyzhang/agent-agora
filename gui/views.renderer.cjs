// 真实窗口核对页面视图。从设置里的本页视图下拉框把通讯录换成卡片视图，再换回列表。
// 两种视图对同一份联系人显示的名称、状态文字、连接色、悬停说明和星标必须一致；搜索词和筛选不因换视图清空；
// 只改通讯录页的记录，其他页面和外观选择不变；重载后保留；切换不产生任何产品写操作。
const { app, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const exercise = require("./window-fixture.cjs");

// 重载时分别控制外观偏好和联系人谁先到。闸门只推迟主进程的读取和测试后台的回应，不改变返回内容。
const gate = () => {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
};
let preferencesGate = null;
let contactsGate = null;
let readsDone = 0;
const handle = ipcMain.handle;
ipcMain.handle = function(channel, fn) {
  if (channel !== "appearance-read") return handle.call(this, channel, fn);
  return handle.call(this, channel, async (...args) => {
    if (preferencesGate) await preferencesGate.promise;
    const result = await fn(...args);
    readsDone += 1;
    return result;
  });
};

const base = { joined: true, connected: true, receiving: true, state: "idle", preparing: false,
  can_join: false, can_start: false, can_stop: true, can_wake: false, can_send: true,
  blocked: null, execution_blocked: null };
// 四位联系人各处在不同状态：空闲且星标、未连接、工作区待确认（带原因）、会话报告错误（带原因）。
const contacts = [
  { ...base, name: "翻译", starred: true },
  { ...base, name: "校对", connected: false, receiving: false, can_stop: false },
  { ...base, name: "审稿", execution_blocked: "workspace_pending" },
  { ...base, name: "润色", error: "session_busy" },
].map((one, i) => ({ ...one, session_id: "s" + i, contact_id: "c" + i, conversation_id: "v" + i }));
const history = c => ({ contact_id: c.contact_id, conversation_id: c.conversation_id, id: "m" + c.contact_id,
  content: "历史", mine: false, seq: 1, created_at: new Date().toISOString() });
const writes = [];

exercise(async op => {
  const item = contacts.find(c => c.session_id === op.session_id || c.contact_id === op.target?.contact_id);
  switch (op.action) {
    case "contacts":
      if (contactsGate) await contactsGate.promise;
      return { contacts, profiles: [{ instance_id: "test", agent: "test" }] };
    case "recent": return { conversations: contacts.map(c => ({ ...c, last: history(c) })) };
    case "history": return { ...item, messages: [history(item)] };
  }
  writes.push(op);
  throw Error("forbidden");
}, async ({ win, read, click, until }) => {
  ipcMain.handle = handle;
  const view = win.webContents;
  const file = join(app.getPath("userData"), "appearance.json");
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  const settle = async check => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(check(), "等待的条件没有满足：" + String(check));
  };
  const openSettings = async () => {
    if (!await read(() => document.querySelector("#preferences").matches(":popover-open"))) await click("#settings");
    await until(() => document.querySelector("#preferences").matches(":popover-open"));
  };
  const closeSettings = async () => {
    await click("#settings");
    await until(() => !document.querySelector("#preferences").matches(":popover-open"));
  };
  // 经设置弹出层里的本页视图下拉框选择，与用户操作走同一入口。
  const pickView = async id => {
    await openSettings();
    await read(next => {
      const select = document.querySelector("[data-testid='appearance-view']");
      select.value = next;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, id);
    await until(next => document.querySelector("#directory").dataset.view === next, id);
    await closeSettings();
  };
  // 每位联系人实际显示的内容。只读页面上看得见、读屏读得到的部分。
  const shown = () => read(() => Array.from(document.querySelectorAll("#people .person"), node => {
    const status = node.querySelector(".status");
    const star = node.querySelector(".star");
    return {
      id: node.dataset.id,
      name: node.querySelector("strong").textContent,
      status: status.textContent,
      running: status.dataset.running,
      title: status.title,
      starred: star.getAttribute("aria-pressed"),
      star: star.getAttribute("aria-label"),
      visible: node.offsetWidth > 0 && node.offsetHeight > 0,
    };
  }));
  const search = text => read(value => {
    const input = document.querySelector("#find-contact");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);

  await until(() => document.querySelectorAll(".conversation").length === 4);
  // 消息页只登记了列表视图，设置里不出现视图选择。
  await openSettings();
  assert.equal(await read(() => document.querySelector("[data-testid='appearance-view']")), null, "只有一种视图的页面不显示视图选择");
  await closeSettings();

  win.setContentSize(1200, 760);
  await until(() => innerWidth === 1200);
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 4);
  const before = { theme: await read(() => document.body.dataset.theme), palette: await read(() => document.body.dataset.palette) };
  assert.equal(await read(() => document.querySelector("#directory").dataset.view), "list", "默认是列表视图");
  const list = await shown();
  assert.equal(list.length, 4);
  assert.ok(list.every(one => one.visible));
  // 数据确实覆盖了不同状态，比对才有意义。
  assert.ok(list.some(one => one.running === "true") && list.some(one => one.running === "false"));
  assert.ok(list.some(one => one.title !== one.status), "至少一位联系人带状态原因");
  assert.equal(new Set(list.map(one => one.status)).size >= 3, true, `状态应各不相同 ${JSON.stringify(list)}`);

  await openSettings();
  assert.equal(await read(() => document.querySelector("label[for$='view']").textContent), "通讯录页视图");
  assert.deepEqual(await read(() => Array.from(document.querySelectorAll("[data-testid='appearance-view'] option"),
    option => [option.value, option.textContent])), [["list", "列表"], ["cards", "卡片"], ["tree", "树状"]]);
  await read(() => { window.kept = { people: document.querySelector("#people"), search: document.querySelector("#find-contact") }; });
  await pickView("cards");

  const cards = await shown();
  assert.deepEqual(cards, list, "卡片视图与列表视图对同一份数据显示的状态应一致");
  assert.equal(await read(() => document.querySelectorAll("#people .person.card").length), 4);
  // 卡片把状态原因直接写出来，内容与悬停说明一致。
  const causes = await read(() => Array.from(document.querySelectorAll("#people .person"), node =>
    [node.querySelector(".status").title, node.querySelector(".status").textContent, node.querySelector(".cause")?.textContent ?? ""]));
  for (const [title, label, cause] of causes) {
    assert.equal(title, cause ? `${label} · ${cause}` : label, `卡片上的原因应与悬停说明一致 ${title}`);
  }
  assert.ok(causes.filter(([, , cause]) => cause).length === 2, "工作区待确认和会话错误两张卡片写出原因");
  // 宽窗下卡片多列排开，不出现横向滚动。
  const grid = await read(() => {
    const boxes = Array.from(document.querySelectorAll("#people .person"), node => node.getBoundingClientRect());
    const people = document.querySelector("#people");
    return { tops: boxes.map(box => Math.round(box.top)), widths: boxes.map(box => Math.round(box.width)),
      overflow: people.scrollWidth > people.clientWidth + 1, box: Math.round(people.clientWidth) };
  });
  assert.ok(grid.tops[0] === grid.tops[1], `宽窗下卡片应多列排开 ${JSON.stringify(grid)}`);
  assert.ok(grid.widths.every(width => width < grid.box / 2), `卡片应小于半个内容区 ${JSON.stringify(grid)}`);
  assert.equal(grid.overflow, false);

  // 只改通讯录页的记录，其他外观选择不变。
  await settle(() => saved().pages?.contacts?.view === "cards");
  const stored = saved();
  assert.equal(stored.pages.messages, undefined, "消息页没有因此产生记录");
  assert.equal(stored.pages.contacts.palette, "skin");
  assert.deepEqual({ theme: await read(() => document.body.dataset.theme), palette: await read(() => document.body.dataset.palette) }, before);

  // 卡片可以打开对话，返回后仍是卡片视图。
  await click('#people .person[data-id="c2"] .open');
  await until(() => document.body.dataset.chat === "open" && !!document.querySelector('#history article[data-id="mc2"]'));
  await click("#back");
  await until(() => document.body.dataset.chat === "closed" && !document.querySelector("#directory").hidden);
  assert.equal(await read(() => document.querySelector("#directory").dataset.view), "cards");

  // 搜索词和筛选跟着页面走，换视图不清空。
  await search("校");
  await until(() => document.querySelectorAll("#people .person").length === 1);
  await pickView("list");
  assert.equal(await read(() => document.querySelector("#find-contact").value), "校", "换视图后搜索词保留");
  assert.equal(await read(() => document.querySelector("#find-contact") === window.kept.search), true, "搜索框不重建");
  assert.deepEqual((await shown()).map(one => one.id), ["c1"]);
  assert.deepEqual(await shown(), list.filter(one => one.id === "c1"));
  await search("");
  await until(() => document.querySelectorAll("#people .person").length === 4);
  assert.deepEqual(await shown(), list, "换回列表后与原先一致");

  // 窄窗下卡片排成一列，不出现横向滚动。
  await pickView("cards");
  win.setContentSize(600, 760);
  await until(() => innerWidth === 600);
  const narrow = await read(() => {
    const people = document.querySelector("#people");
    const boxes = Array.from(document.querySelectorAll("#people .person"), node => node.getBoundingClientRect());
    return { overflow: people.scrollWidth > people.clientWidth + 1, visible: boxes.every(box => box.width > 0 && box.height > 0) };
  });
  assert.deepEqual(narrow, { overflow: false, visible: true });
  win.setContentSize(1200, 760);
  await until(() => innerWidth === 1200);

  // 重载后保留卡片视图，消息页仍是列表。外观偏好和联系人分别读取，到达先后不定：
  // 两种先后都用闸门固定下来，以“偏好已读完”这一明确事实为同步点，再分别核对实际卡片、设置值、联系人状态和产品写操作。
  // 首次失败记录：原测试只等联系人显示就读视图，第一次运行期望 cards 实际 list，之后连续 5 次通过。
  await settle(() => saved().pages?.contacts?.view === "cards");
  const reloadWith = async order => {
    const disk = saved().pages.contacts.view;
    const before = readsDone;
    if (order === "contacts-first") preferencesGate = gate();
    else contactsGate = gate();
    const loaded = once(view, "did-finish-load");
    view.reload();
    await loaded;
    const state = () => read(() => ({
      preferences: document.body.dataset.preferences,
      view: document.querySelector("#directory").dataset.view,
      people: document.querySelectorAll("#people .person").length,
    }));
    let early;
    if (order === "contacts-first") {
      await until(() => document.querySelectorAll(".conversation").length === 4);
      await click("#contacts");
      await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 4);
      early = { reads: readsDone - before, ...(await state()) };
      // 偏好未读完时显示默认视图，这是读完之前的既有状态，不是恢复结果。
      assert.deepEqual(early, { reads: 0, preferences: "loading", view: "list", people: 4 });
      preferencesGate.open();
      preferencesGate = null;
      await until(() => document.body.dataset.preferences === "ready");
    } else {
      await until(() => document.body.dataset.preferences === "ready");
      await click("#contacts");
      await until(() => document.body.dataset.entry === "contacts");
      early = { reads: readsDone - before, ...(await state()) };
      assert.deepEqual(early, { reads: 1, preferences: "ready", view: disk, people: 0 }, "联系人未到时视图已按偏好恢复");
      contactsGate.open();
      contactsGate = null;
      await until(() => document.querySelectorAll("#people .person").length === 4);
    }
    const final = {
      reads: readsDone - before,
      view: await read(() => document.querySelector("#directory").dataset.view),
      // 实际排版：卡片视图的联系人区是网格，列表不是。
      display: await read(() => getComputedStyle(document.querySelector("#people")).display),
      cards: await read(() => Array.from(document.querySelectorAll("#people .person")).filter(node =>
        node.classList.contains("card")).length),
    };
    console.log(JSON.stringify({ order, disk, early, final }));
    return { disk, final };
  };
  for (const order of ["contacts-first", "preferences-first"]) {
    const { disk, final } = await reloadWith(order);
    assert.equal(disk, "cards");
    assert.equal(final.reads, 1, order + "：偏好恰好读取一次");
    assert.deepEqual([final.view, final.display, final.cards], ["cards", "grid", 4], order + "：偏好读完后应排成卡片");
    assert.deepEqual(await shown(), list, order + "：重载后卡片显示的状态仍与列表一致");
    await openSettings();
    assert.equal(await read(() => document.querySelector("[data-testid='appearance-view']").value), "cards", order);
    await closeSettings();
    assert.equal(saved().pages.contacts.view, "cards", order + "：读取不改写偏好");
  }
  // 对照：磁盘上改成列表后重载，读完后显示列表。同步点和断言确实读取恢复结果，而不是等来固定答案。
  writeFileSync(join(app.getPath("userData"), "appearance.json"),
    JSON.stringify({ ...saved(), pages: { ...saved().pages, contacts: { view: "list", palette: "skin" } } }));
  const control = await reloadWith("contacts-first");
  assert.deepEqual([control.disk, control.final.view, control.final.cards], ["list", "list", 0]);
  assert.notEqual(control.final.display, "grid");
  assert.deepEqual(await shown(), list, "对照：列表显示与最初一致");

  assert.deepEqual(writes, [], "切换视图不应产生任何产品写操作");
  console.log("通讯录列表与卡片视图经设置入口切换：同一份数据显示的状态一致，搜索词保留，只改本页记录，窄窗不溢出，重载后保留，产品写操作为零。");
});
