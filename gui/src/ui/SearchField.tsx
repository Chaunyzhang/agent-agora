import { useRef } from "react";
import type { ReactElement } from "react";
import { Icon } from "./Icon.tsx";
import { useElementEvent } from "./useElementEvent.ts";

export interface SearchFieldProps {
  id: string;
  /** 同时用作占位文字和无障碍名称。 */
  label: string;
  value: string;
  onValue: (value: string) => void;
}

// 输入框始终挂载，列表怎样变化都不重建，焦点、选区和输入法组字留在原处。
// 取值一律从元素上读：真实键入、清除按钮，以及脚本先写 value 再派发 input（无论是否冒泡）都走同一条路。
export function SearchField({ id, label, value, onValue }: SearchFieldProps): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  const read = (): void => {
    if (input.current) onValue(input.current.value);
  };
  useElementEvent(input, "input", read);
  return (
    <label className="search">
      <Icon name="search" />
      <input ref={input} id={id} type="search" placeholder={label} aria-label={label} value={value}
        onChange={read} />
    </label>
  );
}
