import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

// 直接挂在元素上的原生监听。真实操作、带冒泡和不带冒泡的脚本事件都能收到。
// 页面根节点上的事件委托收不到不冒泡的 input 和 change，表单控件用这里补上。
// 处理函数每次绘制后更新，监听本身只在元素挂载时登记一次。
export function useElementEvent<K extends keyof HTMLElementEventMap>(
    target: RefObject<HTMLElement | null>, type: K, handle: (event: HTMLElementEventMap[K]) => void): void {
  const latest = useRef(handle);
  useLayoutEffect(() => {
    latest.current = handle;
  });
  useLayoutEffect(() => {
    const node = target.current;
    if (!node) return undefined;
    const listener = (event: HTMLElementEventMap[K]): void => latest.current(event);
    node.addEventListener(type, listener);
    return () => node.removeEventListener(type, listener);
  }, [target, type]);
}
