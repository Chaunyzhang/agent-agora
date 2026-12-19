// 反例（红测）：can_queue 只说明后台“可以”排队，不代表这次发送默认排队。
// 忙时必须同时读取排队能力和默认值，不能把仅保存误报为会执行。
import assert from "node:assert/strict";
import test from "node:test";

import { deliveryHint } from "../src/model/labels.ts";

type Item = Parameters<typeof deliveryHint>[0];
const contact = (fields: Record<string, unknown>) => fields as unknown as Item;

const busy = {
  publisher: "agent",
  can_send: true,
  can_queue: true,
  queue_by_default: false,
  execution_blocked: "session_busy",
};

// 界面用提示是否为空决定按钮文案（“仅保存”）和 send(id, deliveryOnly) 的第二个参数。
function assertSaveOnly(hint: unknown) {
  assert.equal(typeof hint, "string");
  assert.ok(hint, "提示为空会被界面当成正常发送");
  assert.match(hint as string, /仅保存/);
  assert.match(hint as string, /不会执行/);
  assert.doesNotMatch(hint as string, /发送后排队/);
}

test("可排队但默认不排队：自主发布遇 session_busy 必须仅保存", () => {
  assertSaveOnly(deliveryHint(contact(busy), false));
});

test("同一条件下重试原请求仍然仅保存", () => {
  assertSaveOnly(deliveryHint(contact(busy), true));
});

test("can_queue 为真不能单独抹掉 session_busy 的仅保存提示", () => {
  const withQueue = deliveryHint(contact(busy), false);
  const withoutQueue = deliveryHint(contact({ ...busy, can_queue: false }), false);
  assertSaveOnly(withoutQueue);
  assertSaveOnly(withQueue);
});

// 对照：两个开关都开启时才可以承诺排队，防止实现退化成一律仅保存。
test("默认排队开启且允许排队时不提示仅保存", () => {
  assert.equal(deliveryHint(contact({ ...busy, queue_by_default: true }), false), "");
});

test("判定不修改传入的联系人对象", () => {
  const item = { ...busy };
  deliveryHint(contact(item), false);
  assert.deepEqual(item, busy);
});
