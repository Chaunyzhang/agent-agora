import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hooks, SubmitInput } from "../agent/contract.ts";
import type { Application } from "../application/host.ts";
import type { ActivityScope } from "./activity.ts";
import { collaboration } from "./collaboration.ts";
import { interactionRules } from "./interaction-rules.ts";
import { SessionScheduler } from "./session-scheduler.ts";
import { key } from "./store.ts";

// Simulate the two independent callbacks at the collaboration boundary. No model or gateway.
function fixture(limit = 3, autonomous = true, override?: Partial<ActivityScope>, readWorkspace = false, rules?: unknown) {
  type Patch = Parameters<ActivityScope["update"]>[1];
  const attempts: (Patch & { parent: string | null; from: string; to: string; action: string })[] = [];
  const finished: boolean[] = [], runs: string[] = [], warnings: string[] = [];
  const inputs: string[] = [], references = new Map<string,string>();
  const offers = new Map<string, SubmitInput>();
  const senders = new Map<string,string>();
  let notify: Parameters<Application["watch"]>[0];
  let cancel: () => void;
  const scheduler = new SessionScheduler(() => {});
  let version = 1;
  const peers = collaboration({
    verify: () => true, budget: () => ({version:"config",peer_turns:limit}),
    direction: () => ({version:String(version),allowed:true}),
  }, autonomous, (): ActivityScope => ({
    begin(parent, from, to, action) { return String(attempts.push({ parent, from, to, action })); },
    update(id, patch) { Object.assign(attempts[Number(id) - 1], patch); },
    finish(confirmed) { finished.push(confirmed === true); },
    ...override,
  }), interactionRules(rules, autonomous));
  function run(execute: (id: string) => void | "duplicate" | "unknown" | Promise<void | "unknown">,
    start?: "created" | "existing" | "read_error" | "wrong_id" | "missing_event" | "empty_followup") {
    let submitted = false;
    const app = {
      inspect(session_id: string, run_id: string) {
        if (start === "read_error") throw new Error("unavailable");
        if (!submitted && start !== "existing") throw new Error("run_missing");
        return { session_id, run_id: start === "wrong_id" ? "other" : run_id, status: "running" };
      },
      watch(fn: typeof notify) { notify = fn; return () => {}; },
      cancel: () => ({ requested: true }),
      status: () => ({ joined: true, receiving: true, connected: true, state: "idle" }),
      toolNames: () => ["send", "reply"],
      read: async (to: string, id: string) => ({ id, seq: 2, from: senders.get(id) ?? (to === "A" ? "B" : "A"), to, reply_to: references.get(id) ?? null }),
      async run(session_id: string, run_id: string, prompt: string, hooks: Hooks) {
        inputs.push(prompt);
        runs.push(session_id);
        const submit = offers.get(session_id);
        if (submit) hooks.onInputReady?.({session_id,run_id},submit);
        if (session_id === "B" && start) {
          submitted = true;
          if (start !== "missing_event") notify({ type:"changed", session_id, reason:"execution_started" });
        }
        const next = execute(session_id);
        const result = next instanceof Promise ? await next : next;
        return { session_id, run_id, type: result === "duplicate" ? "duplicate" : "finished",
          text: start === "empty_followup" && session_id === "A" && runs.length > 1 ? "" : "done",
          status: result === "unknown" ? "unknown" : "completed" };
      },
    } as unknown as Application;
    const root = "r" + runs.length;
    cancel = () => { peers.cancel(app, root, "A"); };
    return peers.run(app, {
      scheduler, readWorkspace, external:new Set(), workspaceBlock:()=>null, visible: () => true, canWrite: (_, to) => to !== "denied",
      owner: "me", userAddress: () => "me", warn: code => warnings.push(code),
    }, { session_id: "A", run_id: root },
    { id: root, seq: 1, from: "me", to: "A", content: "x", reply_to: null, created_at: "" }, {});
  }
  function send(target: string, session_id = "A", action = "send") {
    const request = Object.freeze({ session_id, action, target });
    assert.equal(peers.authorize(request), true);
    return (id?: string) => {
      if (id && !senders.has(id)) senders.set(id,session_id);
      peers.onDelivery(request, id ? { status: "stored", id } : { status: "unconfirmed" });
    };
  }
  function arrival(id: string, replay = false, seq = 2, session_id = "B") {
    notify({ type: "received", session_id, id, seq, replay });
  }
  return { inputs, offers, references, invocation:peers.onInvocation, regrant: () => version++, attempts, finished, runs, warnings, scheduler, authorize: peers.authorize, run, send, arrival, cancel: () => cancel() };
}

test("准备引用回复跨过两次执行时，不得借用接收方下一轮的权限或处理记录",async()=>{
  const f=fixture(4,false);
  const old = {session_id:"B",action:"reply",invocation_id:"late"};
  const fresh = {...old,invocation_id:"current"};
  const accepted: boolean[]=[];
  await f.run(id=>{
    if (id==="A") {
      f.send("B")("q1"); f.arrival("q1");
      f.send("B")("q2"); f.arrival("q2");
    } else if (f.runs.length===2) f.invocation({...old,stage:"start",status:"started"});
    else {
      f.invocation({...fresh,stage:"start",status:"started"});
      accepted.push(f.authorize({...old,target:"A"}) === true);
      accepted.push(f.authorize({...fresh,target:"denied"}) === true);
      accepted.push(f.authorize({...fresh,target:"A"}) === true);
    }
  });
  assert.deepEqual(accepted,[false,false,false]);
  assert.equal(f.attempts.length,3);
});

test("活跃执行收到自己的引用回复只追加一次，确定未追加才可接续，回执丢失不重跑", async()=>{
  for (const outcome of ["accepted","unavailable","unknown","throw"] as const) {
    const f = fixture(2,false);
    const prompts: string[] = [];
    f.offers.set("A", text=>{
      prompts.push(text);
      if (outcome === "throw") throw new Error("lost");
      return Promise.resolve(outcome);
    });
    f.references.set("answer","question");
    const release = Promise.withResolvers<void>();
    const task = f.run(id=>{
      if (f.runs.length === 1) {
        f.send("B")("question"); f.arrival("question");
        return release.promise;
      }
      if (id === "B") {
        const first = f.send("A","B","reply"), retry = f.send("A","B","reply");
        f.arrival("answer",false,2,"A"); first("answer"); retry("answer");
      }
    });
    await new Promise<void>(resolve=>setImmediate(resolve));
    const during = prompts.length;
    release.resolve();
    await task;
    assert.equal(during,1);
    assert.equal(prompts.length,1);
    assert.match(prompts[0],/同伴/);
    const body = JSON.parse(prompts[0].split("\n").at(-1)!);
    assert.deepEqual([body.id,body.from,body.to,body.reply_to],["answer","B","A","question"]);
    assert.deepEqual(f.runs,outcome === "unavailable" ? ["A","B","A"] : ["A","B"]);
    const [,answer,duplicate] = f.attempts;
    assert.equal(duplicate.relay,"duplicate");
    assert.equal(answer.received,true);
    assert.equal(answer.relay,outcome === "accepted" ? "appended" : outcome === "unavailable" ? "scheduled" : "unconfirmed");
    if (outcome === "accepted") assert.equal(answer.run_id,"r0");
    if (outcome === "throw" || outcome === "unknown") assert.equal(answer.reason,"input_unconfirmed");
  }
});

test("追加明确未送达时先核实发送方状态，发送方已异常结束不得再启动执行",async()=>{
  const f=fixture(2,false);
  const receipt=Promise.withResolvers<"unavailable">();
  const release=Promise.withResolvers<void>();
  let offered=0;
  f.offers.set("A",()=>{ offered++;return receipt.promise; });
  f.references.set("a","q");
  const task=f.run(id=>{
    if(f.runs.length===1){
      f.send("B")("q"); f.arrival("q"); return release.promise;
    }
    if(id==="B"){
      f.send("A","B","reply")("a"); f.arrival("a",false,2,"A");
      return Promise.resolve("unknown" as const);
    }
  });
  await new Promise<void>(resolve=>setImmediate(resolve));
  receipt.resolve("unavailable"); release.resolve();
  await task;
  assert.equal(offered,1);
  assert.deepEqual(f.runs,["A","B"]);
  assert.deepEqual([f.attempts[1].relay,f.attempts[1].reason],["blocked","peer_incomplete"]);
});

test("一项条件改变不影响保存；禁追加、无引用、其他引用、跨授权与零剩余额度都不得注入", async()=>{
  for (const mode of ["off","send","other","revoked","limit","no_relay","cancel"] as const) {
    const f=fixture(mode==="limit"?1:2,false,undefined,false,
      mode==="off"?{append_replies:false}:mode==="no_relay"?{relay_on:["send"]}:undefined);
    let injected=0;
    f.offers.set("A",async()=>{ injected++;return "accepted"; });
    if (mode!=="send") f.references.set("r",mode==="other"?"earlier":"q");
    const release=Promise.withResolvers<void>();
    const task=f.run(id=>{
      if (f.runs.length===1) {
        f.send("B")("q"); f.arrival("q");
        return release.promise;
      }
      if(id==="B"){
        f.send("A","B",mode==="send"?"send":"reply")("r");
        f.arrival("r",false,2,"A");
        if(mode==="revoked") f.regrant();
        if(mode==="cancel") f.cancel();
      }
    });
    const done=mode==="cancel"?assert.rejects(task,/cancelled/):task;
    await new Promise<void>(resolve=>setImmediate(resolve));
    release.resolve(); await done;
    assert.equal(injected,0,mode);
    assert.equal(f.attempts[1].delivery,"stored");
    assert.deepEqual(f.runs,["off","send","other"].includes(mode)?["A","B","A"]:["A","B"],mode);
  }
});

test("执行中仅绑定本次从不存在变为运行中的同号执行，拒绝旧记录、其他编号和不完整通知", async () => {
  for (const start of ["existing", "read_error", "wrong_id", "missing_event", "created"] as const) {
    const f = fixture();
    const task = f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); return; }
      f.send("me", id)("out");
      throw new Error("simulated_error");
    }, start);
    await task;
    assert.deepEqual(f.warnings,["peer_incomplete"]);
    const [attempt, child] = f.attempts;
    assert.equal(child.parent,"1");
    assert.equal(attempt.run_id, start === "created" ? key("peer","B","m") : undefined);
  }
});

test("同向并发按动作对象记回执，实时核对仅安排一次，子动作随触发尝试", async () => {
  const f = fixture();
  await f.run(id => {
    if (id === "B") { f.send("me", id, "reply")("m3"); return; }
    const first = f.send("B"), second = f.send("B");
    f.arrival("m2");
    second("m2");
    first("m2");
  });
  assert.deepEqual(f.runs, ["A", "B"]);
  assert.deepEqual(f.attempts.map(a => [a.parent, a.action, a.message_id, a.delivery, a.received, a.relay, a.run_id]), [
    [null, "send", "m2", "stored", undefined, "duplicate", undefined],
    [null, "send", "m2", "stored", true, "scheduled", key("peer", "B", "m2")],
    ["2", "reply", "m3", "stored", undefined, "not_requested", undefined],
  ]);
  assert.deepEqual(f.finished, [true]);
});

test("接力受阻保留核对时机，拒发、已存未收、核实后受阻与关闭接力分开", async () => {
  const denied = fixture(2, false);
  denied.scheduler.reserve("B");
  await denied.run(() => {
    assert.equal(denied.authorize({ session_id: "A", action: "send", target:"denied" }), false);
    denied.send("B")("m"); denied.arrival("m");
  });
  assert.deepEqual(denied.attempts.map(a => [a.delivery, a.reason]), [
    ["rejected", "action_denied"], ["stored", "peer_busy"],
  ]);
  const f = fixture();
  await f.run(() => {
    f.send("B")("m1");
    f.arrival("m1");
    f.scheduler.reserve("B");
    f.send("B")("m2"); f.arrival("m2");
  });
  assert.deepEqual(f.runs, ["A"]);
  assert.deepEqual(f.warnings, ["peer_busy", "peer_busy"]);
  assert.deepEqual(f.attempts.map(a => [a.delivery, a.relay, a.reason, a.received]), [
    ["stored", "blocked", "peer_busy", true], ["stored", "blocked", "peer_busy", true],
  ]);
  const off = fixture(0);
  await off.run(() => { off.send("B")("m"); off.arrival("m"); });
  assert.deepEqual([off.attempts[0].relay, off.attempts[0].reason, off.attempts[0].received], ["blocked","peer_turn_limit",true]);
});

test("等待其他请求释放时，超时或取消不延后补跑", async () => {
  for (const cancel of [false, true]) {
    const f = fixture(1, false, undefined, false, {busy_peer_wait_ms:cancel ? 1000 : 20});
    const release = f.scheduler.reserve("B");
    const task = f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); }
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    if (cancel) {
      f.cancel();
      await assert.rejects(task,/cancelled/);
    } else await task;
    release();
    assert.deepEqual(f.runs,["A"]);
    assert.deepEqual(f.attempts.map(a=>[a.delivery,a.received,a.relay,a.reason]),
      [["stored",true,"blocked",cancel ? "peer_incomplete" : "peer_busy"]]);
  }
});

test("同伴结果未知后，不能再从它等待中的消息触发新执行", async () => {
  const f = fixture(2, false, undefined, false, {busy_peer_wait_ms:1000});
  const release = f.scheduler.reserve("C");
  const task = f.run(async id => {
    if (id === "A") { f.send("B")("one"); f.arrival("one"); }
    if (id === "B") {
      f.send("C",id)("two"); f.arrival("two",false,2,"C");
      await new Promise<void>(resolve=>setImmediate(resolve));
      setImmediate(release);
      return "unknown" as const;
    }
  });
  await task;
  assert.deepEqual(f.runs,["A","B"]);
  const [,second] = f.attempts;
  assert.deepEqual([second.delivery,second.received,second.relay,second.reason],["stored",true,"blocked","peer_incomplete"]);
});

test("发送与收件之间撤权又恢复，不得先占用目标或沿用旧批准", async () => {
  const f = fixture(1, false);
  await f.run(id => {
    if (id !== "A") return;
    const stored = f.send("B");
    assert.equal(f.scheduler.has("B"), false);
    f.regrant();
    stored("m");
    f.arrival("m");
  });
  assert.deepEqual(f.runs, ["A"]);
  assert.deepEqual(f.warnings, ["peer_execution_denied"]);
  assert.deepEqual([f.attempts[0].delivery, f.attempts[0].received], ["stored",true]);
});

test("已收件并已排到同一会话的第二次执行，开跑前再次核验原授权", async () => {
  const f = fixture(2);
  await f.run(id => {
    if (id === "B") { f.regrant(); return; }
    for (const message of ["m1","m2"]) {
      f.send("B")(message);
      f.arrival(message);
    }
  });
  assert.deepEqual(f.runs, ["A", "B"]);
  assert.deepEqual(f.attempts.map(a => [a.relay,a.reason]), [["scheduled",undefined],["blocked","peer_execution_denied"]]);
  assert.equal(f.scheduler.has("B"),false);
});

test("两次已授权投递并发争取最后一个执行名额，只启动一次", async () => {
  const f = fixture(1);
  await f.run(id => {
    if (id !== "A") return;
    const one = f.send("B"), two = f.send("B");
    one("m1"); two("m2");
    f.arrival("m2"); f.arrival("m1");
  });
  assert.deepEqual(f.runs, ["A","B"]);
  assert.deepEqual(f.attempts.map(a => [a.delivery,a.received,a.reason]),
    [["stored",true,"peer_turn_limit"],["stored",true,undefined]]);
});

test("附加执行没有确认结果或投递回执丢失，都不能丢掉用户请求本身的正常结果", async () => {
  for (const mode of ["waiting","lost","uncertain","stopped"] as const) {
    const f = fixture(1,false);
    const result = await f.run(id => {
      if (id === "A") {
        const send = f.send("B");
        if (mode === "lost") { send(); return; }
        send("m"); f.arrival("m");
        return;
      }
      if (mode === "uncertain") throw new Error("session_uncertain");
      if (mode === "stopped") return "unknown";
    });
    assert.equal(result.type,"finished");
    assert.deepEqual([result.session_id,result.status],["A","completed"]);
    assert.deepEqual(f.warnings, mode === "waiting" ? [] :
      [mode === "lost" ? "delivery_unconfirmed" : "peer_incomplete"]);
    assert.equal(f.scheduler.has("B"),false);
  }
});

test("重复、冲突和未确认停止不认领旧执行，新 finished 的 unknown 仍有明确归属", async () => {
  for (const mode of ["duplicate", "run_conflict", "session_uncertain", "unknown", "private-error"] as const) {
    const f = fixture();
    const task = f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); return; }
      if (mode === "duplicate" || mode === "unknown") return mode;
      throw new Error(mode);
    });
    await task;
    assert.deepEqual(f.warnings,["peer_incomplete"]);
    const [attempt] = f.attempts;
    assert.equal(attempt.run_id, mode === "unknown" ? key("peer", "B", "m") : undefined);
    assert.equal(attempt.relay, mode === "duplicate" ? "duplicate" : "scheduled");
    assert.equal(attempt.reason, mode === "run_conflict" || mode === "session_uncertain" ? mode : undefined);
  }
});

test("补收、序号不符、回复关系不符和核对中取消都不当作实时收件", async () => {
  const f = fixture();
  await f.run(() => {
    f.send("B")("replay"); f.arrival("replay", true);
    f.send("B")("wrong-seq"); f.arrival("wrong-seq", false, 3);
    f.send("B", "A", "reply")("wrong-reference"); f.arrival("wrong-reference");
    return "unknown";
  });
  await assert.rejects(f.run(() => {
    f.send("B")("cancelled"); f.arrival("cancelled"); f.cancel();
  }), /cancelled/);
  assert.deepEqual(f.runs, ["A", "A"]);
  assert.equal(f.attempts.length, 4);
  assert.ok(f.attempts.every(a => a.delivery === "stored" && !a.received && !a.relay && !a.run_id));
});

test("收尾后的回执只补原尝试，补收与新请求均不触发旧执行", async () => {
  const f = fixture();
  let late!: ReturnType<typeof f.send>;
  await f.run(() => { late = f.send("B"); f.arrival("m", true); return "unknown"; });
  await f.run(() => { late("m"); f.arrival("m"); f.send("B")(); });
  await f.run(() => "duplicate");
  assert.deepEqual(f.runs, ["A", "A", "A"]);
  assert.deepEqual(f.warnings, ["delivery_unconfirmed"]);
  assert.deepEqual(f.finished, [true, true, false]);
  assert.deepEqual(f.attempts.map(a => [a.delivery, a.message_id, a.received]), [
    ["stored", "m", undefined], ["unconfirmed", undefined, undefined],
  ]);
});

test("父记录达到上限不把子尝试改挂根，记录回调异常不干涉调度", async () => {
  let calls = 0;
  const fail = () => { throw new Error("observer_error"); };
  for (const override of [{ begin() { calls++; return undefined; } }, { update: fail, finish: fail }]) {
    const f = fixture(2, true, override);
    await f.run(id => {
      if (id === "A") { f.send("B")("m"); f.arrival("m"); }
      else f.send("me", id, "reply")("reply");
    });
    assert.deepEqual(f.runs, ["A", "B"]);
    assert.equal(f.scheduler.has("B"), false);
  }
  assert.equal(calls, 1);
});

test("旧尝试丢回执后撤权再授权，同号存储回执不能取得之前的实时收件", async () => {
  const f = fixture();
  await f.run(id => {
    if (id !== "A") return;
    const old = f.send("B");
    f.arrival("m");
    old();
    f.regrant();
    f.send("B")("m");
  });
  assert.deepEqual(f.runs,["A"]);
  assert.deepEqual(f.attempts.map(a=>[a.delivery,a.received,a.run_id]),
    [["unconfirmed",undefined,undefined],["stored",undefined,undefined]]);
});

test("发起轮返回未知时，已核对的同伴回复不能再启动或改写发起轮结果", async () => {
  const f = fixture(2,false);
  const end = Promise.withResolvers<"unknown">();
  const result = await f.run(id => {
    if (id === "A") {
      if (f.runs.length !== 1) return;
      f.send("B")("q"); f.arrival("q");
      return end.promise;
    }
    f.send("A","B")("r"); f.arrival("r",false,2,"A");
    setImmediate(()=>end.resolve("unknown"));
  });
  assert.deepEqual(f.runs,["A","B"]);
  assert.equal(result.type,"finished");
  assert.equal(result.status,"unknown");
  assert.deepEqual([f.attempts[1].delivery,f.attempts[1].received,f.attempts[1].relay,f.attempts[1].reason],
    ["stored",true,"blocked","peer_incomplete"]);
});

test("通知两人，只有一人另发消息。保留两项处理经过，不推断答复义务",async()=>{
  const f = fixture(3,false);
  await f.run(id=>{
    if (id === "A" && f.runs.length === 1) {
      f.send("B")("q1"); f.arrival("q1");
      f.send("C")("q2"); f.arrival("q2",false,2,"C");
    } else if (id === "B") {
      f.send("A","B")("one"); f.arrival("one",false,2,"A");
    }
  });
  assert.equal(f.runs.length,4);
  assert.deepEqual(f.warnings,[]);
  assert.deepEqual(f.attempts.map(a=>[a.action,a.message_id,a.received]),[
    ["send","q1",true],["send","q2",true],["send","one",true],
  ]);
});

test("同伴已引用回复，发起会话续轮无文字时仍保留先前结果且不误报",async()=>{
  const f=fixture(2,false);
  f.references.set("answer","question");
  const result=await f.run(id=>{
    if (f.runs.length===1) { f.send("B")("question"); f.arrival("question"); }
    if (id==="B") {
      f.send("A","B","reply")("answer");
      f.arrival("answer",false,2,"A");
    }
  },"empty_followup");
  assert.deepEqual(f.runs,["A","B","A"]);
  assert.equal(result.type,"finished");
  assert.equal(result.text,"done");
  assert.deepEqual(f.warnings,[]);
});

test("没有保存回执时，不能宣告一条消息已经保存但接力受阻",async()=>{
  const f = fixture(0,false);
  await f.run(()=> f.send("B")());
  assert.deepEqual(f.warnings,["delivery_unconfirmed"]);
  assert.deepEqual([f.attempts[0].delivery,f.attempts[0].reason,f.attempts[0].relay],
    ["unconfirmed",undefined,undefined]);
});

test("撤权重授、同号重试后才到达旧收件，不能自动执行，其他目标不受影响", async () => {
  for (const late of [true, false]) {
    const f = fixture();
    await f.run(id => {
      if (id !== "A") return;
      const old = f.send("B");
      if (!late) old();
      f.regrant();
      f.send("B")("m");
      f.arrival("m");
      f.send("C")("next");
      f.arrival("next",false,2,"C");
      if (late) old();
    });
    assert.deepEqual(f.runs,["A","C"]);
    assert.deepEqual([f.attempts[1].delivery,f.attempts[1].received,f.attempts[1].relay],
      ["stored",true,"blocked"]);
  }
});

test("读取工作区的请求即使在唤醒后拿到正上限，也不追加执行",async()=>{
  const f = fixture(2,false,undefined,true);
  await f.run(id => {
    if (id === "A") { f.send("B")("m"); f.arrival("m"); }
  });
  assert.deepEqual(f.runs,["A"]);
  assert.deepEqual([f.attempts[0].delivery,f.attempts[0].received,f.attempts[0].reason],
    ["stored",true,"peer_turn_limit"]);
});

test("只改变追加额度，用户正文与通信上下文保持一致", async()=>{
  for(const agent of [true,false]){
    const off=fixture(0,agent), on=fixture(2,agent);
    for (const f of [off,on]) await f.run(()=>{});
    assert.deepEqual(on.inputs,off.inputs);
    if (!agent) assert.deepEqual(on.inputs,["x"]);
  }
});

test("已有上下文的会话收到未引用消息与引用回复时，明确区分收发方和本轮输出去向",async()=>{
  const f = fixture(2,false);
  f.references.set("r","q");
  await f.run(id=>{
    if (id === "A" && f.runs.length === 1) {
      f.send("B")("q");
      f.arrival("q");
    } else if (id === "B") {
      f.send("A","B","reply")("r");
      f.arrival("r",false,2,"A");
    }
  });
  assert.deepEqual(f.runs,["A","B","A"]);
  const [incoming,answer] = f.inputs.slice(1);
  const [header,body] = incoming.split("\n");
  assert.match(header,/接收方/);
  assert.match(header,/未引用/);
  assert.doesNotMatch(header,/请按正文|请通过|不要仅凭|请根据|必须回应/);
  assert.match(header,/指定地址/);
  assert.match(header,/引用.*id/);
  assert.match(header,/普通文字.*(本地|不会发送)/);
  assert.equal(JSON.parse(body).reply_to,null);
  assert.match(answer.split("\n")[0],/引用回复/);
  assert.match(answer.split("\n")[0],/展示给用户/);
  assert.equal(JSON.parse(answer.split("\n").at(-1)!).reply_to,"q");
});

test("存储已确认但收件超时，续轮同号重试和迟到事件不会发起执行", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(3,false);
  const run = f.run(id => {
    if (id === "A" && f.runs.length === 1) {
      f.send("C")("old");
      f.send("B")("q");
      f.arrival("q");
    } else if (id === "B") {
      f.send("A","B")("r");
      f.arrival("r",false,2,"A");
    } else if (id === "A") {
      f.regrant();
      f.send("C")("old");
      f.arrival("old",false,2,"C");
    }
  });
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.deepEqual(f.runs,["A","B"]);
  t.mock.timers.tick(5100);
  await run;
  assert.deepEqual(f.runs,["A","B","A"]);
  assert.equal(f.attempts.at(-1)?.relay,"duplicate");
});
