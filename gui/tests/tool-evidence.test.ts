import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceView } from "../src/features/chat/evidence.ts";

const names = new Map([["s1", "小林"]]);
const run = {
  session_id: "s1", run_id: "r1", finished: true, output: true,
  unidentified: false, truncated: false, tools: [], actions: [],
};
const request = {
  request_id: "user-1", attempts: [], root_run: null, state: "closed",
};
test("没有记录、记录不完整、观察范围内未报告工具不可混为一谈", () => {
  assert.match(evidenceView(request, names).note, /未提供/);
  const missing = evidenceView({ ...request, tool_activity: {state: "partial", runs: [
    { ...run, truncated: true, unidentified: true },
  ]}}, names);
  assert.match(missing.note, /不完整/);
  assert.match(missing.runs[0].note, /截断/);
  assert.match(missing.runs[0].note, /无法识别/);
  assert.match(missing.runs[0].note, /普通文字/);
  assert.doesNotMatch(JSON.stringify(missing), /未调用|未执行|已回复/);
  assert.deepEqual(evidenceView({ ...request, tool_activity: {state: "unavailable", runs: []}}, names).runs, []);
});

test("同名的工具、审批、动作与已核实投递只按已有编号关联", () => {
  const value = evidenceView({
    ...request,
    attempts: [
      { id: "other", from: "s1", to: "s2", action: "reply", delivery: "stored", message_id: "unrelated" },
      { id: "linked", from: "s1", to: "s2", action: "reply", delivery: "stored", message_id: "m2", reply_to: "m1" },
    ],
    tool_activity: {state: "closed", runs: [{
      ...run,
      tools: [{ id: "a", name: "reply", approval: "allowed", status: "completed" }],
      actions: [
        { id: "b", name: "reply", stage: "prepare", status: "rejected", error: "invalid_request" },
        { id: "c", name: "reply", stage: "result", status: "completed", attempt_id: "linked" },
      ],
    }]},
  }, names);
  assert.match(value.runs[0].title, /小林/);
  const [tools, actions] = value.runs[0].sections;
  assert.match(tools.lines[0], /已批准/);
  assert.doesNotMatch(tools.lines[0], /保存|m1|m2/);
  assert.match(actions.lines[0], /拒绝/);
  assert.match(actions.lines[0], /准备/);
  assert.doesNotMatch(actions.lines[0], /保存|m1|m2/);
  assert.match(actions.lines[1], /m2/);
  assert.match(actions.lines[1], /m1/);
  assert.doesNotMatch(actions.lines[1], /unrelated/);
});

test("可以看到所有已返回的执行与动作，不在页面自行截成 12 次或 40 项", () => {
  const runs = Array.from({length:13}, (_, n) => ({
    ...run, run_id:"r" + n, actions:Array.from({length:64}, (_, i) => ({
      name:"send", id:"a" + i, stage:"result" as const, status:"completed" as const,
    })),
  }));
  const view = evidenceView({ ...request, tool_activity:{ state:"closed", runs } }, names);
  assert.equal(view.runs.length,13);
  assert.equal(view.runs[12].sections[1].lines.length,64);
});
