const assert = require("node:assert/strict");
const { renameSync } = require("node:fs");
const { join } = require("node:path");
const { dialog } = require("electron");
const { registerHooks } = require("node:module");
const exercise = require("./window-fixture.cjs");
const people = ["编辑", "校对", "翻译\n伪造\u202e标记\u2066\r\t\u0085\u009b\u2028\u2029接收方"].map((name, i) => ({ name,
  session_id: "s" + i, contact_id: "c" + i, conversation_id: "v" + i, joined: true, connected: true, receiving: true }));
const host = { state: "running", profiles: [], can_manage: true, version: "launch1" };
let approved = false, blocked = null, late, stale, confirm;
let fault, launcherError, beforeConfirm;
const lastRun = { session_id: "s0", run_id: "run-zero", status: "unknown", released_at: null };
const saved = [], prompts = [], queries = [];
let policy = { version: "pair1", restricted: false };
// 先验证缺失执行配置时不授予权限，再分别核对方向授权和全局上限。
let relay, substitute, limitError;
const changes = [], executions = new Map([
  ["s0>s1", { version:"forward", allowed:false }],
  ["s1>s0", { version:"reverse", allowed:true }],
  ["s0>s2", { version:"third", allowed:true }],
]);
globalThis.accessLauncher = () => ({
  inspect: async () => structuredClone(host),
  async setPeerRestriction(change, { valid, confirm }) {
    const { version, session_id, target_session_id, expected, restricted } = change;
    assert.equal(version, host.version);
    if (launcherError) return { error: launcherError };
    if (beforeConfirm) { beforeConfirm.seen.resolve(); await beforeConfirm.resume.promise; }
    if (!await confirm({ session_id, target_session_id, restricted }) || !valid()) return { error: "cancelled" };
    if (stale) return { error: "version_conflict" };
    assert.deepEqual(expected, policy);
    saved.push(change);
    policy = { version: "pair" + (saved.length + 1), restricted };
    return { session_id, target_session_id, ...policy };
  },
  async setPeerExecution(change, { valid, confirm }) {
    const { session_id, target_session_id, allowed } = change;
    const key = session_id + ">" + target_session_id;
    if (!await confirm(substitute ?? { session_id, target_session_id, allowed }) || !valid()) return { error:"cancelled" };
    if (change.expected.version !== executions.get(key).version) return { error:"version_conflict" };
    changes.push(change);
    executions.set(key, { version:"direction" + changes.length, allowed });
    return { session_id, target_session_id, ...executions.get(key) };
  },
  async setPeerTurns(change, { valid, confirm }) {
    if (!await confirm(substitute ?? { peer_turns:change.peer_turns }) || !valid()) return { error:"cancelled" };
    if (limitError) return { error:limitError };
    if (change.expected.version !== relay.version) return { error:"version_conflict" };
    changes.push(change);
    relay = { version:"global" + changes.length, peer_turns:change.peer_turns };
    return relay;
  },
});
registerHooks({ load(url, ctx, next) {
  if (url.endsWith("/product/local-launch.mjs")) return { format: "module", shortCircuit: true,
    source: "export const createLocalLauncher = globalThis.accessLauncher;" };
  return next(url, ctx);
} });
dialog.showMessageBox = async (_win, opts) => {
  prompts.push(opts);
  if (confirm) { confirm.seen.resolve(); await confirm.release.promise; }
  return { response: approved ? 1 : opts.cancelId };
};
const endpoint = { joined: true, connected: true, receiving: true, state: "idle", adapter: "acp",
  workspace_blocked: null, model_tools: "unknown", execution_blocked: null,
  host_reply: { source: "reply_action", allowed: true, blocked: null } };
const action = { granted: true, registered: true, path: true, approval: "denied", blocked: null };
function permissions({ session_id, target_session_id }) {
  const forward = session_id === "s0" && target_session_id === "s1";
  const restriction = forward ? policy : { restricted: false, version: "other" };
  const path = forward || !!relay;
  const cause = restriction.restricted ? "direction_restricted" : relay ? "outside_turn" : path ? null : "path_denied";
  const execution = relay && executions.get(session_id + ">" + target_session_id);
  return { session_id, target_session_id, ...restriction, management_blocked: blocked,
    publisher: relay && !forward ? "agent" : "host", effective: "next_authorization", source: endpoint,
    target: { ...endpoint, execution_blocked: "session_busy", state: "running",
      host_reply: { source: "explicit", allowed: false, blocked: "reply_scope_denied" } },
    actions: { discover: { ...action, approval: "eligible" },
      send: { ...action, path, blocked: cause },
      reply: { ...action, path, blocked: cause || (relay ? null : "incoming_required") } },
    execution, relay: { peer_turns:0, ...relay, blocked: !relay?.peer_turns
      ? "peer_turn_limit" : execution?.allowed === false ? "peer_execution_denied" : null } };
}

exercise(async op => {
  if (op.action === fault?.action) {
    const error = fault.error;
    fault = null;
    throw Error(error);
  }
  switch (op.action) {
    case "contacts": return { contacts: people, profiles: [], policy: blocked ? undefined : relay };
    case "recent": return { conversations: [] };
    case "history": return { ...people.find(c => c.contact_id === op.target.contact_id), messages: [] };
    case "inspect": return { last_run: lastRun, workspace: {
      name: "共享资料", source: "catalog", status: "ready", session_ids: ["s0", "s1", "hidden-peer"],
    } };
    case "pending_requests": return { requests: [], next_cursor: null };
    case "session_settings": return { ...people.find(p => p.session_id === op.session_id),
      settings: { title: "编辑", auto_start: false, join_communication: true }, can_edit: true };
    case "permissions":
      queries.push(op);
      if (!people.some(c => c.session_id === op.target_session_id)) throw Error("not_found");
      if (late && op.target_session_id === "s2") return late.promise;
      return permissions(op);
    default: throw Error("forbidden");
  }
}, async ({ click, read, until, calls, emit, win, home }) => {
  const open = async () => {
    await until(() => document.querySelector("#connection").dataset.state === "online");
    await click("#contacts");
    await click(".person .open");
    await click("#session-details");
    assert.ok(await read(() => !!document.querySelector("#detail-permissions")), "详情缺少按方向核对权限的入口");
    await click("#detail-permissions");
  };
  const choose = id => read(value => {
    const el = document.querySelector("#permission-peer");
    el.value = value;
    el.dispatchEvent(new Event("change"));
  }, id);
  const body = () => read(() => document.querySelector("#permissions-dialog").innerText);
  const shown = word => until(w => document.querySelector("#permissions-dialog").innerText.includes(w) &&
    !document.querySelector("#permission-refresh").disabled, word);
  const allowed = () => until(() => !document.querySelector("#permission-change").disabled);
  await open();
  assert.deepEqual(await read(() => [...document.querySelector("#permission-peer").options].map(o=>o.value).filter(Boolean)), ["s1","s2"]);
  await choose("s1");
  await allowed();
  assert.deepEqual(queries.at(-1), { action: "permissions", session_id: "s0", target_session_id: "s1" });
  for (const word of ["编辑 → 校对","发现","主动发送","引用回复","原消息","接力","后台代答","忙碌","明确指定",
    "已登记","模型","未知","ACP","拒绝","授权","回复动作"]) assert.ok((await body()).includes(word), word);
  assert.doesNotMatch(await body(), /调用条件满足/);
  assert.match(await body(), /方向检查未拦截/);
  assert.match(await body(), /本次实时收件/);
  await choose("s2");
  await allowed();
  await click("#permission-change");
  await shown("取消");
  const unsafe = prompts.pop().detail;
  assert.doesNotMatch(unsafe, /[\u202e\u2066]|翻译\n伪造/);
  assert.doesNotMatch(unsafe.replaceAll("\n\n",""), /[\p{Bidi_Control}\p{Cc}\u2028\u2029]/u);
  assert.equal(unsafe.split("\n\n").length, 4);
  assert.match(unsafe, /发起方.*s0[\s\S]*接收方.*s2/);
  await choose("s1");
  await allowed();
  await click("#permission-reverse");
  await shown("路径未放行");
  assert.deepEqual(queries.at(-1), { action: "permissions", session_id: "s1", target_session_id: "s0" });
  await click("#permission-reverse");
  await allowed();
  late = Promise.withResolvers();
  await choose("s2");
  await choose("s1");
  await allowed();
  late.resolve(permissions({ session_id: "s0", target_session_id: "s2" }));
  await read(() => window.hubdek.contacts());
  await shown("编辑 → 校对");
  assert.doesNotMatch(await body(), /路径未放行/);
  const change = "#permission-change";
  await click(change);
  await shown("取消");
  assert.equal(saved.length, 0);
  assert.equal(prompts[0].defaultId, 0);
  for (const word of ["编辑","校对","发送","回复","反向","代答","发现","在途"]) assert.ok(prompts[0].detail.includes(word), word);
  approved = true;
  policy.version = "external-update";
  await click(change);
  await shown("已变化");
  assert.equal(prompts.length, 1, "过期快照不得请求用户批准");
  assert.equal(saved.length, 0);
  policy.version = "pair1";
  await click("#permission-refresh");
  await allowed();
  stale = true;
  await click(change);
  await shown("已变化");
  assert.equal(saved.length, 0);
  stale = false;
  await click(change);
  await shown("解除额外限制");
  assert.deepEqual(saved, [{ version:"launch1", session_id:"s0", target_session_id:"s1",
    expected:{ version:"pair1", restricted:false }, restricted:true }]);
  assert.ok((await body()).includes("已限制"));
  await click(change);
  await shown("未加额外限制");
  assert.equal(saved[1].restricted, false);
  assert.equal(saved[1].expected.version, "pair2");
  blocked = "forbidden";
  emit({ type:"contact", contact: people[0] });
  await shown("只读");
  assert.ok(await read(() => document.querySelector("#permission-change").disabled));
  blocked = "trusted_host_required";
  await click("#permission-refresh");
  await shown("管理权限");
  assert.ok(await read(() => document.querySelector("#permission-change").disabled));
  blocked = null;
  host.can_manage = false;
  await click("#permission-refresh");
  await shown("管理权限");
  assert.ok(await read(() => document.querySelector("#permission-change").disabled));
  assert.doesNotMatch(await body(), /停止受管后台/);
  host.manage_error = "missing_authority";
  await click("#permission-refresh");
  await shown("只读");
  assert.match(await body(), /原.*进程.*已退出.*确认.*无在途.*停止受管后台.*本机接入.*重启/);
  assert.doesNotMatch(await body(), /原启动进程操作/);
  assert.ok(await read(() => document.querySelector("#permission-change").disabled));
  const before = prompts.length;
  await read(() => window.hubdek.changeRestriction("launch1", "s0", "s1", "pair3", false));
  assert.equal(prompts.length, before);
  assert.equal(saved.length, 2);
  host.manage_error = "external_service";
  await click("#permission-refresh");
  await shown("外部管理");
  assert.doesNotMatch(await body(), /停止受管后台|本机接入.*重启/);
  delete host.manage_error;
  host.can_manage = true;
  await click("#permission-refresh");
  await allowed();
  confirm = { seen: Promise.withResolvers(), release: Promise.withResolvers() };
  await click(change);
  await confirm.seen.promise;
  const loaded = require("node:events").once(win.webContents, "did-finish-load");
  win.webContents.reload();
  await loaded;
  confirm.release.resolve();
  await open();
  await choose("s1");
  await shown("未加额外限制");
  assert.equal(saved.length, 2);
  assert.deepEqual(calls.filter(c => !["contacts","recent","history","inspect","session_settings","permissions"].includes(c.action)), []);
  // 同一份详情内同时存在工作区、权限和恢复。切换面板不应提交或丢掉名称草稿。
  const start = calls.length;
  await click("#permission-close");
  await until(() => !document.querySelector("#detail-name").disabled);
  await read(() => {
    const field = document.querySelector("#detail-name");
    field.value = "名称草稿";
    field.dispatchEvent(new Event("input", { bubbles:true }));
  });
  await click("#workspace-check");
  await until(() => !document.querySelector("#workspace-check").disabled);
  const summary = await read(() => document.querySelector("#detail-inspect").innerText);
  assert.match(summary, /共享资料.*\n.*校对/);
  assert.doesNotMatch(summary, /hidden-peer|翻译/);
  assert.match(summary, /最近执行.*结果待核实.*占用待核实/);
  await click("#detail-recovery");
  await until(() => document.querySelector("#recovery-dialog").innerText.includes("暂无待核实请求"));
  assert.match(await read(() => document.querySelector("#recovery-run").innerText), /占用待核实.*run-zero/);
  await click("#recovery-close");
  assert.equal(await read(() => document.querySelector("#detail-name").value), "名称草稿");
  await click("#detail-permissions");
  await choose("s1");
  await allowed();
  assert.deepEqual(calls.slice(start).filter(c => c.action === "pending_requests"),
    [{action:"pending_requests",session_id:"s0",limit:25}]);
  console.log("共享目录、执行占用、协作权限与待核实请求在同一详情可见，原草稿保留。");

  approved = false;
  const count = prompts.length;
  for (const [action, error, message] of [
    ["permissions","not_found","不可见"], ["contacts","closing","正在关闭"],
    ["permissions","disconnected","连接中断"], ["contacts","internal_code","未确认变更结果"],
  ]) {
    fault = { action, error };
    await click(change);
    await allowed();
    const notice = await read(() => document.querySelector("#permission-status").textContent);
    assert.ok(notice.includes(message), error + " 被显示为 " + notice);
    assert.doesNotMatch(notice, /受管入口不可用|internal_code/);
  }
  const request = () => read(() => window.hubdek.changeRestriction("launch1", "s0", "s1", "pair3", false));
  // 只移动本窗口夹具自己的临时套接字，核对连接异常不得回传系统路径。
  const socket = join(home, "product.sock");
  renameSync(socket, socket + ".held");
  try {
    assert.deepEqual(await request(), {error:"disconnected"});
  } finally {
    renameSync(socket + ".held", socket);
  }
  fault = { action:"permissions", error:"untrusted /private/example" };
  assert.deepEqual(await request(), {error:"unconfirmed"});
  launcherError = "internal_code";
  assert.deepEqual(await request(), {error:"unconfirmed"});
  launcherError = null;
  // 模拟发起查询时窗口有效，到原生弹框前父窗口失效，发送框架仍能回传。
  beforeConfirm = { seen:Promise.withResolvers(), resume:Promise.withResolvers() };
  const inFlight = request();
  await beforeConfirm.seen.promise;
  const original = Object.getOwnPropertyDescriptor(win, "isDestroyed");
  Object.defineProperty(win, "isDestroyed", { configurable:true, value:() => true });
  try {
    beforeConfirm.resume.resolve();
    await inFlight;
  } finally {
    if (original) Object.defineProperty(win, "isDestroyed", original);
    else delete win.isDestroyed;
  }
  assert.equal(prompts.length, count);
  assert.equal(saved.length, 2);
  assert.ok(calls.slice(start).every(c => ["contacts","inspect","pending_requests","permissions"].includes(c.action)));
  console.log("对象不可见、关闭、断连分别提示，未知错误只回未确认，父窗口失效不弹框，无新增写入。");
  console.log("按方向读取、反向、干扰对象迟到、审批和调用区分、原生取消、冲突、施加和解除精确限制、撤权推送、重载阻断旧确认通过。");

  confirm = beforeConfirm = null;
  const toggle = "#permission-execution", limit = "#permission-turns", save = "#permission-save-turns";
  const press = async selector => {
    const point = await read(s => {
      const button = document.querySelector(s);
      const rect = button.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (button.disabled || document.elementFromPoint(x, y) !== button) throw Error("无法点击 " + s);
      return { x, y };
    }, selector);
    for (const type of ["mouseMove","mouseDown","mouseUp"]) {
      win.webContents.sendInputEvent({ type, ...point, button:"left", clickCount:1 });
    }
  };
  const disabled = selector => read(s => document.querySelector(s)?.disabled, selector);
  const edit = value => read(v => {
    const input = document.querySelector("#permission-turns");
    input.value = v;
    input.dispatchEvent(new Event("input", { bubbles:true }));
  }, value);
  const refresh = async () => { await click("#permission-refresh"); await allowed(); };
  const checkSending = async () => {
    const facts = await body();
    for (const label of ["主动发送", "引用回复"]) {
      assert.match(facts, new RegExp(label + " · 仅在发起方执行期间可用.*\\n已授权"), facts);
    }
  };
  const snapshot = async () => read(() => document.querySelector("#permission-settings").innerText);
  const executionState = () => read(() => document.querySelector("#permission-execution-state").textContent);
  const initial = await read(() => ["execution", "turns", "save-turns"].map(k =>
    document.getElementById("permission-" + k)?.disabled));
  relay = { version:"budget", peer_turns:0 };
  await refresh();
  assert.equal(await disabled(toggle), false, "缺少可操作的方向执行权按钮");
  assert.equal(await disabled(limit), false, "缺少可操作的全局额度输入框");
  assert.deepEqual(initial, [true,true,true], "无新字段时不能默认放权");
  assert.match(await executionState(), /触发.*禁止/);
  assert.match(await body(), /送达后接力.*额度/);
  assert.match(await snapshot(), /全局.*上限/);
  await checkSending();
  await click(toggle);
  await shown("已取消");
  assert.equal(changes.length, 0);
  const prompt = prompts.at(-1);
  assert.equal(prompt.cancelId, 0);
  assert.equal(prompt.defaultId, 0);
  assert.match(prompt.detail, /发起方.*编辑.*s0[\s\S]*接收方.*校对.*s1/);
  for (const word of ["发送","回复","反向","上限"]) assert.ok(prompt.detail.includes(word), word);

  approved = true;
  await press(toggle);
  await shown("触发权限已更新");
  assert.deepEqual(changes, [{ version:"launch1", session_id:"s0", target_session_id:"s1",
    expected:{ version:"forward", allowed:false }, allowed:true }]);
  assert.match(await executionState(), /触发.*允许/);
  assert.match(await body(), /额度/);
  await checkSending();
  await click("#permission-reverse");
  await shown("校对 → 编辑");
  await checkSending();
  await click(toggle);
  await allowed();
  assert.deepEqual(changes[1], { version:"launch1", session_id:"s1", target_session_id:"s0",
    expected:{ version:"reverse", allowed:true }, allowed:false });
  assert.match(prompts.at(-1).detail, /未启动.*已运行.*不会.*取消/);
  assert.match(await executionState(), /触发.*禁止/);
  await checkSending();
  await click("#permission-reverse");
  await shown("编辑 → 校对");
  assert.match(await executionState(), /触发.*允许/);
  await click(change);
  await shown("解除额外限制");
  assert.match(await executionState(), /触发.*允许/);
  assert.equal(changes.length, 2);
  await click(change);
  await shown("未加额外限制");
  console.log("两个方向独立操作，零额度与禁止触发时收发仍按方向结果显示，单改收发未改执行。");

  for (const invalid of ["", "0", "-1", "1.2", "33"]) {
    await edit(invalid);
    assert.equal(await disabled(save), true, invalid);
  }
  approved = false;
  await edit("1");
  await click(save);
  await shown("已取消");
  assert.equal(changes.length, 2);
  assert.equal(await read(() => document.querySelector("#permission-turns").value), "0");
  approved = true;
  for (const [value, previous, version] of [[1,0,"budget"],[32,1,"global3"],[0,32,"global4"]]) {
    await read(() => document.querySelector("#permission-turns").select());
    await win.webContents.insertText(String(value));
    await until(() => !document.querySelector("#permission-save-turns").disabled);
    assert.equal(await disabled(save), false);
    const count = prompts.length;
    await press(save);
    await shown("全局上限已更新");
    assert.equal(prompts.length, count + 1);
    const { detail, buttons, cancelId, defaultId } = prompts.at(-1);
    assert.equal(cancelId, 0);
    assert.equal(defaultId, 0);
    assert.match(detail, /所有新请求/);
    assert.match(detail, new RegExp(previous + ".*" + value));
    if (value) {
      for (const word of ["ACP","新建","恢复","权限","目录","网络","其他工具"]) assert.ok(detail.includes(word), word);
      assert.match(buttons[1], /已核实/);
    }
    assert.deepEqual(changes.at(-1), { version:"launch1", expected:{version, peer_turns:previous}, peer_turns:value });
    assert.equal(await read(() => document.querySelector("#permission-turns").value), String(value));
    assert.equal(await disabled(save), true);
    await click("#permission-reverse");
    await allowed();
    assert.equal(await read(() => document.querySelector("#permission-turns").value), String(value));
    await checkSending();
    if (value === 1) assert.match(await body(), /送达后接力.*此方向.*权限/);
  }
  assert.equal(changes.length, 5);
  console.log("全局上限 0 → 1 → 32 → 0，输入边界、取消、两次正数隔离确认、反向共享与精确写入通过。");

  const previousPrompts = prompts.length;
  executions.get("s1>s0").version = "another-direction";
  await click(toggle);
  await shown("已变化");
  relay.version = "another-budget";
  await edit("3");
  await click(save);
  await shown("已变化");
  host.version = "launch2";
  await click(toggle);
  await shown("已变化");
  substitute = { session_id:"s0", target_session_id:"s1", allowed:true };
  await click(toggle);
  await shown("已取消");
  substitute = { peer_turns:12 };
  await edit("2");
  await click(save);
  await shown("已取消");
  substitute = null;
  for (const v of [-1, 33, 1.2, null, "1"]) {
    const result = await read(value => window.hubdek.changePeerTurns("launch2","another-budget",0,value), v);
    assert.ok(result.error);
  }
  async function refreshAfterBlock() {
    await click("#permission-refresh");
    await shown("只读");
    for (const s of [toggle,limit,save]) assert.ok(await disabled(s));
  }
  blocked = "forbidden";
  await refreshAfterBlock();
  assert.equal((await read(() => window.hubdek.changePeerExecution("launch2","s1","s0","another-direction",false))).error, "forbidden");
  assert.equal((await read(() => window.hubdek.changePeerTurns("launch2","another-budget",0,2))).error, "forbidden");
  blocked = null;
  host.can_manage = false;
  await refreshAfterBlock();
  assert.equal((await read(() => window.hubdek.changePeerTurns("launch2","another-budget",0,2))).error, "forbidden");
  host.can_manage = true;
  assert.equal(prompts.length, previousPrompts);
  assert.equal(changes.length, 5);

  await refresh();
  confirm = { seen:Promise.withResolvers(), release:Promise.withResolvers() };
  await edit("5");
  await click(save);
  await confirm.seen.promise;
  for (const s of [toggle,limit,save,change,"#permission-peer","#permission-reverse"]) assert.ok(await disabled(s));
  const reloaded = require("node:events").once(win.webContents, "did-finish-load");
  win.webContents.reload();
  await reloaded;
  confirm.release.resolve();
  await open();
  await choose("s1");
  await allowed();
  assert.equal(changes.length, 5);
  assert.equal(await read(() => document.querySelector("#permission-turns").value), "0");
  await edit("7");
  await read(() => document.querySelector("#permission-turns").focus());
  emit({ type:"contact", contact:{ ...people[1], name:"审校" } });
  await shown("编辑 → 审校");
  assert.equal(await read(() => document.querySelector("#permission-turns").value), "7", "仅联系人更新不应抹掉未提交的额度");
  assert.equal(await read(() => document.activeElement.id), "permission-turns");
  assert.equal(await disabled(save), false);
  assert.match(await read(() => document.querySelector("#permission-current-turns").textContent), /当前 0 次/);
  relay = { version:"external", peer_turns:2 };
  emit({ type:"contact", contact:people[1] });
  await shown("编辑 → 校对");
  assert.equal(await read(() => document.querySelector("#permission-turns").value), "2");
  assert.equal(await disabled(save), true);
  assert.equal(changes.length, 5);
  console.log("联系人变化保留额度输入和焦点，真实上限变化后显示新配置并取消过期提交。");
  assert.ok(calls.every(c => ["contacts","recent","history","inspect","session_settings","permissions","pending_requests"].includes(c.action)));
  console.log("启动版本、方向版本、额度版本分别核验，换目标、越界、失权和原生确认中重载没有新增写入。");

  await click("#permission-close");
  await click("#detail-close");
  await click("#settings");
  const beforeLocal = queries.length;
  await click("#preferences .local-open");
  await until(() => !document.querySelector("#local-refresh").disabled);
  const local = value => read(n => {
    const input = document.querySelector("#local-turns");
    input.value = n;
    input.dispatchEvent(new Event("input", { bubbles:true }));
  }, value);
  const localShown = text => until(word => !document.querySelector("#local-refresh").disabled &&
    document.querySelector("#local-dialog").innerText.includes(word), text);
  const n = prompts.length;
  await local(4);
  relay.version = "revised";
  await click("#local-save-turns");
  await localShown("已变化");
  await local(4);
  host.can_manage = false;
  await click("#local-save-turns");
  await localShown("只读");
  assert.ok(await disabled("#local-turns"));
  assert.equal(prompts.length, n);
  host.can_manage = true;
  await click("#local-refresh");
  await until(() => !document.querySelector("#local-turns").disabled);
  approved = false;
  await local(4);
  await click("#local-save-turns");
  await localShown("已取消");
  assert.equal(changes.length, 5);
  assert.match(prompts.at(-1).detail, /ACP.*新建.*恢复.*权限.*目录.*网络.*其他工具/);
  assert.doesNotMatch(prompts.at(-1).detail, /审校|校对|编辑/);
  assert.equal(queries.length, beforeLocal, "本机入口不得查询任何一对会话");
  approved = true;
  confirm = { seen:Promise.withResolvers(), release:Promise.withResolvers() };
  await local(5);
  await click("#local-save-turns");
  await confirm.seen.promise;
  const restarted = require("node:events").once(win.webContents, "did-finish-load");
  win.webContents.reload();
  await restarted;
  confirm.release.resolve();
  await until(() => document.querySelector("#connection").dataset.state === "online");
  assert.equal(changes.length, 5);
  console.log("本机入口不查方向，缺策略、版本过期、撤权、正数取消及确认中重载均无新增写入。");

  confirm = null;
  await open();
  await choose("s1");
  await allowed();
  await edit("");
  assert.ok(await disabled(save), "空值不能作为归零提交");
  limitError = "installation_changed";
  await edit(6);
  await click(save);
  await allowed();
  const warning = () => read(() => document.querySelector("#permission-status").textContent);
  assert.match(await warning(), /安装.*重新核验.*重启/);
  limitError = null;
  const deniedAt = prompts.length;
  await refresh();
  await edit(6);
  assert.ok(await disabled(save));
  assert.equal((await read(() => window.hubdek.changePeerTurns("launch2","revised",2,6))).error, "installation_changed");
  assert.equal(prompts.length, deniedAt);
  await click(toggle);
  await allowed();
  assert.equal(changes.at(-1).allowed, false, "仍能撤销方向授权");
  await edit(0);
  await click(save);
  await allowed();
  assert.equal(changes.at(-1).peer_turns, 0);
  await click("#permission-close");
  await click("#detail-close");
  await click("#settings");
  await click("#preferences .local-open");
  await until(() => !document.querySelector("#local-refresh").disabled);
  await local(2);
  assert.ok(await disabled("#local-save-turns"));
  host.version = "launch3";
  await click("#local-refresh");
  await until(() => !document.querySelector("#local-turns").disabled);
  await local("");
  assert.ok(await disabled("#local-save-turns"));
  limitError = "installation_changed /private/not-for-display";
  await local(2);
  await click("#local-save-turns");
  await localShown("未确认变更结果");
  assert.doesNotMatch(await read(() => document.querySelector("#local-dialog").innerText), /private|installation_changed/);
  limitError = "acp_isolation_required";
  await local(2);
  await click("#local-save-turns");
  await localShown("重新核验");
  assert.match(await read(() => document.querySelector("#local-status").textContent), /ACP.*隔离.*重新核验.*重启/);
  await local(2);
  assert.ok(await disabled("#local-save-turns"));
  assert.equal(changes.length, 7);
  console.log("两个明确上限拒绝均提示核验和重启，同版本不重复确认，仍可撤权和归零。新版本恢复，空输入和原始异常未放行。");
});
