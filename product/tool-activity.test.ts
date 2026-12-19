import assert from "node:assert/strict";
import { test } from "node:test";
import { observeTools, type ToolRun } from "./tool-activity.ts";

const correlation = { session_id:"recipient",run_id:"second" };
const action = { session_id:correlation.session_id,invocation_id:"unique",action:"reply" };
const permission = { ...correlation,type:"activity",activity:"permission" } as const;

test("审批结果、适配器选择和工具状态按同一执行的工具编号独立记录", async () => {
  const snapshots: ToolRun[] = [];
  const record = observeTools(correlation,r=>snapshots.push(structuredClone(r)));
  const { onEvent, approve } = record.hooks({ approve:async r=>r.tool_call_id === "a" });
  const request = { ...correlation,tool:"private-title",input:{value:"private-input"} };
  const signal = new AbortController().signal;
  const tool = { ...correlation,type:"activity",activity:"tool" } as const;
  const pending = approve!({...request,tool_call_id:"a"},signal);
  onEvent!({...tool,tool:{id:"b",status:"completed"}});
  const decision = { id:"b",selection:"decline",toolCallId:"native-call",optionId:"native-option" } as const;
  onEvent!({...permission,decision});
  assert.equal(await approve!({...request,tool_call_id:"b"},signal),false);
  assert.equal(await pending,true);
  onEvent!({...permission,decision:{id:"a",selection:"cancel"}});
  onEvent!({...permission,decision:{id:"c",selection:"allow_once"}});
  onEvent!({...tool,tool:{id:"c",status:"failed"}});
  onEvent!({...permission,decision:{id:"d",selection:"reject_once"}});
  onEvent!({...permission,decision:{id:"e",selection:"unknown"}});
  record.finish(true);
  const last = snapshots.at(-1)!;
  assert.deepEqual(last.tools.map(t=>[t.id,t.approval,t.selection,t.status]),[
    ["b","denied","decline","completed"],["a","allowed","cancel","approval_only"],
    ["c",undefined,"allow_once","failed"],["d",undefined,"reject_once","approval_only"],
    ["e",undefined,"unknown","approval_only"],
  ]);
  assert.deepEqual([last.actions,last.output,last.finished],[[],true,true]);
  assert.doesNotMatch(JSON.stringify(snapshots),/private-|native-/);
});

test("相同选择只记一次，冲突记为未知，旧执行和无编号的审批事件不关联工具", () => {
  const snapshots: ToolRun[] = [];
  const record = observeTools(correlation,r=>snapshots.push(structuredClone(r)));
  const event = record.hooks({}).onEvent!;
  const choice = { ...permission,decision:{id:"same",selection:"decline"} } as const;
  event(permission);
  event({...choice,session_id:"another"});
  event({...choice,run_id:"previous"});
  event({...permission,decision:{id:"",selection:"decline"}});
  // A JavaScript adapter can supply an unrecognized native option instead of a normalized selection.
  const malformed: unknown = {...permission,decision:{id:"same",selection:"native-option"}};
  event(malformed as typeof choice);
  assert.equal(snapshots.length,0);
  event(choice);
  event(choice);
  assert.equal(snapshots.length,1);
  event({...permission,decision:{id:"same",selection:"cancel"}});
  event(choice);
  record.finish(null);
  event({...permission,decision:{id:"late",selection:"allow_once"}});
  assert.equal(snapshots.length,3);
  assert.deepEqual(snapshots.at(-1)!.tools.map(t=>[t.id,t.selection]),[["same","unknown"]]);
});

test("工具摘要以执行隔离，粗活动只留标记，迟到的动作终态和重复终态不串入下一轮", () => {
  const snapshots: ToolRun[] = [];
  const record = observeTools({...correlation,...{input:"private input"}},v=>snapshots.push(structuredClone(v)));
  const onEvent = record.hooks({}).onEvent!;
  const update = {...correlation,type:"activity",activity:"tool"} as const;
  onEvent({...update,run_id:"old"});
  record.invocation({...action,status:"completed",stage:"result"});
  assert.equal(snapshots.length,0);
  onEvent(update);
  onEvent({...update,tool:{id:"one",name:"unrecognized",status:"started"}});
  onEvent({...update,tool:{id:"one",name:"reply",status:"completed"}});
  onEvent({...update,tool:{id:"one",name:"reply",status:"started"}});
  onEvent({...update,tool:{id:"one",name:"reply",status:"completed"}});
  assert.equal(snapshots.length,3);
  record.finish(false);
  record.invocation({...action,status:"started",stage:"start"});
  record.finish(true);
  assert.equal(snapshots.length,4);
  const last = snapshots.at(-1)!;
  assert.ok(last.finished && last.unidentified);
  assert.equal(last.output,false);
  assert.deepEqual(last.actions,[]);
  assert.equal(last.tools.length,1);
  assert.equal(last.tools[0].status,"completed");
  assert.doesNotMatch(JSON.stringify(snapshots),/private input|unrecognized/);
});

test("工具记录保存失败不改变审批原值、异常或事件转发",async()=>{
  const record = observeTools(correlation,()=>{ throw new Error("offline"); });
  const request = { ...correlation,tool:"private",input:null };
  const signal = new AbortController().signal;
  let forwarded = 0;
  for (const approved of [true,false]) {
    const hooks = record.hooks({approve:async()=>approved,onEvent(){forwarded++;}});
    assert.equal(await hooks.approve!(request,signal),approved);
    hooks.onEvent!({...correlation,type:"activity",activity:"tool"});
  }
  assert.equal(forwarded,2);
  record.hooks({onEvent(){forwarded++;}}).onEvent!({...permission,decision:{id:"choice",selection:"decline"}});
  assert.equal(forwarded,3);
  const cause = new Error("original");
  await assert.rejects(record.hooks({approve:async()=>{throw cause;}}).approve!(request,signal),e=>e===cause);
  assert.equal(await record.hooks({}).approve!(request,signal),false);
});

test("每轮工具与动作分别限量，满额仍可更新已收录动作，保留输出未知", () => {
  let last: ToolRun | undefined;
  const record = observeTools(correlation,r=>{ last=r; });
  const hooks = record.hooks({});
  for (let i=0;i<70;i++) {
    const id = String(i);
    hooks.onEvent!({...correlation,type:"activity",activity:"tool",tool:{id,status:"started"}});
    record.invocation({...action,invocation_id:id,status:"started",stage:"start"});
  }
  record.link("0","delivery");
  record.invocation({...action,invocation_id:"0",status:"completed",stage:"result"});
  hooks.onEvent!({...permission,decision:{id:"70",selection:"allow_once"}});
  hooks.onEvent!({...permission,decision:{id:"0",selection:"decline"}});
  record.finish(null);
  assert.equal(last?.output,null);
  assert.equal(last?.truncated,true);
  assert.equal(last?.tools.length,64);
  assert.equal(last?.tools[0].selection,"decline");
  assert.equal(last?.tools[0].status,"started");
  assert.equal(last?.actions.length,64);
  assert.equal(last?.actions[0].attempt_id,"delivery");
  assert.equal(last?.actions[0].status,"completed");
});
