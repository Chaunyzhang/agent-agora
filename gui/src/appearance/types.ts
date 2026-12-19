/** 外观偏好的取值与校验。四项各自独立保存，互不推导。 */

export const themeNames = ['light', 'dark'] as const;
export const layoutNames = ['standard', 'compact'] as const;
export const effectChoices = ['css', 'canvas', 'webgl', 'auto'] as const;
export const performanceChoices = ['auto', 'eco', 'balanced', 'high'] as const;

export type ThemeName = (typeof themeNames)[number];
export type LayoutName = (typeof layoutNames)[number];
export type EffectChoice = (typeof effectChoices)[number];
export type PerformanceChoice = (typeof performanceChoices)[number];

export type Appearance = {
  theme: ThemeName;
  layout: LayoutName;
  effect: EffectChoice;
  performance: PerformanceChoice;
};

/** 首次启动保留完整的纯 CSS 界面，不创建任何绘制上下文。 */
export const defaultAppearance: Appearance = Object.freeze<Appearance>({
  theme: 'light',
  layout: 'standard',
  effect: 'css',
  performance: 'auto',
});

function oneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (options as readonly string[]).includes(value);
}

export function isThemeName(value: unknown): value is ThemeName {
  return oneOf(themeNames, value);
}

export function isLayoutName(value: unknown): value is LayoutName {
  return oneOf(layoutNames, value);
}

export function isEffectChoice(value: unknown): value is EffectChoice {
  return oneOf(effectChoices, value);
}

export function isPerformanceChoice(value: unknown): value is PerformanceChoice {
  return oneOf(performanceChoices, value);
}

/** 把来源不可信的偏好收敛为合法取值，逐项回到安全默认值。多余字段一律丢弃。 */
export function normalizeAppearance(value: unknown): Appearance {
  const record: Record<string, unknown> =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const theme = record['theme'];
  const layout = record['layout'];
  const effect = record['effect'];
  const performance = record['performance'];
  return {
    theme: isThemeName(theme) ? theme : defaultAppearance.theme,
    layout: isLayoutName(layout) ? layout : defaultAppearance.layout,
    effect: isEffectChoice(effect) ? effect : defaultAppearance.effect,
    performance: isPerformanceChoice(performance) ? performance : defaultAppearance.performance,
  };
}
