// 真实窗口核对页面视图。从设置里的本页视图下拉框把通讯录换成卡片视图，再换回列表。
// 两种视图对同一份联系人显示的名称、状态文字、连接色、悬停说明和星标必须一致；搜索词和筛选不因换视图清空；
// 只改通讯录页的记录，其他页面和外观选择不变；重载后保留；切换不产生任何产品写操作。
const { app, dialog, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const exercise = require("./window-fixture.cjs");

// 用户自选的背景图片。系统文件窗口换成返回本次临时图片的替身，复制、回收和取图都走真实路径。
const scratch = mkdtempSync(join(tmpdir(), "hd-view-pick-"));
app.once("quit", () => rmSync(scratch, { recursive: true, force: true }));
const picture = join(scratch, "照片.png");
writeFileSync(picture, Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
  "1f15c4890000000d49444154789c6360f8cff0000003010100c9fe92ef0000000049454e44ae426082", "hex"));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picture] });

// 重载时分别控制外观偏好和联系人谁先到。闸门只推迟主进程的读取和测试后台的回应，不改变返回内容。
const gate = () => {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
};
let preferencesGate = null;
let contactsGate = null;
let readsDone = 0;
// 保存：页面每发出一次登记一项，主进程真正写完后记下结果。saveGate 推迟真正的写入，不改写内容。
let saveGate = null;
const saves = [];
const waiters = new Set();
const wake = () => { for (const check of Array.from(waiters)) check(); };
const handle = ipcMain.handle;
ipcMain.handle = function(channel, fn) {
  if (channel === "appearance-read") {
    return handle.call(this, channel, async (...args) => {
      if (preferencesGate) await preferencesGate.promise;
      const result = await fn(...args);
      readsDone += 1;
      return result;
    });
  }
  if (channel === "appearance-save") {
    return handle.call(this, channel, async (...args) => {
      const entry = { result: undefined };
      saves.push(entry);
      wake();
      if (saveGate) await saveGate.promise;
      entry.result = await fn(...args);
      wake();
      return entry.result;
    });
  }
  return handle.call(this, channel, fn);
};
// 等到第 n 次保存（从 1 数）满足条件。有界等待，超时报出停在哪一步。
const saveReached = (n, done, what) => new Promise((resolve, reject) => {
  const check = () => {
    if (!done(saves[n - 1])) return;
    clearTimeout(timer);
    waiters.delete(check);
    resolve(saves[n - 1]);
  };
  const timer = setTimeout(() => {
    waiters.delete(check);
    reject(Error(`未等到第 ${n} 次保存${what}，已发出 ${saves.length} 次`));
  }, 6000);
  waiters.add(check);
  check();
});
const saveSent = n => saveReached(n, entry => !!entry, "发出");
// 第 n 次保存写完，且主进程确认成功。保存失败时明确报错。
const written = async n => {
  const { result } = await saveReached(n, entry => entry?.result !== undefined, "写完");
  assert.ok(result.value, `第 ${n} 次保存失败：${JSON.stringify(result)}`);
  return result.value;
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
  // 只在确认保存写完之后读文件，此时任何读取错误都是失败。
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  // 用户在设置里做出的每次改动各对应一次保存。
  let changes = 0;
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
    return ++changes;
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
  // 首次保存：用户目录开始是全空的。扣住主进程的写入，文件出现之前测试照常往下走，不去读文件。
  assert.equal(existsSync(file), false, "开始时没有偏好文件");
  saveGate = gate();
  const first = await pickView("cards");
  await saveSent(first);
  assert.equal(existsSync(file), false, "写入放行之前不应出现偏好文件");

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

  // 放行首次写入，以这次保存真正完成为同步点，再独立读磁盘比对。只改通讯录页的记录，其他外观选择不变。
  saveGate.open();
  saveGate = null;
  assert.equal((await written(first)).pages.contacts.view, "cards", "首次保存的回执应为卡片");
  const stored = saved();
  assert.equal(stored.pages.contacts.view, "cards", "磁盘上的首次保存应为卡片");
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
  await written(await pickView("list"));
  assert.equal(await read(() => document.querySelector("#find-contact").value), "校", "换视图后搜索词保留");
  assert.equal(await read(() => document.querySelector("#find-contact") === window.kept.search), true, "搜索框不重建");
  assert.deepEqual((await shown()).map(one => one.id), ["c1"]);
  assert.deepEqual(await shown(), list.filter(one => one.id === "c1"));
  await search("");
  await until(() => document.querySelectorAll("#people .person").length === 4);
  assert.deepEqual(await shown(), list, "换回列表后与原先一致");

  // 窄窗下卡片排成一列，不出现横向滚动。
  await written(await pickView("cards"));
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
  assert.equal(saved().pages.contacts.view, "cards");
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

  // 07：偏好未读完就改选。读完后只合并用户实际改动的那一项，不得用默认值覆盖已保存的卡片、配色和背景图片。
  // 先经设置保存暖纸皮肤、卡片视图和自选背景，正常重开确认三项都已恢复。
  const reload = async () => {
    const loaded = once(view, "did-finish-load");
    view.reload();
    await loaded;
  };
  const backdrop = id => until(src => {
    const image = document.querySelector("#chat > img.backdrop");
    return !!image && image.getAttribute("src") === src && image.complete && image.naturalWidth === 1;
  }, `hubdek-media://background/${id}`);
  // 实际显示：偏好读完后打开一个对话看背景图片，再到通讯录看视图。
  const displayed = async id => {
    await until(() => document.body.dataset.preferences === "ready" && document.querySelectorAll(".conversation").length === 4);
    await click('.conversation[data-id="c0"]');
    await backdrop(id);
    await click("#contacts");
    await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 4);
    return read(() => ({ theme: document.body.dataset.theme, view: document.querySelector("#directory").dataset.view,
      cards: document.querySelectorAll("#people .person.card").length }));
  };
  await written(await pickView("cards"));
  await openSettings();
  await click("[data-testid='appearance-theme-sand']");
  await until(() => document.body.dataset.theme === "sand");
  await written(++changes);
  await click("[data-testid='appearance-pick-image']");
  await until(() => /^image-[0-9a-f]{16}$/.test(document.body.dataset.background ?? ""));
  const image = await read(() => document.body.dataset.background);
  const kept = await written(++changes);
  await closeSettings();
  assert.deepEqual([kept.theme, kept.pages.contacts.view, kept.background], ["sand", "cards", image]);
  const copy = join(app.getPath("userData"), "backgrounds", `${image}.png`);
  assert.ok(existsSync(copy), "自选背景已复制进用户目录");
  await reload();
  assert.deepEqual(await displayed(image), { theme: "sand", view: "cards", cards: 4 }, "正常重开三项都已恢复");
  // 重载时联系人先到、偏好后到。读完之前只点深色皮肤，再放行读取。
  preferencesGate = gate();
  await reload();
  await until(() => document.querySelectorAll(".conversation").length === 4);
  assert.equal(await read(() => document.body.dataset.preferences), "loading");
  await openSettings();
  await click("[data-testid='appearance-theme-dark']");
  await until(() => document.body.dataset.theme === "dark");
  preferencesGate.open();
  preferencesGate = null;
  await until(() => document.body.dataset.preferences === "ready");
  const merged = await written(++changes);
  await closeSettings();
  console.log(JSON.stringify({ step: "loading-change", receipt: merged, disk: saved(), copy: existsSync(copy) }));
  assert.deepEqual(merged, { ...kept, theme: "dark" }, "保存回执应只改皮肤");
  assert.deepEqual(saved(), { version: 2, ...kept, theme: "dark" }, "磁盘上应只有皮肤变成深色");
  assert.ok(existsSync(copy), "原受管背景副本仍在");
  assert.equal(await read(src => new Promise(resolve => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth);
    probe.onerror = () => resolve(0);
    probe.src = src;
  }), `hubdek-media://background/${image}`), 1, "原受管图片仍能读取");
  assert.deepEqual(await displayed(image), { theme: "dark", view: "cards", cards: 4 }, "读完后合并：只有皮肤变了");
  await reload();
  assert.deepEqual(await displayed(image), { theme: "dark", view: "cards", cards: 4 }, "再次重开后卡片和图片实际显示");

  // 10：已有偏好暂时读不到。读到之前不确认任何配置，改动在写入前再读一次：读到了只叠加实际改动的项，
  // 仍读不到就不调用保存，撤回这次改动并提示。只让偏好文件本身不可读，用户目录和背景目录照常可写。
  const status = () => read(() => document.querySelector(".preferences > small[role='status']").textContent);
  const layout = () => read(() => document.body.dataset.layout);
  const unreadable = async () => {
    chmodSync(file, 0);
    await reload();
    await until(() => document.body.dataset.preferences === "ready" && !document.querySelector("#notice").hidden);
    return read(() => ({ theme: document.body.dataset.theme, background: document.body.dataset.background,
      notice: document.querySelector("#notice").textContent }));
  };
  // 第一种：重载时读不到，进入 ready 后恢复可读，核对原文件仍完整，再只选紧凑。
  const intact = saved();
  const text = readFileSync(file, "utf8");
  const blind = await unreadable();
  assert.deepEqual([blind.theme, blind.background], ["light", "plain"], "读不到时先显示默认外观");
  chmodSync(file, 0o600);
  assert.equal(readFileSync(file, "utf8"), text, "原文件仍完整");
  const compact = saves.length + 1;
  await openSettings();
  await click("[data-testid='appearance-layout-compact']");
  const spaced = await written(compact);
  await closeSettings();
  console.log(JSON.stringify({ step: "unreadable-then-compact", receipt: spaced, disk: saved(), copy: existsSync(copy) }));
  assert.deepEqual(saved(), { ...intact, layout: "compact" }, "恢复读取后只改间距：只有 layout 变为 compact");
  assert.deepEqual({ version: 2, ...spaced }, { ...intact, layout: "compact" });
  assert.ok(existsSync(copy), "背景副本仍在");
  assert.deepEqual([await displayed(image), await layout()], [{ theme: "dark", view: "cards", cards: 4 }, "compact"],
    "保存后实际显示卡片和背景图片");
  await reload();
  assert.deepEqual([await displayed(image), await layout()], [{ theme: "dark", view: "cards", cards: 4 }, "compact"],
    "重开后实际显示卡片和背景图片");
  // 第二种：仍不可读时尝试换皮肤。不调用保存，原文件和背景副本不变，明确提示。
  // 恢复读取后只改通讯录配色：读不到时通讯录临时显示列表，合并后卡片视图仍在，暖纸不被带回。
  const kept10 = saved();
  const text10 = readFileSync(file, "utf8");
  const still = await unreadable();
  assert.deepEqual([still.theme, still.background], ["light", "plain"]);
  assert.match(still.notice, /当前使用默认外观。读取恢复之前，改动不会保存/, "读不到时的提示与实际行为一致");
  const sent = saves.length;
  const reads10 = readsDone;
  await openSettings();
  await click("[data-testid='appearance-theme-sand']");
  try {
    await until(() => document.querySelector(".preferences > small[role='status']").textContent.includes("没有保存"));
  } finally {
    console.log(JSON.stringify({ step: "unreadable-change", saves: saves.length - sent, reads: readsDone - reads10 }));
  }
  assert.equal(saves.length, sent, "仍读不到时不调用保存");
  assert.equal(readsDone - reads10, 1, "写入前再读了一次，没有重试");
  assert.deepEqual(await read(() => ({ theme: document.body.dataset.theme, background: document.body.dataset.background })),
    { theme: "light", background: "plain" }, "没保存的改动已撤回");
  assert.match(await status(), /刚才的改动没有保存，已撤回/);
  chmodSync(file, 0o600);
  assert.equal(readFileSync(file, "utf8"), text10, "原文件内容不变");
  assert.ok(existsSync(copy), "背景副本不变");
  await closeSettings();
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 4);
  assert.equal(await read(() => document.querySelector("#directory").dataset.view), "list", "读不到时通讯录先显示默认视图");
  const tinted = saves.length + 1;
  await openSettings();
  await read(() => {
    const select = document.querySelector("[data-testid='appearance-palette']");
    select.value = "mist";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await written(tinted);
  await closeSettings();
  const merged10 = { ...kept10, pages: { ...kept10.pages, contacts: { view: "cards", palette: "mist" } } };
  assert.deepEqual(saved(), merged10, "恢复读取后正常保存，只改通讯录配色，之前没保存的暖纸不被带回");
  const tint = () => read(() => document.body.dataset.palette);
  assert.deepEqual([await read(() => document.querySelector("#directory").dataset.view), await tint()], ["cards", "mist"]);
  await reload();
  assert.deepEqual([await displayed(image), await layout(), await tint()],
    [{ theme: "dark", view: "cards", cards: 4 }, "compact", "mist"], "重开后只保留成功的改动");
  // 能逐项恢复的配置照常确认：只有皮肤认不出时，改间距照常保存，卡片、配色和背景编号保留，认不出的皮肤回到默认。
  writeFileSync(file, JSON.stringify({ ...merged10, theme: "neon" }));
  await reload();
  await until(() => document.body.dataset.preferences === "ready");
  assert.match(await status(), /有几项无法识别/);
  const partial = saves.length + 1;
  await openSettings();
  await click("[data-testid='appearance-layout-standard']");
  await written(partial);
  await closeSettings();
  assert.deepEqual(saved(), { ...merged10, theme: "light", layout: "standard" }, "逐项恢复的有效字段照常保留");
  assert.ok(existsSync(copy), "背景副本仍在");
  assert.deepEqual([await displayed(image), await layout(), await tint()],
    [{ theme: "light", view: "cards", cards: 4 }, "standard", "mist"]);

  assert.deepEqual(writes, [], "切换视图不应产生任何产品写操作");
  console.log("通讯录列表与卡片视图经设置入口切换：同一份数据显示的状态一致，搜索词保留，只改本页记录，窄窗不溢出，重载后保留，产品写操作为零。");
});
