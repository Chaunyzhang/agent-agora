/** 外观设置的中文文案与测试标签。不含 JSX，便于单独核对。 */
import { densities, shells, skins } from './registry.ts';
import type { RegistryEntry } from './registry.ts';
import type { EffectChoice, LayoutName, PerformanceChoice, ShellName, ThemeName } from './types.ts';

export interface AppearanceOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly hint: string;
}

export const appearanceLabels = {
  title: '外观',
  shell: '结构',
  theme: '皮肤',
  layout: '疏密',
  effect: '执行状态效果',
  performance: '性能偏好',
} as const;

/** 登记清单里的每一项都成为一个选项，顺序与清单一致。 */
function optionsOf<T extends string>(entries: readonly (RegistryEntry & { readonly id: T })[]): readonly AppearanceOption<T>[] {
  return entries.map(({ id, label, hint }) => ({ value: id, label, hint }));
}

export const themeOptions: readonly AppearanceOption<ThemeName>[] = optionsOf(skins);

export const layoutOptions: readonly AppearanceOption<LayoutName>[] = optionsOf(densities);

export const shellOptions: readonly AppearanceOption<ShellName>[] = optionsOf(shells);

export const effectOptions: readonly AppearanceOption<EffectChoice>[] = [
  { value: 'auto', label: '自动', hint: '按性能偏好和设备实测选择，无法绘制时逐级回退。' },
  { value: 'css', label: '纯 CSS 光点', hint: '不创建绘制上下文，开销最小。' },
  { value: 'canvas', label: 'Canvas 2D 波形', hint: '对话执行时才加载二维绘制。' },
  { value: 'webgl', label: 'WebGL 光球', hint: '对话执行时才加载，由显卡绘制。' },
];

export const performanceOptions: readonly AppearanceOption<PerformanceChoice>[] = [
  { value: 'auto', label: '自动', hint: '先按完整精度绘制，实测偏慢时降低分辨率和帧率。' },
  { value: 'eco', label: '节能', hint: '暂停动态装饰，只显示静态圆点。' },
  { value: 'balanced', label: '均衡', hint: '限制分辨率，每秒约 30 帧。' },
  { value: 'high', label: '高画质', hint: '完整分辨率，跟随显示器刷新。' },
];

/** 供窗口测试定位控件的稳定标签。 */
export const appearanceTestIds = {
  root: 'appearance-settings',
  shell: 'appearance-shell',
  theme: 'appearance-theme',
  layout: 'appearance-layout',
  effect: 'appearance-effect',
  performance: 'appearance-performance',
  effectStatus: 'appearance-effect-status',
  statusEffect: 'status-effect',
} as const;

/** 主题与布局按钮的测试标签，例如 appearance-theme-dark。 */
export function optionTestId(group: 'theme' | 'layout', value: string): string {
  return `${appearanceTestIds[group]}-${value}`;
}

export function hintOf<T extends string>(options: readonly AppearanceOption<T>[], value: T): string {
  return options.find((option) => option.value === value)?.hint ?? '';
}
