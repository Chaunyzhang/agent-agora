import { hasExecution } from "../../model/index.ts";
import type { Contact } from "../../model/index.ts";

// 装饰和状态文字使用同一份执行证据。后台断开时不点亮旧快照。
export function executing(item: Contact, online: boolean): boolean {
  return online && hasExecution(item);
}
