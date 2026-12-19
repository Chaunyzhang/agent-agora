import { test } from "node:test";
import assert from "node:assert/strict";
import { requestActivity } from "./activity-query.ts";
import { key, type Turn } from "./store.ts";
import type { Attempt } from "./activity.ts";

function trace() {
  const owner = "user", peer = "A", request_id = "original";
  const message_id = key("user-message", owner, request_id);
  const t: Turn = { request_id, peer, message_id, run_id: key("turn", peer, message_id),
    fingerprint: key("input", peer, "question"), status: "completed", publisher: "agent",
    seq: 1, created_at: "now", pending: null, reply_id: null, notice: null, error: null };
  const first: Attempt = { id: "a", from:"A", to:"B", action:"send", parent_id:null, at:"now",
    delivery:"stored", message_id:"m2", received:true, relay:"scheduled", reason:null, run_id:key("peer","B","m2") };
  const second: Attempt = { ...first, id:"b", from:"B", to:"A", action:"reply", parent_id:"a",
    message_id:"m3", run_id:key("peer","A","m3") };
  const reads: string[] = [], runs: string[] = [];
  const source: Parameters<typeof requestActivity>[2] = {
    owner, visible: id => id === "A" || id === "B",
    async reference(id) {
      reads.push(id);
      const common = { id, created_at: "now", fingerprint: undefined, reply_to: null };
      if (id === message_id) return { ...common, from: owner, to:peer, seq:1, fingerprint:t.fingerprint };
      if (id === "m2") return { ...common, from:"A", to:"B", seq:2 };
      if (id === "m3") return { ...common, from:"B", to:"A", seq:3, reply_to:"m2" };
      throw new Error("gateway_unavailable");
    },
    inspect(session_id,run_id) {
      runs.push(run_id);
      return { session_id, run_id, status:"unknown", started_at:"now", finished_at:null,
        released_at:"later", error_code:"timeout", release_ref:"private-evidence" };
    },
  };
  const query = (attempts = [first,second]) => requestActivity(t, {state:"closed",attempts}, source);
  return { t, first, second, source, query, reads, runs };
}

test("已追加只指向原执行，伪造执行编号或引用关系时不泄露也不承认追加",async()=>{
  for (const valid of [true,false]) {
    const { t,first,second,query,runs }=trace();
    const report=await query([first,{ ...second,relay:"appended",run_id:valid?t.run_id:"other" }]);
    const step=report.attempts[1];
    assert.equal(step.run,null);
    assert.equal(step.relay,valid?"appended":"unconfirmed");
    assert.equal(step.input_run_id,valid?t.run_id:undefined);
    assert.equal(report.state,valid?"closed":"partial");
    assert.deepEqual(runs,[t.run_id,first.run_id]);
  }
});

test("请求活动只按可见编号读取一次，释放占用不改写未知结果或泄露核验依据", async () => {
  const { t, first, second, query, reads, runs } = trace();
  const repeated = Array.from({ length:126 }, (_,i) => ({ ...first, id:"d"+i, received:null,
    relay:"duplicate" as const, run_id:null }));
  const report = await query([first, second, ...repeated]);
  assert.deepEqual(reads,[t.message_id,"m2","m3"]);
  assert.deepEqual(runs,[t.run_id,first.run_id,second.run_id]);
  assert.equal(report.attempts.length,128);
  assert.equal(report.attempts[1].run?.status,"unknown");
  assert.equal(report.attempts[1].run?.released_at,"later");
  assert.ok(!JSON.stringify(report).includes("private-evidence"));
});

test("请求活动不借用其他执行，父链核实失败后不查询后代", async () => {
  for (const fault of ["unverified","hidden","mismatch","unavailable","wrong_run"]) {
    const { t, source, first, second, reads, runs } = trace();
    if (fault === "hidden") source.visible = id => id === "A";
    if (fault === "mismatch") first.message_id = "m3";
    if (fault === "unavailable") first.message_id = "missing";
    if (fault === "wrong_run") first.run_id = second.run_id;
    const report = await requestActivity(t, { state:"closed",attempts:[first,second],
      ...(fault === "unverified" && {unverified:true}) }, source);
    assert.ok(!report.attempts.some(a => a.id === second.id || a.run));
    assert.deepEqual(runs, fault === "unverified" ? [] : [t.run_id]);
    assert.deepEqual(reads, fault === "unverified" ? [] : fault === "hidden" ? [t.message_id] : [t.message_id,first.message_id]);
    if (fault === "unavailable" || fault === "mismatch") {
      assert.equal(report.state,"partial");
      assert.equal(report.attempts[0].delivery,"unconfirmed");
      assert.equal(report.attempts[0].message_id,null);
    }
  }
});

test("已收尾但可见接力没有执行归属时，标记记录不完整并隐藏未经核实的后代", async () => {
  const { first, query } = trace();
  first.run_id = null;
  const report = await query();
  assert.equal(report.state, "partial");
  assert.equal(report.attempts.length, 1);
  assert.deepEqual([report.attempts[0].relay, report.attempts[0].run], ["scheduled", null]);
});

test("在途回执不受前一条的核对错误影响", async () => {
  const { t, first, source } = trace();
  const pending: Attempt = { ...first, id:"pending", delivery:"pending", message_id:null,
    run_id:null, received:null, relay:"unconfirmed" };
  const report = await requestActivity(t,{state:"recording",attempts:[{...first,message_id:"missing"},pending]},source);
  assert.equal(report.state,"partial");
  assert.deepEqual(report.attempts.map(a=>a.delivery),["unconfirmed","pending"]);
});
