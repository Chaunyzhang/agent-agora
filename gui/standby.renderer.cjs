// 真实窗口和普通提交入口。仅模拟本次临时目录的产品端点，按实际请求核对副作用。
const assert = require("node:assert/strict");
const exercise = require("./window-fixture.cjs");

const standby = { joined: true, connected: false, receiving: false, state: "offline", preparing: false,
  can_join: false, can_start: true, can_stop: false, can_wake: true, can_send: true,
  blocked: null, execution_blocked: null };
const contacts = ["翻译", "校对"].map((name, i) => ({ ...standby, name, session_id: "s"+i,
  contact_id: "c"+i, conversation_id: "v"+i, ...(i && { publisher: "agent" }) }));
const history = c => ({ contact_id: c.contact_id, conversation_id: c.conversation_id, id: "m"+c.contact_id,
  content: "历史", mine: false, seq: 1, created_at: new Date().toISOString() });
const writes = [];
let refuse = false;
exercise((op, emit) => {
  const item = contacts.find(c => c.session_id === op.session_id || c.contact_id === op.target?.contact_id);
  switch (op.action) {
    case "contacts": return { contacts, profiles: [{ instance_id: "test", agent: "test" }] };
    case "recent": return { conversations: contacts.slice(0, 2).map(c => ({ ...c, last: history(c) })) };
    case "history": return { ...item, messages: [history(item)] };
    case "session_settings": return { ...item, can_edit: true, can_change_communication: true,
      settings: { title: item.name, auto_start: false, join_communication: item.joined } };
    case "inspect": return { workspace: { source: "private", status: "ready" } };
    case "workspaces": return { default_workspace: { source: "private", status: "ready" }, workspaces: [] };
  }
  writes.push(op);
  switch (op.action) {
    case "send": return { ...item, request_id: op.request_id, stored: true, message_id: "new"+writes.length, status: "stored" };
    case "create": {
      const id = contacts.length;
      const created = { ...standby, name: op.title, session_id: "s"+id, contact_id: "c"+id, conversation_id: "v"+id,
        joined: false, can_join: true, can_send: false, can_wake: false, blocked: "not_joined", execution_blocked: "not_joined" };
      contacts.push(created);
      return created;
    }
    case "join":
    case "start":
    case "stop":
      if (refuse) throw Error("forbidden");
      Object.assign(item, standby, op.action === "start" && { connected: true, receiving: true, state: "idle",
        can_start: false, can_stop: true, can_wake: false });
      emit({ type: "contact", contact: item });
      return item;
    default: throw Error("forbidden");
  }
}, async ({ win, read, click, until, emit }) => {
  const visible = label => until(s => document.querySelector("#presence")?.textContent === s, label);
  const open = async i => {
    await click('.conversation[data-id="c'+i+'"]');
    await until(id => !!document.querySelector('#history article[data-id="m'+id+'"]'), "c"+i);
  };
  await until(() => document.querySelectorAll(".conversation").length === 2);
  await open(0);
  await open(1);
  await click("#contacts");
  await click('.person[data-id="c0"] .open');
  await until(() => !!document.querySelector('#history article[data-id="mc0"]'));
  await click("#session-details");
  await until(() => document.querySelector("#detail-live").textContent.includes("已加入"));
  await click("#detail-close");
  assert.deepEqual(writes, [], "切换、阅读历史、打开详情不应启动、加入或发送");
  console.log("消息、通讯录与详情切换，写操作为零");
  for (const i of [0, 1]) {
    if (i) await click("#messages");
    const content = i ? "按钮提交" : "回车提交";
    await read(text => {
      const d = document.querySelector("#draft");
      d.value = text;
      d.dispatchEvent(new Event("input"));
      d.focus();
    }, content);
    if (i) await click("#composer button[type=submit]");
    else for (const type of ["keyDown", "keyUp"]) win.webContents.sendInputEvent({ type, keyCode: "Return" });
    await until(() => document.querySelector("#draft").value === "");
    assert.equal(writes.length, i+1);
    assert.ok(writes[i].request_id);
    assert.deepEqual(writes[i], { action: "send", target: { contact_id: "c"+i }, request_id: writes[i].request_id, content });
  }
  assert.equal(await read(() => document.querySelector("#presence").textContent), "待机");
  assert.equal(await read(() => !!document.querySelector("#toggle, #wake-send, .person .power")), false);
  const update = patch => {
    Object.assign(contacts[1], patch);
    emit({ type: "contact", contact: contacts[1] });
  };
  update({ preparing: true, execution_blocked: "session_busy", can_start: false });
  await visible("正在准备");
  update({ preparing: false, state: "running", connected: true, receiving: true });
  await visible("正在处理");
  update({ state: "unknown", execution_blocked: "session_uncertain" });
  await visible("需要核实");
  update(standby);
  await visible("待机");
  await click("#session-details");
  await until(() => !document.querySelector("#detail-preheat")?.disabled && !document.querySelector("#detail-name").disabled);
  assert.match(await read(() => document.querySelector("#detail-auto").parentElement.innerText), /后台启动时预热/);
  await read(() => { document.querySelector("#detail-name").value = "保留草稿"; });
  await click("#detail-preheat");
  await visible("空闲");
  await until(() => !document.querySelector("#detail-release").disabled);
  await click("#detail-release");
  await visible("待机");
  assert.equal(await read(() => document.querySelector("#detail-name").value), "保留草稿");
  assert.deepEqual(writes.slice(2), [{ action:"start", session_id:"s1" }, { action:"stop", session_id:"s1" }]);
  await click("#detail-close");
  console.log("待机回车与按钮各发送一次，准备、处理、核实、空闲及详情预热和释放通过");

  await click("#contacts");
  await click("#back");
  for (const [index, join] of [[2, false], [3, true], [4, true]]) {
    refuse = index === 4;
    await click("#directory .create");
    await until(() => !document.querySelector("#new-session [type=submit]").disabled);
    assert.equal(await read(() => document.querySelector("#create-join").checked), false);
    if (join) await click("#create-join");
    const before = writes.length;
    await click("#new-session [type=submit]");
    await until(id => document.querySelector("#history")?.dataset.id === id, "c"+index);
    await visible(join && !refuse ? "待机" : "未加入通信");
    if (refuse) await until(() => document.querySelector("#notice")?.textContent.includes("权限"));
    assert.deepEqual(writes.slice(before).map(op => op.action), join ? ["create", "join"] : ["create"]);
    if (join) assert.deepEqual(writes.at(-1), { action:"join", session_id:"s"+index });
    if (!join || refuse) assert.equal(await read(() => document.querySelector("#draft").disabled), true);
    await click("#back");
  }
  console.log("新建默认未加入，明确勾选只加入一次，拒绝时保留已创建会话，未自动预热或另行授权");
});
