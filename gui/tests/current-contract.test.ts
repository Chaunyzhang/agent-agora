import assert from "node:assert/strict";
import test from "node:test";
import { deliveryHint, presence, queueHint, turnLabel } from "../src/model/labels.ts";
import { sendPlan } from "../src/features/chat/delivery.ts";
import { executing } from "../src/features/chat/presence.ts";

const standby = { contact_id:"x", conversation_id:"y", session_id:"s", name:"译者", state:"offline",
  connected:false, receiving:false, joined:true, preparing:false, can_wake:true, can_send:true,
  blocked:null, execution_blocked:null };

test("状态由实际连接、通信和准备事实区分，权限或目录受阻不能显示成待机", () => {
  assert.equal(presence(standby, true).label, "待机");
  assert.equal(presence({ ...standby, connected:true }, true).label, "待机");
  assert.equal(presence({ ...standby, joined:false, blocked:"not_joined" }, true).label, "未加入通信");
  assert.match(presence({ ...standby, blocked:"forbidden",can_send:false }, true).label, /权限/);
  assert.match(presence({ ...standby, execution_blocked:"workspace_revoked" }, true).label, /工作区/);
  const preparing = { ...standby, preparing:true, state:"busy", execution_blocked:"session_busy" };
  assert.equal(presence(preparing, true).label, "正在准备");
  assert.equal(executing(preparing, true), false);
  const reserved = { ...standby, can_wake:false, can_send:false, execution_blocked:"session_busy" };
  assert.notEqual(presence(reserved, true).label, "正在处理", "预占会话没有执行证据");
  assert.equal(executing(reserved, true), false);
  assert.equal(executing({ ...reserved, state:"running" }, true), true);
  assert.equal(presence({ ...standby, state:"unknown" }, true).label, "需要核实");
  assert.equal(presence({ ...standby, state:"running" }, true).label, "正在处理");
  assert.equal(presence({ ...standby, state:"idle", connected:true, receiving:true, can_wake:false }, true).label, "空闲");
  assert.match(presence(standby, false).label, /未连接/);
});

test("待机时两个发布方式都走普通发送，显式仅保存和待核实请求保留原意", () => {
  const draft = {content:"一条消息"};
  for (const publisher of ["host","agent"]) {
    const item = { ...standby, publisher };
    const plan = sendPlan(item, draft, true);
    assert.equal(plan.submitDisabled, false);
    assert.equal(plan.label, "发送");
    assert.equal(plan.deliveryOnly, false);
    assert.equal(sendPlan({ ...item, can_send:false, blocked:"forbidden" }, draft, true).draftDisabled, true);
    assert.equal(sendPlan(item, { ...draft, request:"r", unconfirmed:true }, true).label, "核对原请求");
  }
  const agent = { ...standby, publisher:"agent" };
  assert.equal(sendPlan(agent, { ...draft, request:"r", deliveryOnly:true }, true).deliveryOnly, true);
  const busy = { ...agent, execution_blocked:"session_busy", can_queue:false };
  assert.ok(sendPlan(busy, { ...draft, request:"r", deliveryOnly:false }, true).submitDisabled);
  assert.equal(sendPlan(busy, draft, true).label, "仅保存");
});

test("默认排队必须有肯定证据，只有允许排队时不承诺排队", () => {
  const item = {can_queue:true,can_send:true,execution_blocked:"session_busy",publisher:"agent"};
  assert.equal(queueHint(item),"");
  assert.match(deliveryHint(item),/仅保存/);
  assert.equal(queueHint({...item,queue_by_default:true}),"发送后排队");
});

test("未确认回执展示可核实的原因，不把历史失败显示成投递成功", () => {
  const label = turnLabel({status:"unknown",error:"peer_offline"});
  assert.match(label,/待核实.*离线/);
  assert.doesNotMatch(label,/peer_|已保存|已回复/);
  assert.doesNotMatch(turnLabel({status:"unknown",error:"retired_cause"})!,/retired_cause/);
});
