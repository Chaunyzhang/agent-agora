// 真实窗口核对界面结构。从设置里的结构下拉框逐个选择登记的骨架，在宽、中、窄三档窗口下量取导航、侧栏和内容区的位置。
// 只模拟本次临时目录的产品端点，切换结构不应产生任何写操作，也不应重建对话和输入框。
const { app } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const exercise = require("./window-fixture.cjs");

const base = { joined: true, connected: true, receiving: true, state: "idle", preparing: false,
  can_join: false, can_start: false, can_stop: true, can_wake: false, can_send: true,
  blocked: null, execution_blocked: null };
const contacts = ["翻译", "校对"].map((name, i) => ({ ...base, name, session_id: "s" + i,
  contact_id: "c" + i, conversation_id: "v" + i }));
const history = c => ({ contact_id: c.contact_id, conversation_id: c.conversation_id, id: "m" + c.contact_id,
  content: "历史", mine: false, seq: 1, created_at: new Date().toISOString() });
const writes = [];
const shells = ["classic", "side-right", "top-nav", "collapsible"];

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
  // 只算实际显示出来的元素。display:none 或宽高为零的记为 null。
  const layout = () => read(() => {
    const box = selector => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      if (getComputedStyle(node).display === "none" || rect.width < 1 || rect.height < 1) return null;
      return { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) };
    };
    return {
      nav: box("#root > nav"), aside: box("#root > aside"), main: box("#root > main"),
      back: box("#back"), toggle: box(".side-toggle"), connection: box("#connection"),
      width: innerWidth, chat: document.body.dataset.chat, opens: document.body.dataset.opens,
    };
  });
  const resize = async width => {
    win.setContentSize(width, 760);
    await until(expected => innerWidth === expected, width);
  };
  const settingsOpen = () => read(() => document.querySelector("#preferences").matches(":popover-open"));
  // 经设置弹出层里的结构下拉框选择，与用户操作走同一入口。
  const pick = async shell => {
    if (!await settingsOpen()) await click("#settings");
    await until(() => document.querySelector("#preferences").matches(":popover-open"));
    await read(id => {
      const select = document.querySelector("[data-testid='appearance-shell']");
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, shell);
    await until(id => document.body.dataset.shell === id, shell);
    // 设置弹出层贴着设置按钮展开，完整落在窗口内。
    const place = await read(() => {
      const panel = document.querySelector("#preferences").getBoundingClientRect();
      const button = document.querySelector("#settings").getBoundingClientRect();
      return { panel: [panel.left, panel.top, panel.right, panel.bottom], button: [button.left, button.top, button.right, button.bottom],
        width: innerWidth, height: innerHeight };
    });
    const [pl, pt, pr, pb] = place.panel;
    const [bl, bt, br, bb] = place.button;
    assert.ok(pl >= 0 && pt >= 0 && pr <= place.width && pb <= place.height, `${shell} 设置弹出层超出窗口 ${JSON.stringify(place)}`);
    const beside = (pl >= br - 1 && pl - br <= 16) || (bl >= pr - 1 && bl - pr <= 16);
    const stacked = (pt >= bb - 1 && pt - bb <= 16) || (bt >= pb - 1 && bt - pb <= 16);
    const overlapX = pl < br && pr > bl;
    const overlapY = pt < bb && pb > bt;
    assert.ok((beside && overlapY) || (stacked && overlapX), `${shell} 设置弹出层没有贴着设置按钮 ${JSON.stringify(place)}`);
    await click("#settings");
    await until(() => !document.querySelector("#preferences").matches(":popover-open"));
  };

  await resize(1200);
  await until(() => document.querySelectorAll(".conversation").length === 2);
  await click('.conversation[data-id="c0"]');
  await until(() => !!document.querySelector('#history article[data-id="mc0"]'));
  // 输入一段草稿并选中其中几个字，记下对话和输入框元素。之后每次切换都核对它们没有被重建。
  await read(() => {
    const draft = document.querySelector("#draft");
    draft.value = "切换结构时草稿应保留";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    draft.setSelectionRange(2, 4);
    window.kept = { draft, chat: document.querySelector("#chat") };
  });
  const intact = () => read(() => {
    const draft = document.querySelector("#draft");
    return draft === window.kept.draft && document.querySelector("#chat") === window.kept.chat &&
      draft.value === "切换结构时草稿应保留" && draft.selectionStart === 2 && draft.selectionEnd === 4;
  });

  for (const shell of shells) {
    await resize(1200);
    await pick(shell);
    assert.equal(await intact(), true, `${shell}：切换后对话、草稿或选区被重建`);

    let wide = await layout();
    assert.equal(wide.opens, "side");
    assert.equal(wide.chat, "open");
    assert.ok(wide.nav && wide.aside && wide.main && wide.connection, `${shell} 宽窗应显示三个区域和连接状态 ${JSON.stringify(wide)}`);
    assert.equal(wide.back, null, `${shell} 宽窗下列表可见，不需要返回按钮`);
    if (shell === "classic" || shell === "collapsible") {
      assert.ok(wide.nav.x < wide.aside.x && wide.aside.x < wide.main.x, `${shell} 应为导航、列表、内容从左到右 ${JSON.stringify(wide)}`);
    } else if (shell === "side-right") {
      assert.ok(wide.nav.x < wide.main.x && wide.main.x < wide.aside.x, `${shell} 应把列表放在右侧 ${JSON.stringify(wide)}`);
    } else {
      assert.ok(wide.nav.y < wide.aside.y && wide.nav.y < wide.main.y && wide.aside.x < wide.main.x,
        `${shell} 应把导航放在顶部 ${JSON.stringify(wide)}`);
      assert.ok(wide.nav.w >= 1190, `${shell} 顶部导航应横跨窗口`);
    }
    if (shell === "collapsible") {
      assert.ok(wide.toggle, "可收起列表应显示收起按钮");
      await click(".side-toggle");
      const folded = await layout();
      assert.equal(folded.aside, null, "收起后侧栏不显示");
      assert.ok(folded.main.x <= folded.nav.x + folded.nav.w + 1, "收起后内容区紧挨导航栏");
      assert.ok(folded.back, "收起后可以用返回按钮回到列表");
      assert.equal(await intact(), true, "收起侧栏不应重建对话");
      await click(".side-toggle");
      wide = await layout();
      assert.ok(wide.aside && wide.aside.x < wide.main.x, "再次展开后侧栏回到原位");
    } else {
      assert.equal(wide.toggle, null, `${shell} 不支持收起，不显示收起按钮`);
    }

    await resize(800);
    const medium = await layout();
    assert.ok(medium.aside && medium.main, `${shell} 中等宽度仍并排显示`);
    assert.ok(medium.aside.w <= Math.ceil(medium.width * 0.3), `${shell} 中等宽度侧栏应让出空间 ${JSON.stringify(medium)}`);

    await resize(600);
    let narrow = await layout();
    assert.equal(narrow.aside, null, `${shell} 窄窗打开对话后让出侧栏`);
    assert.ok(narrow.main && narrow.back && narrow.connection, `${shell} 窄窗对话占满并可返回 ${JSON.stringify(narrow)}`);
    await click("#back");
    narrow = await layout();
    assert.equal(narrow.chat, "closed");
    assert.ok(narrow.aside, `${shell} 返回后显示列表`);
    assert.equal(narrow.main, null, `${shell} 列表在侧栏的页面没有对话时列表占满`);
    await click("#contacts");
    narrow = await layout();
    assert.equal(narrow.opens, "content");
    assert.ok(narrow.aside && narrow.main && narrow.aside.y < narrow.main.y, `${shell} 通讯录窄窗时分类在内容上方 ${JSON.stringify(narrow)}`);
    await click("#messages");
    await click('.conversation[data-id="c0"]');
    await until(() => document.body.dataset.chat === "open" && !!document.querySelector("#draft"));
    // 返回列表会关闭对话，重新打开是新的对话元素。草稿由会话模型保存，文字应原样回来。
    assert.equal(await read(() => document.querySelector("#draft").value), "切换结构时草稿应保留", `${shell}：重新打开后草稿应保留`);
    await read(() => {
      const draft = document.querySelector("#draft");
      draft.setSelectionRange(2, 4);
      window.kept = { draft, chat: document.querySelector("#chat") };
    });
  }

  // 选择保存在本机，重载窗口后仍然生效。
  await resize(1200);
  await pick("top-nav");
  const file = join(app.getPath("userData"), "appearance.json");
  const saved = () => JSON.parse(readFileSync(file, "utf8")).shell;
  for (let i = 0; i < 50 && saved() !== "top-nav"; i += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(saved(), "top-nav");
  const loaded = once(view, "did-finish-load");
  view.reload();
  await loaded;
  await until(() => document.body.dataset.shell === "top-nav");
  await pick("classic");

  assert.deepEqual(writes, [], "切换结构不应产生任何产品写操作");
  console.log("四种结构经设置入口切换：宽、中、窄三档排法正确，设置弹出层贴着按钮，草稿和选区不重建，重载后保留，产品写操作为零。");
});
