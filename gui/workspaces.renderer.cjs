// 真实 Electron 窗口，替换本机启动器、系统选择和隔离服务响应。
const assert = require("node:assert/strict");
const { registerHooks } = require("node:module");
const { dialog } = require("electron");
const exercise = require("./window-fixture.cjs");
const profiles = ["codex", "claude"].map(agent => ({ instance_id: agent, agent, enabled: true, available: true }));
const privateArea = { source: "private", status: "ready" };
const catalog = [{ workspace_id: "docs", name: "资料", status: "ready" },
  { workspace_id: "gone", name: "归档", status: "revoked" }];
const contacts = ["校对", "翻译", "排版"].map((name, n) => ({
  name, session_id: "s"+n, contact_id: "c"+n, conversation_id: "v"+n, joined: true, connected: false,
  can_start: n > 0, blocked: n ? "offline" : "workspace_changed",
}));
let status = "changed", pause, late, holdContacts, failure = true;
const longId = "abc12345" + "7".repeat(56);
const local = { state: "running", version: "v1", can_manage: true, profiles };
const dialogs = [], registrations = [];
let choice, approved = false;
dialog.showOpenDialog = async (_win, opts) => {
  assert.deepEqual(opts.properties, ["openDirectory"]);
  return { canceled: !choice, filePaths: choice ? [choice] : [] };
};
dialog.showMessageBox = async (_win, opts) => {
  dialogs.push(opts);
  return { response: approved ? 1 : opts.cancelId };
};
globalThis.workspaceLauncher = () => ({
  inspect: async () => structuredClone(local),
  async addWorkspace(input, hooks) {
    assert.deepEqual(input, { version: local.version, instance_id: "claude" });
    const path = await hooks.choose();
    if (!path || !await hooks.confirm({ path, instance_id: input.instance_id }) || !hooks.valid()) return { error: "cancelled" };
    registrations.push(path);
    local.version = "v2";
    catalog.push({ workspace_id: longId, name: "参考", status: "ready" });
    return { workspace_id: longId, path }; // 路径不得透传。
  },
});
registerHooks({ load(url, ctx, next) {
  if (url.endsWith("/product/local-launch.mjs")) return { format: "module", shortCircuit: true,
    source: "export const createLocalLauncher = globalThis.workspaceLauncher;" };
  return next(url, ctx);
} });

exercise(async op => {
  switch (op.action) {
    case "contacts": return holdContacts ? holdContacts.promise : { profiles, contacts };
    case "recent": return { conversations: [] };
    case "history": return { ...contacts.find(c => c.contact_id === op.target.contact_id), messages: [] };
    case "session_settings": return { ...contacts.find(c => c.session_id === op.session_id),
      settings: { title: "草案", auto_start: false, join_communication: true }, can_edit: true, can_change_communication: true };
    case "inspect": return op.session_id === "s0" ? { workspace: {
      source: status === "unverified" ? "unverified" : "catalog", status, name: "资料", session_ids: ["s0", "s1", "不可见"] } } :
      late ? late.promise : { workspace: privateArea };
    case "workspaces": return op.instance_id === "codex" ? pause?.promise ??
      { default_workspace: privateArea, workspaces: [] } :
      { default_workspace: { source: "default", status: "changed" }, workspaces: catalog };
    case "create":
      if (failure) throw Error("workspace_changed");
      return contacts[0];
    default: throw Error("forbidden");
  }
}, async ({ click, read, until, calls, home, emit }) => {
  const choose = (id, value) => read((id, value) => {
    const node = document.getElementById(id);
    node.value = value;
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }, id, value);
  const creates = () => calls.filter(c => c.action === "create");
  const selected = value => until(v => document.querySelector("#workspace").value === v &&
    !document.querySelector("#new-session [type=submit]").disabled, value);
  const error = () => until(() => !document.querySelector("#create-error").hidden);
  await until(() => !document.querySelector(".create").disabled);
  pause = Promise.withResolvers();
  await click(".create");
  assert.ok(await read(() => !!document.querySelector("#workspace")), "新建会话缺少工作区选择");
  await choose("agent", "claude");
  await until(() => document.querySelector('#workspace [value="gone"]')?.disabled);
  pause.resolve({ default_workspace: privateArea, workspaces: [] });
  pause = null;
  assert.ok(await read(() => document.querySelector("#new-session [type=submit]").disabled));
  await choose("workspace", "docs");
  await selected("docs");
  const submit = "#new-session [type=submit]";
  await click(submit);
  await error();
  await click(submit);
  await until(() => !document.querySelector("#new-session [type=submit]").disabled);
  assert.equal(creates().length, 2);
  assert.deepEqual(creates()[0], creates()[1]);
  assert.equal(creates()[0].workspace_id, "docs");
  await choose("workspace", "private");
  await click(submit);
  await until(() => !document.querySelector("#new-session [type=submit]").disabled);
  assert.notEqual(creates()[2].request_id, creates()[0].request_id);
  assert.equal(creates()[2].workspace_id, "private");
  local.version = "changed";
  await click("#workspace-add");
  await until(() => !document.querySelector("#workspace-add").disabled &&
    document.querySelector("#workspace-note").textContent.includes("配置已变化"));
  assert.equal(dialogs.length, 0);
  choice = home + "/sample";
  assert.ok(await read(() => document.querySelector("#workspace-add").offsetWidth), "已获管理权应提供登记入口");
  await click("#workspace-add");
  await until(() => !document.querySelector("#workspace-add").disabled &&
    document.querySelector("#workspace-note").innerText.includes("取消"));
  assert.equal(registrations.length, 0);
  assert.equal(dialogs[0].defaultId, 0);
  assert.ok(dialogs[0].detail.includes(choice) && dialogs[0].detail.includes("claude"));
  approved = true;
  await click("#workspace-add");
  await selected(longId);
  assert.ok(await read(() => document.querySelector("#workspace").selectedOptions[0].text.length < 30));
  assert.deepEqual(registrations, [choice]);
  assert.ok(!await read(p => document.body.innerText.includes(p), choice));
  failure = false;
  await click(submit);
  await until(() => document.querySelector("#name")?.textContent === "校对");
  assert.deepEqual(creates()[3], { action: "create", instance_id: "claude", request_id: creates()[3].request_id,
    workspace_id: longId, title: "Claude 01" });
  assert.ok(!JSON.stringify(calls).includes(choice));

  const detail = word => until(w => document.querySelector("#detail-inspect").innerText.includes(w), word);
  await click("#session-details");
  await detail("已变化");
  assert.doesNotMatch(await read(() => document.querySelector("#detail-inspect").innerText), /翻译|不可见|共用/);
  await read(() => document.querySelector("#detail-name").value = "未保存的草稿");
  status = "ready";
  Object.assign(contacts[0], { can_start: true, blocked: "offline" });
  await click("#workspace-check");
  await detail("翻译");
  const summary = await read(() => document.querySelector("#detail-inspect").innerText);
  assert.doesNotMatch(summary, /排版|不可见|s1/);
  assert.match(summary, /登记/);
  assert.equal(await read(() => document.querySelector("#detail-name").value), "未保存的草稿");
  await until(() => !document.querySelector("#detail-preheat").disabled);
  // 推送抢先，旧核验的联系人结果不得覆盖它或显示为刷新成功。
  holdContacts = Promise.withResolvers();
  await click("#workspace-check");
  emit({ type: "contact", contact: { ...contacts[0], can_start: false, blocked: "workspace_changed" } });
  await until(() => document.querySelector("#detail-preheat").disabled);
  holdContacts.resolve({ profiles, contacts });
  holdContacts = null;
  await detail("操作状态未能刷新");
  assert.ok(await read(() => document.querySelector("#detail-preheat").disabled));
  status = "unverified";
  await click("#workspace-check");
  await detail("缺少");
  status = "reconnect_required";
  await click("#workspace-check");
  await detail("释放资源再预热");
  await click("#detail-close");
  await click("#back");
  Object.assign(contacts[0], { can_start: false, blocked: "workspace_unavailable" });
  emit({ type: "contact", contact: contacts[0] });
  await until(() => document.querySelector('[data-id="c0"] .status')?.title.includes("工作区不可用"));
  Object.assign(contacts[0], { can_start: true, blocked: "offline" });
  await click('[data-id="c0"] .open');
  await until(() => document.querySelector("#presence").textContent === "未连接");
  await click("#session-details");
  await until(() => !document.querySelector("#detail-preheat").disabled);
  await click("#detail-close");
  await click("#back");
  await click('[data-id="c1"] .open');
  late = Promise.withResolvers();
  await click("#session-details");
  await click("#detail-close");
  await click("#back");
  await click('[data-id="c0"] .open');
  await click("#session-details");
  await detail("释放资源再预热");
  late.resolve({ workspace: privateArea });
  await read(() => window.hubdek.contacts());
  await detail("释放资源再预热");
  await click("#detail-close");
  local.can_manage = false;
  local.manage_error = "missing_authority";
  await click("#back");
  await click("#directory .create");
  await selected("");
  assert.ok(await read(() => document.querySelector("#workspace-add").hidden || document.querySelector("#workspace-add").disabled));
  await click(submit);
  await until(() => !document.querySelector("#create-dialog").open);
  assert.equal(creates().length, 5);
  assert.ok(!("workspace_id" in creates()[4]));
  // 越过界面时也不能以路径代替工作区编号或使用已失效的管理权。
  assert.equal(await read(async () => {
    try { await window.hubdek.create("claude", "示例", "fake", "/tmp/example"); }
    catch (error) { return error.message; }
  }), "invalid_request");
  for (const code of ["missing_authority", "external_service", "arbitrary_reason"]) {
    local.manage_error = code;
    assert.equal((await read(() => window.hubdek.addWorkspace("v2", "claude"))).error,
      code === "arbitrary_reason" ? "restricted_launch" : code);
  }
  assert.deepEqual(registrations, [choice]);
  assert.equal(creates().length, 5);
  assert.deepEqual(calls.filter(c => !["contacts","recent","history","workspaces","create","inspect","session_settings"].includes(c.action)), []);
  console.log("工作区选择、登记确认、原号与换选、切回复查、草稿、迟到响应与只读限制通过");
});
