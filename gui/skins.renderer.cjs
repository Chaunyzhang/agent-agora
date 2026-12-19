// 真实窗口核对皮肤层：皮肤、单页配色、聊天底纹和用户自己的背景图片，都从设置弹出层里的控件操作。
// 系统文件窗口换成返回本次临时文件的替身，相当于用户在窗口里选好了图片；复制、协议取图和显示都走真实路径。
const { app, dialog } = require("electron");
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

  assert.deepEqual(writes, [], "外观操作不应产生任何产品写操作");
  console.log("皮肤、单页配色、聊天底纹和背景图片经设置入口切换：变量正确，只改当前页面，对话不重建，图片按编号提供且页面拿不到路径，重载后保留，产品写操作为零。换图时写偏好失败不删旧图，写好后才回收，无关文件保留。");
});
