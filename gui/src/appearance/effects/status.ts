/**
 * 装饰区域「实际采用的效果」的共享读数。
 *
 * 状态装饰把宿主上报的结果发布到这里，外观设置订阅后向用户说明实际状态。
 * 这里只有视觉状态，不含任何会话或消息内容。
 */
import type { EffectStatus } from './host.ts';

type Listener = () => void;

const listeners = new Set<Listener>();
let owner: object | null = null;
let current: EffectStatus | null = null;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** 发布最新状态。source 标识发布者，后来的发布者接管读数。 */
export function publishEffectStatus(source: object, status: EffectStatus): void {
  owner = source;
  current = status;
  notify();
}

/** 发布者卸载时撤回。已被别的发布者接管时不做任何事。 */
export function retractEffectStatus(source: object): void {
  if (owner !== source) return;
  owner = null;
  current = null;
  notify();
}

/** 没有装饰区域在场时为 null。两次变化之间返回同一个对象。 */
export function readEffectStatus(): EffectStatus | null {
  return current;
}

export function subscribeEffectStatus(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
