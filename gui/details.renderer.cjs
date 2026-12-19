const assert = require("node:assert/strict");
const exercise = require("./window-fixture.cjs");
const side = { contact_id: "one", conversation_id: "chat" };
const contact = { ...side, session_id: "A", name: "写作", joined: true, connected: true, receiving: true, can_send: true };
const settings = { title: "写作", auto_start: false, join_communication: true };
let current = { session_id: "A", instance_id: "local", joined: true, connected: true, receiving: true,
  settings, can_edit: true, can_change_communication: true, blocked: null };
let fault, hold;
const writes = [];
exercise(async (op, emit) => {
  switch (op.action) {
    case "contacts": return { contacts: [contact], profiles: [] };
    case "recent": return { conversations: [{ ...side, last: { ...side, content: "上一条", seq: 1 } }] };
    case "history": return { ...side, messages: [] };
    case "inspect": return { workspace: { source: "catalog", name: "素材", status: "ready" }, last_run: { status: "completed" } };
    case "session_settings": return hold ? hold.promise : current;
    case "update_session":
      writes.push(op);
      if ("expected_joined" in op && (current.joined !== op.expected_joined ||
        op.changes.join_communication !== op.expected_joined)) throw Error("communication_mismatch");
      if (["invalid_request","forbidden","session_busy","session_uncertain","resume_unavailable"].includes(fault)) throw Error(fault);
      if (fault === "settings_conflict") current.settings = { ...current.settings, title: "另一窗口" };
      else if (fault === "communication_mismatch") current.joined = false;
      else current.settings = { ...current.settings, ...op.changes };
      if (fault) {
        if (fault === "disconnected") Object.assign(current, { joined: true, receiving: false });
        throw Error(fault);
      }
      current.joined = current.settings.join_communication;
      emit({ type: "contact", contact: { ...contact, joined: current.joined, name: current.settings.title } });
      return current;
    default: throw Error("forbidden");
  }
}, async ({ read, click, until, calls, emit }) => {
  await until(() => !!document.querySelector(".conversation"));
  await click(".conversation");
  assert.ok(await read(() => !!document.querySelector("#session-details")), "原聊天缺少详情入口");
  const open = async () => {
    await click("#session-details");
    await until(() => document.querySelector("#details-dialog[open] #detail-name")?.value);
  };
  const edit = name => read(title => {
    const input = document.querySelector("#detail-name");
    input.value = title;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, name);
  const status = text => until(t => document.querySelector("#detail-result").textContent.includes(t) &&
    !document.querySelector("#detail-reload").disabled, text);
  await open();
  const body = await read(() => document.querySelector("#details-dialog").innerText);
  for (const word of ["素材", "启动配置 local", "最近执行", "完成", "已连接", "已加入", "收件中"]) assert.ok(body.includes(word), word);
  assert.doesNotMatch(body, /实例|最近执行\s*执行/);
  await edit("  审核  ");
  await click("#detail-auto");
  await click("#detail-save");
  await status("已保存");
  assert.deepEqual(writes[0], { action: "update_session", session_id: "A", expected: settings, changes: { title: "审核", auto_start: true } });
  await click("#detail-close");
  assert.equal(await read(() => document.querySelector("#name").textContent), "审核");
  await click("#contacts");
  await click(".person .open");
  await open();
  fault = "settings_conflict";
  await edit("旧输入");
  await click("#detail-save");
  await status("重新确认");
  assert.equal(await read(() => document.querySelector("#detail-name").value), "另一窗口");
  assert.equal(writes.length, 2);
  fault = "disconnected";
  await click("#detail-join");
  await until(() => document.querySelector("#detail-warning").innerText.includes("重连"));
  const risk = await read(() => document.querySelector("#detail-warning").innerText);
  assert.match(risk, /保留历史.*当前聊天.*收发/);
  await click("#detail-save");
  await status("重新读取");
  assert.deepEqual(writes[2].changes, { join_communication: false });
  assert.ok(await read(() => !document.querySelector("#detail-join").checked &&
    document.querySelector("#details-dialog").innerText.includes("已加入") && document.querySelector("#detail-save").disabled));
  await edit("不隐式退出");
  assert.ok(await read(() => document.querySelector("#detail-save").disabled));
  fault = null;
  await click("#detail-repair");
  await click("#detail-save");
  await status("已保存");
  assert.deepEqual(writes[3].changes, { title: "不隐式退出", join_communication: false });
  await click("#detail-join");
  await click("#detail-save");
  await status("已保存");
  assert.equal(writes[4].changes.join_communication, true);
  fault = "communication_mismatch";
  await edit("需另行确认");
  await click("#detail-save");
  await status("重新确认通信");
  assert.ok(await read(() => !document.querySelector("#detail-confirm").hidden &&
    !document.querySelector("#detail-repair").checked && document.querySelector("#detail-save").disabled));
  Object.assign(current, { joined: true, can_change_communication: false, blocked: "resume_unavailable" });
  await click("#detail-reload");
  await until(() => document.querySelector("#detail-warning").innerText.includes("无法恢复"));
  assert.ok(await read(() => document.querySelector("#detail-join").disabled && !document.querySelector("#detail-name").disabled));
  fault = null;
  Object.assign(current, { joined: false, receiving: false, blocked: "workspace_revoked" });
  await click("#detail-reload");
  await until(() => document.querySelector("#detail-warning").innerText.includes("撤销"));
  assert.ok(await read(() => document.querySelector("#detail-confirm").innerText.includes("按实际状态修正设置") &&
    !document.querySelector("#detail-confirm").hidden && document.querySelector("#detail-join").disabled));
  assert.match(await read(() => document.querySelector("#detail-warning").innerText), /已保存.*加入.*实际.*未加入/);
  await click("#detail-repair");
  assert.ok(await read(() => !document.querySelector("#detail-save").disabled));
  const same = { ...contact, joined: false, receiving: false, starred: true };
  await edit("草稿");
  const count = calls.filter(op => op.action === "session_settings").length;
  emit({ type: "contact", contact: same });
  await until(() => document.querySelector("#starred span").textContent === "1");
  assert.ok(await read(() => document.querySelector("#detail-repair").checked), "星标不应撤销确认");
  emit({ type: "contact", contact: { ...same, state: "running", blocked: "session_busy" } });
  await until(() => document.querySelector("#detail-warning").innerText.includes("重新读取"));
  assert.ok(await read(() => document.querySelector("#detail-repair").checked && document.querySelector("#detail-name").value === "草稿"));
  current.connected = false;
  emit({ type: "contact", contact: { ...contact, joined: false, receiving: false, connected: false } });
  await until(() => !document.querySelector("#detail-repair").checked && document.querySelector("#detail-save").disabled);
  assert.equal(calls.filter(op => op.action === "session_settings").length, count);
  assert.equal(await read(() => document.querySelector("#detail-name").value), "草稿");
  assert.match(await read(() => document.querySelector("#detail-warning").innerText), /重新读取/);
  await edit(current.settings.title);
  await click("#detail-repair");
  await click("#detail-save");
  await status("已保存");
  assert.deepEqual(writes[6].changes, { join_communication: false });
  assert.equal(writes[6].expected.join_communication, true);
  await edit("保留这份修改");
  for (const [code, reason] of Object.entries({ invalid_request:"无效", forbidden:"权限", session_busy:"忙碌",
    session_uncertain:"待核实", resume_unavailable:"无法恢复" })) {
    fault = code;
    await click("#detail-save");
    await status(reason);
    assert.doesNotMatch(await read(() => document.querySelector("#detail-result").textContent), /可能已保存/);
    assert.equal(await read(() => document.querySelector("#detail-name").value), "保留这份修改");
    assert.deepEqual(writes.at(-1).expected, current.settings);
  }
  fault = null;
  console.log("星标与执行变化保留修复确认，连接变化提醒重读并保留草稿，五种保存拒绝均按原因显示。");
  Object.assign(current, { joined: true });
  await click("#detail-reload");
  await until(() => !document.querySelector("#detail-confirm").hidden);
  await click("#detail-repair");
  // 未收到联系人推送时，另一个窗口已将实际成员状态恢复到保存值。
  current.joined = false;
  await click("#detail-save");
  await until(() => !document.querySelector("#detail-reload").disabled);
  assert.equal(current.joined, false, "不能用过期确认改变已恢复的成员状态");
  assert.equal(current.settings.join_communication, false);
  await status("重新确认通信");
  assert.ok(await read(() => document.querySelector("#detail-confirm").hidden && !document.querySelector("#detail-repair").checked));
  assert.deepEqual(writes.filter(op => "expected_joined" in op).map(op => op.expected_joined), [false,true]);
  assert.equal(writes.at(-1).changes.join_communication, true);
  console.log("仅受限修正携带确认时的实际成员状态，冲突重读且不重提，正常修改省略。");
  current.joined = true;
  Object.assign(current, { can_edit: false, can_change_communication: false, blocked: "forbidden", instance_id: null });
  await click("#detail-reload");
  await until(() => document.querySelector("#details-dialog").innerText.includes("只读"));
  assert.ok(await read(() => ["#detail-name","#detail-auto","#detail-join","#detail-save"].every(s => document.querySelector(s).matches(":disabled"))));
  await click("#detail-close");
  hold = Promise.withResolvers();
  await click("#session-details");
  await click("#detail-close");
  const stale = hold;
  hold = null;
  await open();
  stale.resolve({ ...current, settings: { ...settings, title: "旧窗口" } });
  await until(() => document.querySelector("#detail-name").value === "不隐式退出");
  assert.equal(writes.length, 13);
  assert.ok(await read(() => document.querySelector("#detail-confirm").hidden));
  console.log("受限修复只按实际成员状态写回，连接变化后撤销确认，完全只读不可修复。");
  assert.ok(calls.every(c => ["contacts","history","recent","session_settings","inspect","update_session"].includes(c.action)));
  console.log("详情双入口、最小修改、冲突重读、失败后已保存、通信修复与加入、只读和过期响应均通过。");
});
