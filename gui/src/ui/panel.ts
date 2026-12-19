import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

// 弹窗和面板共用的页面内约定。功能模块之间不互相导入，会话管理和本机接入都从这里取同一份。
// 这里不引用模型，只管文案查表、落页时机和显示状态。

// 原因码来自后台或主进程。只取表内自有的键，constructor 之类的原型成员不能变成文案。
export function pick(table: Readonly<Record<string, string>>, code: string | null | undefined): string | undefined {
  return typeof code === "string" && Object.hasOwn(table, code) ? table[code] : undefined;
}

/** 交互处理内立即落到页面，与原先直接改元素的时机一致。不得在渲染或副作用里调用。 */
export function settle<R>(work: () => R): R {
  return flushSync(work);
}

/** 始终指向最近一次渲染的值。异步流程跨越多次渲染，不能沿用发起时的属性。 */
export function useLatest<T>(value: T): RefObject<T> {
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
  });
  return latest;
}

/**
 * 面板的显示状态。写入后立即可读，渲染随后跟上，读写时机与原先直接读写元素属性一致。
 * 没有实际变化的写入不触发渲染，每次渲染后都执行的核对因此不会循环。
 */
export function useBoard<T extends object>(initial: T): readonly [T, RefObject<T>, (patch: Partial<T>) => void] {
  const [shown, setShown] = useState<T>(initial);
  const board = useRef<T>(initial);
  const paint = useCallback((patch: Partial<T>): void => {
    const before = board.current;
    let same = true;
    for (const key in patch) {
      if (!Object.is(before[key], patch[key])) {
        same = false;
        break;
      }
    }
    if (same) return;
    board.current = { ...before, ...patch };
    setShown(board.current);
  }, []);
  return [shown, board, paint];
}
