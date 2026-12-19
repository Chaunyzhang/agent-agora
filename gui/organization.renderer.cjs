// 真实窗口核对组织显示。同一个通讯录组件先后收到有层级和平铺两种组织数据：
// 侧栏按部门树列出分类并显示人数，部门分类含下级成员；树状视图按部门分组；平铺时只剩固定分类，
// 已选的部门不再存在时回到全部联系人；列表与树状视图对同一份数据显示的状态一致；产品写操作为零。
const assert = require("node:assert/strict");
const exercise = require("./window-fixture.cjs");

const base = { joined: true, connected: true, receiving: true, state: "idle", preparing: false,
  can_join: false, can_start: false, can_stop: true, can_wake: false, can_send: true,
  blocked: null, execution_blocked: null };
const people = [
  { name: "甲", node: "hq", lead: true, starred: true },
  { name: "乙", node: "eng", lead: true },
  { name: "丙", node: "eng", lead: false },
  { name: "丁", node: "qa", lead: true, connected: false, receiving: false, can_stop: false },
  { name: "戊", node: "ops", lead: true },
  { name: "己", starred: true },
].map((one, i) => ({ ...base, ...one, session_id: "s" + i, contact_id: "c" + i, conversation_id: "v" + i }));
const hierarchy = { template: "hierarchy", nodes: [
  { id: "hq", name: "总部", parent: null, order: 0 },
  { id: "eng", name: "研发部", parent: "hq", order: 1 },
  { id: "qa", name: "测试组", parent: "eng", order: 0 },
  { id: "ops", name: "运营部", parent: "hq", order: 2 },
] };
// 平铺：同样六位联系人，前五位是成员但没有部门。
const flat = { template: "flat", nodes: [] };
const flatPeople = people.map(({ node, lead, ...rest }) => (node ? { ...rest, node: null, lead: false } : rest));
let data = { contacts: people, organization: hierarchy };
const history = c => ({ contact_id: c.contact_id, conversation_id: c.conversation_id, id: "m" + c.contact_id,
  content: "历史", mine: false, seq: 1, created_at: new Date().toISOString() });
const writes = [];

exercise(op => {
  const item = data.contacts.find(c => c.session_id === op.session_id || c.contact_id === op.target?.contact_id);
  switch (op.action) {
    case "contacts": return { contacts: data.contacts, organization: data.organization,
      profiles: [{ instance_id: "test", agent: "test" }] };
    case "recent": return { conversations: data.contacts.map(c => ({ ...c, last: history(c) })) };
    case "history": return { ...item, messages: [history(item)] };
  }
  writes.push(op);
  throw Error("forbidden");
}, async ({ win, read, click, until, emit }) => {
  const openSettings = async () => {
    if (!await read(() => document.querySelector("#preferences").matches(":popover-open"))) await click("#settings");
    await until(() => document.querySelector("#preferences").matches(":popover-open"));
  };
  const closeSettings = async () => {
    await click("#settings");
    await until(() => !document.querySelector("#preferences").matches(":popover-open"));
  };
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
  const sidebar = () => read(() => ({
    all: document.querySelector("#all span").textContent,
    starred: document.querySelector("#starred span").textContent,
    branches: Array.from(document.querySelectorAll("#groups .branch"), node => ({
      node: node.dataset.node, depth: node.dataset.depth, name: node.querySelector("strong").textContent,
      count: node.querySelector("span").textContent, indent: parseFloat(getComputedStyle(node).paddingInlineStart),
      current: node.getAttribute("aria-current"),
    })),
  }));
  const listed = () => read(() => Array.from(document.querySelectorAll("#people .person"), node => node.querySelector("strong").textContent));
  const states = () => read(() => Object.fromEntries(Array.from(document.querySelectorAll("#people .person"), node => {
    const status = node.querySelector(".status");
    return [node.dataset.id, [status.textContent, status.dataset.running, status.title,
      node.querySelector(".star").getAttribute("aria-pressed")]];
  })));
  const groups = () => read(() => Array.from(document.querySelectorAll("#people .branch-group"), group => ({
    node: group.dataset.node ?? null, title: group.querySelector("h3")?.textContent ?? null,
    indent: parseFloat(getComputedStyle(group).paddingInlineStart),
    members: Array.from(group.querySelectorAll(".person"), node =>
      node.querySelector("strong").textContent + (node.querySelector(".role") ? "*" : "")),
  })));
  const chooseBranch = async id => {
    await click(`#groups .branch[data-node="${id}"]`);
    await until(next => document.querySelector(`#groups .branch[data-node="${next}"]`)?.getAttribute("aria-current") === "true", id);
  };

  win.setContentSize(1200, 760);
  await until(() => innerWidth === 1200 && document.querySelectorAll(".conversation").length === 6);
  await click("#contacts");
  await until(() => document.body.dataset.entry === "contacts" && document.querySelectorAll("#people .person").length === 6);

  // 有层级：两个固定分类之后是部门树，人数含下级部门，按层级缩进。
  const tree = await sidebar();
  assert.equal(tree.all, "6");
  assert.equal(tree.starred, "2");
  assert.deepEqual(tree.branches.map(b => [b.node, b.depth, b.name, b.count]), [
    ["hq", "0", "总部", "5"], ["eng", "1", "研发部", "3"], ["qa", "2", "测试组", "1"], ["ops", "1", "运营部", "1"],
  ]);
  const [hq, eng, qa, ops] = tree.branches;
  assert.ok(hq.indent < eng.indent && eng.indent < qa.indent && ops.indent === eng.indent, `部门应按层级缩进 ${JSON.stringify(tree.branches)}`);
  const listStates = await states();

  await chooseBranch("eng");
  assert.equal(await read(() => document.querySelector("#category").textContent), "研发部");
  assert.deepEqual(await listed(), ["乙", "丙", "丁"], "部门分类包含下级部门的成员");
  assert.equal(await read(() => document.querySelector("#all").getAttribute("aria-current")), null);
  await chooseBranch("qa");
  assert.deepEqual(await listed(), ["丁"]);
  await click("#starred");
  await until(() => document.querySelector("#category").textContent === "星标联系人");
  assert.deepEqual(await listed(), ["甲", "己"], "星标仍是固定分类");

  // 树状视图：按部门分组，负责人在前并标出，组织之外的联系人在「未分组」。
  await click("#all");
  await until(() => document.querySelectorAll("#people .person").length === 6);
  await pickView("tree");
  const all = await groups();
  assert.deepEqual(all.map(g => [g.node, g.title, g.members]), [
    ["hq", "总部", ["甲*"]], ["eng", "研发部", ["乙*", "丙"]], ["qa", "测试组", ["丁*"]], ["ops", "运营部", ["戊*"]],
    [null, "未分组", ["己"]],
  ]);
  assert.ok(all[0].indent < all[1].indent && all[1].indent < all[2].indent, `树状分组应按层级缩进 ${JSON.stringify(all)}`);
  assert.deepEqual(await states(), listStates, "树状视图与列表视图显示的状态应一致");
  await chooseBranch("eng");
  assert.deepEqual((await groups()).map(g => [g.node, g.members]), [["eng", ["乙*", "丙"]], ["qa", ["丁*"]]]);
  await read(() => {
    const input = document.querySelector("#find-contact");
    input.value = "丁";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await until(() => document.querySelectorAll("#people .person").length === 1);
  assert.deepEqual((await groups()).map(g => [g.node, g.members]), [["eng", []], ["qa", ["丁*"]]],
    "只有下级有匹配时保留上级标题");

  // 换成平铺：同一个组件收到新的组织数据。部门分类不再存在，回到全部联系人；侧栏只剩两个固定分类。
  data = { contacts: flatPeople, organization: flat };
  emit({ type: "reset", cursor: "test.1" });
  await until(() => document.querySelectorAll("#groups .branch").length === 0);
  await until(() => document.querySelector("#category").textContent === "全部联系人");
  const plain = await sidebar();
  assert.deepEqual([plain.all, plain.starred, plain.branches], ["6", "2", []]);
  assert.equal(await read(() => document.querySelector("#groups .branches")), null);
  assert.equal(await read(() => document.querySelector("#all").getAttribute("aria-current")), "true");
  // 树状视图没有部门时与列表相同：一组、无标题。
  await read(() => {
    const input = document.querySelector("#find-contact");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await until(() => document.querySelectorAll("#people .person").length === 6);
  assert.deepEqual((await groups()).map(g => [g.node, g.title, g.members.length]), [[null, null, 6]]);
  assert.deepEqual(await states(), listStates, "平铺后同样六位联系人的状态不变");
  await pickView("list");
  assert.deepEqual(await listed(), ["甲", "乙", "丙", "丁", "戊", "己"]);

  // 再换回有层级：部门树回来，选择部门照常。
  data = { contacts: people, organization: hierarchy };
  emit({ type: "reset", cursor: "test.2" });
  await until(() => document.querySelectorAll("#groups .branch").length === 4);
  await chooseBranch("ops");
  assert.deepEqual(await listed(), ["戊"]);

  // 窄窗：部门接在固定分类后横排，内容区仍可见。
  win.setContentSize(600, 760);
  await until(() => innerWidth === 600);
  const narrow = await read(() => {
    const boxes = Array.from(document.querySelectorAll("#groups button"), node => node.getBoundingClientRect());
    return { visible: boxes.every(box => box.width > 0 && box.height > 0), row: boxes.every(box => Math.abs(box.top - boxes[0].top) < 4) };
  });
  assert.deepEqual(narrow, { visible: true, row: true }, "窄窗时分类横排");
  win.setContentSize(1200, 760);
  await until(() => innerWidth === 1200);

  assert.deepEqual(writes, [], "切换分类、视图和组织数据不应产生任何产品写操作");
  console.log("有层级和平铺两种组织数据驱动同一个通讯录：部门树分类、人数、下级成员、树状分组、负责人标记和状态一致，平铺时回到固定分类，产品写操作为零。");
});
