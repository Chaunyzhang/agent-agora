import { useLayoutEffect } from "react";
import type { RefObject } from "react";
import type { createOperations, createSessions } from "../../model/index.ts";

// 原因码查表、立即落页、最近值和面板显示状态与本机接入共用 ui/panel.ts 的同一份，这里原样转出。
export { pick, settle, useBoard, useLatest } from "../../ui/panel.ts";

/** 会话模型与操作集合由 app 创建后注入。各面板只 Pick 自己用到的部分。 */
export type Sessions = ReturnType<typeof createSessions>;
export type Operations = ReturnType<typeof createOperations>;

/** 下拉框的一项。 */
export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

/** 各弹窗交给装配层的入口。open 返回 false 表示当前条件下没有打开。 */
export interface PanelHandle {
  open(): boolean;
  close(): void;
}

/**
 * 选项由状态渲染，选中项在提交后按面板记录落到元素上。只在记录或选项变化时落一次，
 * 其间用户的选择经元素上的 change 监听写回记录。null 或不在选项里的值表示没有选中项。
 */
export function useSelection(target: RefObject<HTMLSelectElement | null>, value: string | null,
    options: readonly Choice[]): void {
  useLayoutEffect(() => {
    const node = target.current;
    if (!node) return;
    if (value === null) node.selectedIndex = -1;
    else node.value = value;
  }, [target, value, options]);
}

/** 元素上实际选中的值。没有选中项时为 null，和空值选项区分开。 */
export function selectedValue(node: HTMLSelectElement | null): string | null {
  return !node || node.selectedIndex < 0 ? null : node.value;
}
