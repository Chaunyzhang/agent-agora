/** 外观偏好的取值与校验。各项各自独立保存，互不推导。可选的编号来自登记清单。 */
import { backgrounds, densities, palettes, shells, skins } from './registry.ts';

export type ThemeName = (typeof skins)[number]['id'];
export type LayoutName = (typeof densities)[number]['id'];
export type ShellName = (typeof shells)[number]['id'];
export type PaletteName = (typeof palettes)[number]['id'];
export type BackgroundName = (typeof backgrounds)[number]['id'];
/** 用户自己的背景图片。编号由主进程在复制图片时生成，页面只用它取图。 */
export type BackgroundImage = `image-${string}`;

export const themeNames: readonly ThemeName[] = skins.map((entry) => entry.id);
export const layoutNames: readonly LayoutName[] = densities.map((entry) => entry.id);
export const shellNames: readonly ShellName[] = shells.map((entry) => entry.id);
export const paletteNames: readonly PaletteName[] = palettes.map((entry) => entry.id);
export const backgroundNames: readonly BackgroundName[] = backgrounds.map((entry) => entry.id);
export const effectChoices = ['css', 'canvas', 'webgl', 'auto'] as const;
export const performanceChoices = ['auto', 'eco', 'balanced', 'high'] as const;

export type EffectChoice = (typeof effectChoices)[number];
export type PerformanceChoice = (typeof performanceChoices)[number];

/** 单个页面的视图和配色。 */
export type PageLook = {
  readonly view: string;
  readonly palette: PaletteName;
};

export type Appearance = {
  theme: ThemeName;
  layout: LayoutName;
  effect: EffectChoice;
  performance: PerformanceChoice;
  shell: ShellName;
  background: BackgroundName | BackgroundImage;
  /** 按页面编号保存。没有记录的页面用该页登记的第一种视图，配色跟随皮肤。 */
  pages: Readonly<Record<string, PageLook>>;
};

/** 每个页面登记的视图编号，第一项是该页默认视图。页面清单由上层提供。 */
export type PageCatalog = Readonly<Record<string, readonly string[]>>;

/** 首次启动保留完整的纯 CSS 界面，不创建任何绘制上下文。 */
export const defaultAppearance: Appearance = Object.freeze<Appearance>({
  theme: 'light',
  layout: 'standard',
  effect: 'css',
  performance: 'auto',
  shell: 'classic',
  background: 'plain',
  pages: Object.freeze({}),
});

const scalars = ['theme', 'layout', 'effect', 'performance', 'shell', 'background'] as const;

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

export function isShellName(value: unknown): value is ShellName {
  return oneOf(shellNames, value);
}

export function isBackgroundImage(value: unknown): value is BackgroundImage {
  return typeof value === 'string' && /^image-[0-9a-f]{16}$/.test(value);
}

export function isPaletteName(value: unknown): value is PaletteName {
  return oneOf(paletteNames, value);
}

export function isBackgroundName(value: unknown): value is BackgroundName {
  return oneOf(backgroundNames, value);
}

const known: { readonly [K in (typeof scalars)[number]]: (value: unknown) => value is Appearance[K] } = {
  theme: isThemeName,
  layout: isLayoutName,
  effect: isEffectChoice,
  performance: isPerformanceChoice,
  shell: isShellName,
  background: (value: unknown): value is Appearance['background'] => isBackgroundName(value) || isBackgroundImage(value),
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export interface NormalizedAppearance {
  readonly appearance: Appearance;
  /** 存在但没有被采用的取值。从未保存过的项不算。 */
  readonly unrecognized: boolean;
}

/**
 * 把来源不可信的偏好收敛为合法取值。每一项单独判断，不认识的只让这一项回到默认，其他项照常采用。
 * 多余字段一律丢弃。页面不在 catalog 里的记录丢弃；视图或配色不认识时只换掉这一个值。
 */
export function normalizeAppearance(value: unknown, catalog: PageCatalog = {}): NormalizedAppearance {
  const input = record(value);
  let unrecognized = input === null && value !== undefined;
  const source = input ?? {};
  const appearance: Appearance = { ...defaultAppearance, pages: {} };
  for (const key of Object.keys(source)) {
    if (!(scalars as readonly string[]).includes(key) && key !== 'pages') unrecognized = true;
  }
  for (const field of scalars) {
    if (!(field in source)) continue;
    const candidate = source[field];
    if (known[field](candidate)) Object.assign(appearance, { [field]: candidate });
    else unrecognized = true;
  }
  if ('pages' in source) {
    const pages = record(source['pages']);
    if (pages === null) unrecognized = true;
    const looks: Record<string, PageLook> = {};
    for (const [page, entry] of Object.entries(pages ?? {})) {
      const views = Object.hasOwn(catalog, page) ? catalog[page] : undefined;
      const look = record(entry);
      if (views === undefined || views.length === 0 || look === null) {
        unrecognized = true;
        continue;
      }
      const view = look['view'];
      const palette = look['palette'];
      const fitView = typeof view === 'string' && views.includes(view);
      const fitPalette = isPaletteName(palette);
      if (!fitView || !fitPalette || Object.keys(look).length !== 2) unrecognized = true;
      looks[page] = { view: fitView ? view : (views[0] ?? ''), palette: fitPalette ? palette : 'skin' };
    }
    appearance.pages = looks;
  }
  return { appearance, unrecognized };
}

/** 皮肤的明暗。单页配色按明暗选用覆盖值。 */
export function schemeOf(theme: ThemeName): 'light' | 'dark' {
  return skins.find((skin) => skin.id === theme)?.scheme ?? 'light';
}

/** 两份外观选择是否完全相同。 */
export function sameAppearance(a: Appearance, b: Appearance): boolean {
  if (scalars.some((field) => a[field] !== b[field])) return false;
  const left = Object.keys(a.pages);
  const right = Object.keys(b.pages);
  if (left.length !== right.length) return false;
  return left.every((page) => {
    const one = a.pages[page];
    const two = Object.hasOwn(b.pages, page) ? b.pages[page] : undefined;
    return one !== undefined && two !== undefined && one.view === two.view && one.palette === two.palette;
  });
}

/** 只带走登记的字段，得到一份新的选择。调用方对象上的其他内容不会带入。 */
export function copyAppearance(value: Appearance): Appearance {
  const pages: Record<string, PageLook> = {};
  for (const [page, look] of Object.entries(value.pages)) pages[page] = { view: look.view, palette: look.palette };
  const { theme, layout, effect, performance, shell, background } = value;
  return { theme, layout, effect, performance, shell, background, pages };
}
