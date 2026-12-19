// 单独运行 electron permissions.managed.cjs。仅从窗口写入，真实受管后台和全新私有目录。
// 只选择 Codex，不启动会话、不发送。模拟系统确认的按钮，另用产品客户端只读核对。
const assert = require("node:assert/strict");
const { channel } = require("node:diagnostics_channel");
const { once } = require("node:events");
const { join } = require("node:path");
const { app, dialog } = require("electron");
const exercise = require("./window-fixture.cjs");

exercise(null, async ({ home, read, click, until }) => {
  const { productClient } = await import("../product/client.mjs");
  const client = productClient(home);
  const contacts = () => client.call({ action:"contacts" });
  const lookup = (session_id, target_session_id) => client.call({ action:"permissions", session_id, target_session_id });
  // 只清理本次 Electron 直接创建的临时宿主。绝不根据目录、进程名或外部 PID 发信号。
  const children = [], events = channel("child_process");
  const capture = event => children.push(event.process);
  const active = () => children.filter(p => p.spawnargs?.[1] === join(__dirname, "../product/local-launch.mjs") &&
    p.pid && p.exitCode === null && p.signalCode === null);
  const emergency = () => active().forEach(child => child.kill("SIGTERM"));
  async function stop() {
    for (const child of active()) {
      child.ref();
      const ended = once(child, "exit");
      child.kill("SIGTERM");
      assert.deepEqual(await ended, [0,null]);
    }
  }
  events.subscribe(capture);
  app.prependOnceListener("quit", emergency);
  let expected, prompts = 0;
  dialog.showMessageBox = async (_, options) => {
    const check = expected;
    expected = null;
    if (!check || !check.test(options.message) || options.defaultId !== 0 || options.cancelId !== 0 ||
        (options.title === "Hubdek 本机接入" && !options.detail.includes("本次启用  Codex\n"))) return { response:0 };
    prompts++;
    return { response:1 };
  };
  async function start(first) {
    await until(() => document.querySelector("#connection").dataset.state === "offline");
    await click("#messages");
    await click("#local-connect");
    await until(() => !document.querySelector("#local-refresh").disabled);
    const codex = '#local-profiles input[value="codex"]';
    if (first) await click(codex);
    assert.deepEqual(await read(() => Array.from(document.querySelectorAll("#local-profiles input:checked"),
      input => input.value)), ["codex"]);
    expected = first ? /保存并启动/ : /启动后台/;
    await click("#local-submit");
    await until(() => !document.querySelector("#local-dialog").open &&
      document.querySelector("#connection").dataset.state === "online");
    assert.equal(active().length, 1);
    assert.deepEqual((await contacts()).profiles.map(p => p.instance_id), ["codex"]);
  }
  async function create(name, join = false) {
    await click("#all");
    await click("#directory .create");
    await until(() => !document.querySelector("#new-session [type=submit]").disabled);
    assert.equal(await read(() => document.querySelector("#agent").value), "codex");
    await read(text => { document.querySelector("#session-name").value = text; }, name);
    assert.equal(await read(() => document.querySelector("#create-join").checked), false);
    if (join) await click("#create-join");
    await click("#new-session [type=submit]");
    // 创建时可能先收到联系人，再收到工作区核验后的可操作状态。
    if (!join) {
      await until(text => document.querySelector("#name")?.textContent === text &&
        !!document.querySelector("#join:not([hidden]):enabled")?.offsetWidth, name);
      await click("#join");
    }
    await until(text => document.querySelector("#name")?.textContent === text &&
      document.querySelector("#join").hidden && document.querySelector("#presence").textContent === "待机", name);
  }
  async function open(a, b) {
    await click("#all");
    await click('.person[data-id="' + a.contact_id + '"] .open');
    await click("#session-details");
    await click("#detail-permissions");
    await read(id => {
      const select = document.querySelector("#permission-peer");
      select.value = id;
      select.dispatchEvent(new Event("change"));
    }, b.session_id);
    await until(() => !document.querySelector("#permission-execution").disabled);
  }
  async function change(allowed) {
    expected = allowed ? /允许此方向触发执行/ : /禁止此方向触发执行/;
    await click("#permission-execution");
    await until(word => !document.querySelector("#permission-execution").disabled &&
      document.querySelector("#permission-execution-state").textContent.includes(word), allowed ? "允许" : "禁止");
  }
  async function setLimit(n, scope = "permission") {
    await read((value, prefix) => {
      const input = document.querySelector("#" + prefix + "-turns");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles:true }));
    }, n, scope);
    expected = /更改全局追加执行上限/;
    await click("#" + scope + "-save-turns");
    await until((value, prefix) => !document.querySelector("#" + prefix + "-turns").disabled &&
      document.querySelector("#" + prefix + "-current-turns").textContent.includes("当前 " + value + " 次"), n, scope);
  }
  async function configure(count, previous, next) {
    await click("#settings");
    await click("#preferences .local-open");
    await until(() => !document.querySelector("#local-refresh").disabled);
    assert.equal(await read(() => document.querySelector("#local-turns:enabled")?.valueAsNumber),
      previous, count + " 位联系人时不能从本机接入核对全局上限");
    await setLimit(next, "local");
    const { contacts:rows, policy } = await contacts();
    assert.equal(rows.length, count);
    assert.equal(policy.peer_turns, next);
    assert.equal((await client.call({action:"recent"})).conversations.length, 0);
    await click("#local-close");
    console.log(count + " 位联系人，从设置更改全局上限 " + previous + " → " + next + "，公开查询一致。");
  }
  async function check(a, b, allowed, n) {
    const { contacts:rows, policy } = await contacts();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(c => c.joined && !c.connected && !c.receiving));
    assert.ok(rows.every(c => c.can_wake && c.can_send && !c.preparing && c.execution_blocked === null));
    assert.equal(policy.peer_turns, n);
    assert.equal((await client.call({ action:"recent" })).conversations.length, 0);
    const forward = await lookup(a.session_id,b.session_id), reverse = await lookup(b.session_id,a.session_id);
    for (const item of [forward,reverse]) {
      assert.equal(item.restricted, false);
      assert.equal(item.relay.version, policy.version);
      assert.equal(item.relay.peer_turns, n);
      for (const action of ["send","reply"]) {
        assert.equal(item.actions[action].granted, true);
        assert.equal(item.actions[action].blocked, "outside_turn");
      }
    }
    assert.equal(forward.execution.allowed, allowed);
    assert.equal(reverse.execution.allowed, false);
    assert.equal(forward.relay.blocked, !n ? "peer_turn_limit" : allowed ? null : "peer_execution_denied");
    assert.equal(reverse.relay.blocked, n ? "peer_execution_denied" : "peer_turn_limit");
    const facts = await read(() => document.querySelector("#permission-facts").innerText);
    assert.match(facts, /主动发送.*仅在发起方执行期间可用/);
    assert.match(facts, /引用回复.*仅在发起方执行期间可用/);
    assert.match(facts, !n ? /送达后接力.*额度/ : allowed ? /送达后接力.*检查未拦截/ : /送达后接力.*权限/);
    assert.equal(await read(() => document.querySelector("#permission-turns").valueAsNumber), n);
    assert.match(await read(() => document.querySelector("#permission-execution-state").innerText), allowed ? /允许/ : /禁止/);
    return forward;
  }
  try {
    await start(true);
    await configure(0, 0, 3);
    await create("审校");
    await configure(1, 3, 0);
    await create("原稿",true);
    const { contacts:rows } = await contacts();
    const a = rows.find(c => c.name === "原稿"), b = rows.find(c => c.name === "审校");
    await open(a,b);
    await check(a,b,false,0);
    await change(true);
    await check(a,b,true,0);
    await setLimit(2);
    const saved = await check(a,b,true,2);
    console.log("仅 Codex，两个会话已加入、未连接，双向收发权限独立，原稿到审校可触发，全局上限 2。");
    // 已加入的待机对象可按需准备。只撤销成员资格，保留方向授权和额度，仍应看到原有的阻断。
    await click("#permission-close");
    await click("#detail-close");
    await click("#all");
    await click('.person[data-id="' + b.contact_id + '"] .open');
    await click("#session-details");
    await until(() => document.querySelector("#detail-join").checked && !document.querySelector("#detail-join").disabled);
    await click("#detail-join");
    await click("#detail-save");
    await until(() => document.querySelector("#detail-result").textContent === "已保存" &&
      !document.querySelector("#detail-reload").disabled);
    await click("#detail-close");
    await open(a,b);
    const left = await lookup(a.session_id,b.session_id);
    assert.equal(left.execution.allowed,true);
    assert.equal(left.relay.blocked,"peer_offline");
    assert.match(await read(() => document.querySelector("#permission-facts").innerText),/送达后接力.*离线/);
    await click("#permission-close");
    await click("#detail-close");
    await click("#all");
    await click('.person[data-id="' + b.contact_id + '"] .open');
    await click("#join");
    await until(() => document.querySelector("#presence").textContent === "待机");
    await open(a,b);
    await check(a,b,true,2);
    console.log("创建时明确加入与稍后加入均回到待机，退出后按未加入阻断，重新加入未预热。");
    await stop();
    await start(false);
    await open(a,b);
    const reopened = await check(a,b,true,2);
    assert.notEqual(reopened.execution.version, saved.execution.version);
    assert.notEqual(reopened.relay.version, saved.relay.version);
    await change(false);
    await check(a,b,false,2);
    await setLimit(0);
    const revoked = await check(a,b,false,0);
    console.log("同一配置重启后保留授权和上限，版本已更换。撤销方向授权后上限仍为 2，再设为 0。");
    await stop();
    await start(false);
    await open(a,b);
    const final = await check(a,b,false,0);
    assert.notEqual(final.execution.version, revoked.execution.version);
    assert.notEqual(final.relay.version, revoked.relay.version);
    assert.equal(prompts, 9);
    console.log("再次重启保持撤销与零上限，窗口和产品查询一致，最近对话始终为空。");
  } finally {
    events.unsubscribe(capture);
    await stop();
    assert.equal(active().length, 0);
    console.log("本次启动的受管子进程已退出。");
  }
});
