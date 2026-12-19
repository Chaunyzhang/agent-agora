// 真实窗口核对皮肤层：皮肤、单页配色、聊天底纹和用户自己的背景图片，都从设置弹出层里的控件操作。
// 系统文件窗口换成返回本次临时文件的替身，相当于用户在窗口里选好了图片；复制、协议取图和显示都走真实路径。
const { app, dialog, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const exercise = require("./window-fixture.cjs");

const scratch = mkdtempSync(join(tmpdir(), "hd-pick-"));
app.once("quit", () => rmSync(scratch, { recursive: true, force: true }));
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
  "1f15c4890000000d49444154789c6360f8cff0000003010100c9fe92ef0000000049454e44ae426082", "hex");
const picture = join(scratch, "我的背景.png");
const fake = join(scratch, "不是图片.png");
writeFileSync(picture, png);
writeFileSync(fake, "plain text");
let answer = { canceled: true, filePaths: [] };
const asked = [];
dialog.showOpenDialog = async (...args) => {
  asked.push(args.at(-1));
  return answer;
};

// 保存回执的时序。主进程照常写入并记下结果，receiptGate 只推迟把回执交回页面，不改写内容。
const gate = () => {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
};
let receiptGate = null;
const saves = [];
const waiters = new Set();
const wake = () => { for (const check of Array.from(waiters)) check(); };
const handle = ipcMain.handle;
ipcMain.handle = function(channel, fn) {
  if (channel !== "appearance-save") return handle.call(this, channel, fn);
  return handle.call(this, channel, async (...args) => {
    const entry = { result: undefined, delivered: false };
    saves.push(entry);
    entry.result = await fn(...args);
    wake();
    if (receiptGate) await receiptGate.promise;
    entry.delivered = true;
    wake();
    return entry.result;
  });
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
// 第 n 次保存写完，且主进程确认成功。
const written = async n => {
  const { result } = await saveReached(n, entry => entry?.result !== undefined, "写完");
  assert.ok(result.value, `第 ${n} 次保存失败：${JSON.stringify(result)}`);
  return result.value;
};

const base = { joined: true, connected: true, receiving: true, state: "idle", preparing: false,
  can_join: false, can_start: false, can_stop: true, can_wake: false, can_send: true,
  blocked: null, execution_blocked: null };
const contacts = ["翻译", "校对"].map((name, i) => ({ ...base, name, session_id: "s" + i,
  contact_id: "c" + i, conversation_id: "v" + i }));
const history = c => ({ contact_id: c.contact_id, conversation_id: c.conversation_id, id: "m" + c.contact_id,
  content: "历史", mine: false, seq: 1, created_at: new Date().toISOString() });
const writes = [];
// 与登记清单和皮肤样式一致的取值。
const accent = { light: "#3169e8", dark: "#7aa2ff", sand: "#b4572e" };
const paper = { light: "#ffffff", dark: "#171b24", sand: "#fbf8f3" };
const mist = { light: "#f6f9fd", dark: "#141a24" };

exercise(op => {
  const item = contacts.find(c => c.session_id === op.session_id || c.contact_id === op.target?.contact_id);
  switch (op.action) {
    case "contacts": return { contacts, profiles: [{ instance_id: "test", agent: "test" }] };
    case "recent": return { conversations: contacts.map(c => ({ ...c, last: history(c) })) };
    case "history": return { ...item, messages: [history(item)] };
  }
  writes.push(op);
  throw Error("forbidden");
}, async ({ win, read, click, until }) => {
  ipcMain.handle = handle;
  const view = win.webContents;
  const profile = app.getPath("userData");
  const variable = name => read(n => getComputedStyle(document.body).getPropertyValue(n).trim(), name);
  const openSettings = async () => {
    if (!await read(() => document.querySelector("#preferences").matches(":popover-open"))) await click("#settings");
    await until(() => document.querySelector("#preferences").matches(":popover-open"));
  };
  const choose = async (testid, value) => {
    await openSettings();
    await read((id, next) => {
      const select = document.querySelector(`[data-testid='${id}']`);
      select.value = next;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, testid, value);
  };
  const skin = async id => {
    await openSettings();
    await click(`[data-testid='appearance-theme-${id}']`);
    await until(next => document.body.dataset.theme === next, id);
  };
  const saved = () => JSON.parse(readFileSync(join(profile, "appearance.json"), "utf8"));
  const settle = async check => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(check(), "等待的条件没有满足：" + String(check));
  };

  await until(() => document.querySelectorAll(".conversation").length === 2);
  await click('.conversation[data-id="c0"]');
  await until(() => !!document.querySelector('#history article[data-id="mc0"]'));
  await read(() => {
    const draft = document.querySelector("#draft");
    draft.value = "换皮肤时草稿应保留";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    draft.setSelectionRange(1, 3);
    window.kept = { draft, chat: document.querySelector("#chat") };
  });
  const intact = () => read(() => {
    const draft = document.querySelector("#draft");
    return draft === window.kept.draft && document.querySelector("#chat") === window.kept.chat &&
      draft.value === "换皮肤时草稿应保留" && draft.selectionStart === 1 && draft.selectionEnd === 3;
  });

  // 皮肤：三套逐一切换，颜色变量随之改变，对话不重建。
  for (const id of ["dark", "sand", "light"]) {
    await skin(id);
    assert.equal(await variable("--accent"), accent[id], `${id} 的强调色`);
    assert.equal(await variable("--paper"), paper[id], `${id} 的底色`);
    assert.equal(await intact(), true, `${id}：换皮肤后对话、草稿或选区被重建`);
  }

  // 单页配色：只改消息页，通讯录不受影响；换皮肤后按明暗取对应的一组。
  await skin("sand");
  assert.equal(await read(() => document.querySelector("label[for$='palette']").textContent), "消息页配色");
  await choose("appearance-palette", "mist");
  await until(() => document.body.dataset.palette === "mist");
  assert.equal(await variable("--paper"), mist.light);
  assert.equal(await variable("--accent"), accent.sand, "单页配色不改强调色");
  await skin("dark");
  assert.equal(await read(() => document.body.dataset.scheme), "dark");
  assert.equal(await variable("--paper"), mist.dark);
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts");
  assert.equal(await read(() => document.body.dataset.palette), "skin");
  assert.equal(await variable("--paper"), paper.dark, "通讯录仍跟随皮肤");
  await openSettings();
  assert.equal(await read(() => document.querySelector("label[for$='palette']").textContent), "通讯录页配色");
  assert.equal(await read(() => document.querySelector("[data-testid='appearance-palette']").value), "skin");
  await click("#messages");
  await until(() => document.body.dataset.palette === "mist");
  await until(() => document.querySelector('.conversation[data-id="c0"]')?.offsetWidth > 0);
  await click('.conversation[data-id="c0"]');
  await until(() => document.body.dataset.chat === "open" && !!document.querySelector("#draft"));
  await read(() => {
    const draft = document.querySelector("#draft");
    draft.setSelectionRange(1, 3);
    window.kept = { draft, chat: document.querySelector("#chat") };
  });
  await settle(() => saved().pages?.messages?.palette === "mist");
  assert.deepEqual(saved().pages, { messages: { view: "list", palette: "mist" } }, "只保存消息页的配色");

  // 聊天底纹：圆点、方格、纯色。
  const pattern = () => read(() => getComputedStyle(document.querySelector(".history")).backgroundImage);
  await choose("appearance-background", "dots");
  await until(() => document.body.dataset.background === "dots");
  assert.match(await pattern(), /radial-gradient/);
  await choose("appearance-background", "grid");
  await until(() => document.body.dataset.background === "grid");
  assert.match(await pattern(), /linear-gradient/);
  await choose("appearance-background", "plain");
  await until(() => document.body.dataset.background === "plain");
  assert.equal(await pattern(), "none");
  assert.equal(await intact(), true, "换底纹后对话不重建");

  // 自己的图片：取消时不变；不是图片时提示且不变；选中图片后复制进用户目录并显示。
  const pick = () => click("[data-testid='appearance-pick-image']");
  await openSettings();
  await pick();
  await settle(() => asked.length === 1);
  assert.equal(await read(() => document.body.dataset.background), "plain", "取消选择不改背景");
  answer = { canceled: false, filePaths: [fake] };
  await openSettings();
  await pick();
  await until(() => document.querySelector(".preferences > small[role='status']").textContent.includes("只支持"));
  assert.equal(await read(() => document.body.dataset.background), "plain");
  answer = { canceled: false, filePaths: [picture] };
  await openSettings();
  await pick();
  await until(() => /^image-[0-9a-f]{16}$/.test(document.body.dataset.background ?? ""));
  const id = await read(() => document.body.dataset.background);
  await until(() => {
    const image = document.querySelector("#chat > img.backdrop");
    return !!image && image.complete && image.naturalWidth === 1;
  });
  const shown = await read(() => ({
    src: document.querySelector("#chat > img.backdrop").getAttribute("src"),
    alt: document.querySelector("#chat > img.backdrop").getAttribute("alt"),
    select: document.querySelector("[data-testid='appearance-background']").value,
  }));
  assert.deepEqual(shown, { src: `hubdek-media://background/${id}`, alt: "", select: id });
  assert.equal(await read(path => document.documentElement.outerHTML.includes(path), scratch), false, "页面里不出现原文件路径");
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${id}.png`]);
  assert.ok(readFileSync(join(profile, "backgrounds", `${id}.png`)).equals(png));
  assert.equal(await intact(), true, "换背景图片后对话不重建");
  await settle(() => saved().background === id);
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[0].properties, ["openFile"]);

  // 协议只认编号，其他地址取不到。
  const loads = await read(async () => {
    const attempt = src => new Promise(resolve => {
      const image = new Image();
      image.onload = () => resolve("loaded");
      image.onerror = () => resolve("failed");
      image.src = src;
    });
    return Promise.all(["hubdek-media://background/../appearance.json", "hubdek-media://background/image-0000000000000000",
      "hubdek-media://other/x", `hubdek-media://background/${document.body.dataset.background}.png`].map(attempt));
  });
  assert.deepEqual(loads, ["failed", "failed", "failed", "failed"]);

  // 重载后皮肤、单页配色和背景图片都保留。
  const loaded = once(view, "did-finish-load");
  view.reload();
  await loaded;
  await until(expected => document.body.dataset.background === expected, id);
  assert.deepEqual(await read(() => ({ theme: document.body.dataset.theme, palette: document.body.dataset.palette })),
    { theme: "dark", palette: "mist" });
  // 外观偏好和会话列表分别读取，先到的一方不代表另一方已经显示。
  await until(() => document.querySelector('.conversation[data-id="c0"]')?.offsetWidth > 0);
  await click('.conversation[data-id="c0"]');
  await until(() => {
    const image = document.querySelector("#chat > img.backdrop");
    return !!image && image.complete && image.naturalWidth === 1;
  });

  // 换图：新偏好写好后才回收旧图。写偏好失败时旧图和旧配置都在，重开窗口仍显示旧图；目录里的无关文件始终保留。
  const folder = join(profile, "backgrounds");
  const unrelated = ["image-0123456789abcdef.txt", "notes.txt"];
  for (const name of unrelated) writeFileSync(join(folder, name), png);
  const listing = () => readdirSync(folder).sort();
  const backdrop = expected => until(src => {
    const image = document.querySelector("#chat > img.backdrop");
    return !!image && image.getAttribute("src") === src && image.complete && image.naturalWidth === 1;
  }, `hubdek-media://background/${expected}`);
  // 写偏好失败：用户目录暂时只读，背景目录本身仍可写。
  chmodSync(profile, 0o500);
  try {
    await openSettings();
    await pick();
    await until(() => document.querySelector(".preferences > small[role='status']")?.textContent.includes("未能保存"));
  } finally {
    chmodSync(profile, 0o700);
  }
  assert.equal(saved().background, id, "写偏好失败时磁盘上仍是旧配置");
  const staged = listing().filter(name => /^image-[0-9a-f]{16}\.png$/.test(name) && name !== `${id}.png`);
  assert.equal(staged.length, 1, "新图已暂存");
  assert.deepEqual(listing(), [...unrelated, `${id}.png`, ...staged].sort(), "写偏好失败时不回收旧图");
  const again = once(view, "did-finish-load");
  view.reload();
  await again;
  await until(expected => document.body.dataset.background === expected, id);
  await until(() => document.querySelector('.conversation[data-id="c0"]')?.offsetWidth > 0);
  await click('.conversation[data-id="c0"]');
  await backdrop(id);
  // 写偏好成功：旧图和被取代的暂存图在偏好写好之后回收，新图可读，无关文件保留。
  await openSettings();
  await pick();
  await until(old => /^image-[0-9a-f]{16}$/.test(document.body.dataset.background ?? "") &&
    document.body.dataset.background !== old, id);
  const next = await read(() => document.body.dataset.background);
  await settle(() => saved().background === next);
  await settle(() => listing().join("|") === [...unrelated, `${next}.png`].sort().join("|"));
  await backdrop(next);
  for (const name of unrelated) assert.ok(readFileSync(join(folder, name)).equals(png), name);
  assert.equal(asked.length, 5);

  // 08：旧保存回执与选图错误。回执只确认已经落盘的数据，不得清掉它之后才出现、仍然有效的选图错误；
  // 用户关闭提示或选入有效图片后，提示照常消失。两种先后都核对皮肤已保存、无效图片没有替换原背景。
  const status = () => read(() => document.querySelector(".preferences > small[role='status']").textContent);
  const banner = () => read(() => {
    const notice = document.querySelector("#notice");
    return notice.hidden ? "" : notice.textContent;
  });
  const look = () => read(() => ({ theme: document.body.dataset.theme, background: document.body.dataset.background }));
  // 页面再走一次同一桌面接口的往返。先交回页面的保存回执此时已经处理完。
  const roundTrip = () => read(async () => {
    await window.hubdek.readAppearance();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const processed = async n => {
    await saveReached(n, entry => entry?.delivered, "交回页面");
    await roundTrip();
  };
  const invalid = async () => {
    answer = { canceled: false, filePaths: [fake] };
    await openSettings();
    await pick();
    await until(() => document.querySelector(".preferences > small[role='status']").textContent.includes("只支持"));
  };
  const observe = async order => {
    const state = { status: await status(), banner: await banner(), ...(await look()), disk: saved() };
    console.log(JSON.stringify({ order, ...state }));
    return state;
  };
  // 回执后到：皮肤已经写进磁盘，回执暂扣在主进程；先确认选图错误出现，再放行回执并确认页面已处理。
  receiptGate = gate();
  const late = saves.length + 1;
  await skin("sand");
  assert.equal((await written(late)).theme, "sand");
  assert.equal(saved().theme, "sand", "回执后到：皮肤已写进磁盘");
  await invalid();
  receiptGate.open();
  receiptGate = null;
  await processed(late);
  const held = await observe("receipt-late");
  assert.match(held.status, /只支持/, "回执后到：旧回执不得清掉之后出现的选图错误");
  assert.match(held.banner, /只支持/, "回执后到：窗口顶部的提示仍在");
  assert.deepEqual([held.theme, held.background, held.disk.theme, held.disk.background], ["sand", next, "sand", next],
    "回执后到：皮肤已保存，无效图片没有替换原背景");
  // 用户主动关闭提示：提示消失，外观不变。
  await click("#notice");
  await until(() => document.querySelector("#notice").hidden);
  await openSettings();
  assert.equal(await status(), "", "关闭后设置里的提示也消失");
  assert.deepEqual(await look(), { theme: "sand", background: next });
  // 回执先到：页面处理完回执之后才选无效图片，错误同样保留。
  const early = saves.length + 1;
  await skin("dark");
  await processed(early);
  assert.equal(saved().theme, "dark", "回执先到：皮肤已写进磁盘");
  await invalid();
  await roundTrip();
  const first = await observe("receipt-first");
  assert.match(first.status, /只支持/, "回执先到：选图错误保留");
  assert.match(first.banner, /只支持/);
  assert.deepEqual([first.theme, first.background, first.disk.theme, first.disk.background], ["dark", next, "dark", next],
    "回执先到：皮肤已保存，无效图片没有替换原背景");
  // 成功选入有效图片：提示消失，背景换成新图。
  answer = { canceled: false, filePaths: [picture] };
  const replaced = saves.length + 1;
  await openSettings();
  await pick();
  await until(old => /^image-[0-9a-f]{16}$/.test(document.body.dataset.background ?? "") &&
    document.body.dataset.background !== old, next);
  const third = await read(() => document.body.dataset.background);
  await until(() => document.querySelector(".preferences > small[role='status']").textContent === "" &&
    document.querySelector("#notice").hidden);
  assert.deepEqual([(await written(replaced)).background, saved().background, saved().theme], [third, third, "dark"]);
  await backdrop(third);
  assert.equal(asked.length, 8);

  // 07（第二例）：保存失败只撤回失败的那次改动。恢复写权限后只改间距，失败的皮肤不得被顺带写回，
  // 卡片、配色和背景编号都保留，原受管图片仍能读取，再次重开后卡片和图片实际显示。
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 2);
  const cards = saves.length + 1;
  await choose("appearance-view", "cards");
  await until(() => document.querySelector("#directory").dataset.view === "cards");
  await written(cards);
  const confirmed = saved();
  assert.deepEqual([confirmed.theme, confirmed.layout, confirmed.pages.contacts.view, confirmed.pages.messages.palette, confirmed.background],
    ["dark", "standard", "cards", "mist", third]);
  // 11：较早的保存失败只撤回该次改动。回执交回之前出现了选图错误，或用户已关闭那条提示，失败回执都无权再改提示。
  for (const after of ["image-error", "dismissed"]) {
    const n = saves.length + 1;
    receiptGate = gate();
    chmodSync(profile, 0o500);
    try {
      await skin("sand");
      await saveReached(n, entry => entry?.result !== undefined, "写完");
    } finally {
      chmodSync(profile, 0o700);
    }
    assert.deepEqual(saves[n - 1].result, { error: "appearance_unsaved" }, after + "：皮肤保存真实失败");
    await invalid();
    if (after === "dismissed") {
      await click("#notice");
      await until(() => document.querySelector("#notice").hidden);
    }
    receiptGate.open();
    receiptGate = null;
    await processed(n);
    const state = { status: await status(), banner: await banner(), ...(await look()),
      view: await read(() => document.querySelector("#directory").dataset.view), disk: saved() };
    console.log(JSON.stringify({ step: "late-failure", after, ...state }));
    const notice = after === "image-error" ? "只支持 PNG、JPEG、GIF 和 WebP 图片。" : "";
    assert.deepEqual([state.status, state.banner], [notice, notice], after + "：旧的失败回执不得改动更新的提示");
    assert.deepEqual([state.theme, state.background, state.view], ["dark", third, "cards"], after + "：失败的皮肤已撤回");
    assert.deepEqual(state.disk, confirmed, after + "：磁盘和背景不受影响");
  }
  assert.equal(asked.length, 10);
  // 没有较新操作时，单次保存失败仍显示失败提示并回滚（07 第二例）；之后的有效改动照常保存，重开只保留成功的改动。
  // 换皮肤时用户目录暂时只读，保存失败。失败回执扣到测试看到新皮肤之后再交回页面。
  const failed = saves.length + 1;
  receiptGate = gate();
  chmodSync(profile, 0o500);
  try {
    await skin("sand");
    await saveReached(failed, entry => entry?.result !== undefined, "写完");
  } finally {
    chmodSync(profile, 0o700);
  }
  assert.deepEqual(saves[failed - 1].result, { error: "appearance_unsaved" });
  receiptGate.open();
  receiptGate = null;
  await processed(failed);
  await until(() => document.querySelector(".preferences > small[role='status']").textContent.includes("未能保存"));
  const reverted = await read(() => ({ theme: document.body.dataset.theme, layout: document.body.dataset.layout,
    background: document.body.dataset.background, view: document.querySelector("#directory").dataset.view }));
  console.log(JSON.stringify({ step: "save-failed", reverted, disk: saved() }));
  assert.deepEqual(reverted, { theme: "dark", layout: "standard", background: third, view: "cards" }, "保存失败只撤回失败的皮肤");
  assert.deepEqual(saved(), confirmed, "保存失败时磁盘不变");
  // 恢复写权限后只改间距。
  const compact = saves.length + 1;
  await openSettings();
  await click("[data-testid='appearance-layout-compact']");
  await until(() => document.body.dataset.layout === "compact");
  const receipt = await written(compact);
  console.log(JSON.stringify({ step: "compact", disk: saved() }));
  assert.deepEqual(saved(), { ...confirmed, layout: "compact" }, "最终只有间距变为紧凑，失败的皮肤没有写回");
  assert.deepEqual({ version: 2, ...receipt }, { ...confirmed, layout: "compact" });
  assert.ok(readFileSync(join(folder, `${third}.png`)).equals(png), "原受管图片仍在");
  assert.equal(await read(src => new Promise(resolve => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth);
    probe.onerror = () => resolve(0);
    probe.src = src;
  }), `hubdek-media://background/${third}`), 1, "原受管图片仍能读取");
  const reopened = once(view, "did-finish-load");
  view.reload();
  await reopened;
  await until(() => document.body.dataset.preferences === "ready");
  await until(() => document.querySelector('.conversation[data-id="c0"]')?.offsetWidth > 0);
  await click('.conversation[data-id="c0"]');
  await backdrop(third);
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 2);
  assert.deepEqual(await read(() => ({ theme: document.body.dataset.theme, layout: document.body.dataset.layout,
    view: document.querySelector("#directory").dataset.view, cards: document.querySelectorAll("#people .person.card").length })),
  { theme: "dark", layout: "compact", view: "cards", cards: 2 }, "再次重开后卡片和图片实际显示");

  assert.deepEqual(writes, [], "外观操作不应产生任何产品写操作");
  console.log("皮肤、单页配色、聊天底纹和背景图片经设置入口切换：变量正确，只改当前页面，对话不重建，图片按编号提供且页面拿不到路径，重载后保留，产品写操作为零。换图时写偏好失败不删旧图，写好后才回收，无关文件保留。");
});
