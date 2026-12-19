// electron standby.product.cjs [--agent]。只运行项目的 ACP 协议夹具，产品服务和窗口各用临时目录。
// 所有写操作来自窗口，产品客户端仅核对状态和历史。
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const exercise = require("./window-fixture.cjs");

exercise(null, async ({ home, win, click, read, until }) => {
  const { productClient } = await import("../product/client.mjs");
  const { call } = productClient(home);
  const publisher = process.argv.includes("--agent") ? "agent" : "host";
  const command = execFileSync("node", ["-p", "process.execPath"], { encoding:"utf8" }).trim();
  const product = join(__dirname, "../product");
  const fixture = { agent:"fixture", adapter:"acp", command, args:[join(product, "fixtures/peer-acp.ts"), "participant"] };
  const service = spawn(command, [join(product, "server.ts")], { stdio:["ignore", "pipe", "inherit"], env: {
    HUBDEK_HOME:home, HUBDEK_INSTANCES:JSON.stringify({ fixture }), PRODUCT_PUBLISHER:publisher,
    PRODUCT_ACP_ISOLATION_VERIFIED:"1",
  } });
  const ended = once(service, "exit");
  const contacts = async () => (await call({action:"contacts"})).contacts;
  const inspect = session_id => call({action:"inspect", session_id});
  try {
    const [line] = await once(service.stdout, "data", { signal:AbortSignal.timeout(8000) });
    assert.equal(JSON.parse(line).status, "ready");
    await until(() => document.querySelector("#connection").dataset.state === "online");
    await click("#contacts");
    for (const name of ["正文","复核"]) {
      await click("#directory .create");
      await until(() => !document.querySelector("#new-session [type=submit]").disabled);
      await read(value => { document.querySelector("#session-name").value = value; }, name);
      await click("#create-join");
      await click("#new-session [type=submit]");
      await until(value => document.querySelector("#name")?.textContent === value &&
        document.querySelector("#presence").textContent === "待机", name);
      await click("#back");
    }

    const rows = await contacts();
    const a = rows.find(c => c.name === "正文"), b = rows.find(c => c.name === "复核");
    for (const row of [a,b,a]) {
      await click('.person[data-id="'+row.contact_id+'"] .open');
      await until(() => document.querySelector("#history").textContent.includes("暂无消息"));
      assert.equal(await read(() => document.querySelector("#draft").disabled), false);
      assert.equal(await read(() => document.querySelector("#presence").textContent), "待机");
      await click("#back");
    }
    assert.equal((await call({action:"recent"})).conversations.length,0);
    for (const row of await contacts()) {
      assert.ok(row.joined && !row.connected && row.can_wake && !row.preparing && row.can_send);
      assert.equal((await inspect(row.session_id)).last_run,undefined);
    }
    await click('.person[data-id="'+a.contact_id+'"] .open');
    await read(() => {
      const state = document.querySelector("#presence");
      window.observedStates = [];
      new MutationObserver(() => window.observedStates.push(state.textContent)).observe(state,
        { childList:true, subtree:true, characterData:true });
      const d = document.querySelector("#draft");
      if (d.disabled) throw Error("待机不能输入");
      d.focus();
      d.value = "echo";
      d.dispatchEvent(new Event("input"));
    });
    for (const type of ["keyDown","keyUp"]) win.webContents.sendInputEvent({ type, keyCode:"Return" });
    await until(() => document.querySelectorAll("#history article[data-id]").length === 2 &&
      document.querySelector("#presence").textContent === "空闲");
    const states = await read(() => window.observedStates);
    assert.ok(states.includes("正在准备"), states.join(" → "));
    assert.ok(states.indexOf("正在处理") > states.indexOf("正在准备"), states.join(" → "));
    const history = async () => (await call({action:"history",target:{contact_id:a.contact_id},view:"session"})).messages;
    const messages = await history();
    assert.equal(messages.length, 2);
    assert.equal(messages[0].mine, true);
    assert.equal(messages[0].turn.status, "replied");
    assert.equal(messages[1].reply_to, messages[0].id);
    assert.equal(messages[1].mine, false);
    assert.deepEqual(await read(() => [...document.querySelectorAll("#history article[data-id]")].map(e=>e.dataset.id)),
      messages.map(m => m.id));
    const run = (await inspect(a.session_id)).last_run;
    assert.equal(run.status,"completed");
    await click("#session-details");
    await until(() => !document.querySelector("#detail-release").disabled);
    await click("#detail-release");
    await until(() => document.querySelector("#presence").textContent === "待机");
    await click("#detail-close");
    await click("#messages");
    await click(".conversation");
    await until(() => document.querySelectorAll("#history article[data-id]").length === 2);
    assert.equal((await inspect(a.session_id)).last_run.run_id,run.run_id);
    assert.equal((await inspect(b.session_id)).last_run,undefined);
    assert.ok((await contacts()).every(row=>row.joined && !row.connected && !row.preparing));
    assert.deepEqual(await history(),messages);
    console.log(publisher, "真实产品与 ACP 夹具，切换未启动，回车后", states.join(" → "), "，原信、引用回复与窗口一致，释放后重读未重跑。");
  } finally {
    if (service.exitCode === null) service.kill("SIGTERM");
    assert.deepEqual(await ended,[0,null]);
  }
});
