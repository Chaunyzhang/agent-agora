import type { ReactElement } from "react";
// 图标集随页面一起构建，输出为同目录下的本地文件。页面不放行 data: 和联网地址，不能内联或外链。
import sprite from "../../icons.svg";

export interface IconProps {
  /** icons.svg 里的 symbol 编号，例如 bubble、star。 */
  name: string;
  className?: string;
}

// 图标只作装饰。按钮的名称来自文字或 aria-label，读屏不重复朗读图形。
export function Icon({ name, className }: IconProps): ReactElement {
  return (
    <svg className={className} aria-hidden="true" focusable="false">
      <use href={`${sprite}#${name}`} />
    </svg>
  );
}
