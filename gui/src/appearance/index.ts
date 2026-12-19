/**
 * 外观模块的公共入口。上层只从这里导入。
 *
 * 导入本文件即载入主题、基础外观和布局样式。样式按下面的顺序生效，后面的文件依赖前面的变量和基础规则。
 * 皮肤、疏密、骨架、性能偏好由 body 上的 data-theme、data-layout、data-shell、data-performance 切换，
 * 入口由 data-entry 区分，这些标记由上层同步。本模块不读写存储，不接触桌面接口。
 */
import './themes/light.css';
import './themes/dark.css';
import './themes/base.css';
import './themes/surfaces.css';
import './themes/navigation.css';
import './themes/directory.css';
import './themes/chat.css';
import './themes/panels.css';
import './layouts/density.css';
import './layouts/shell.css';
import './layouts/shells/classic.css';
import './layouts/shells/side-right.css';
import './layouts/shells/top-nav.css';
import './layouts/shells/collapsible.css';

export { AppearanceSettings } from './AppearanceSettings.tsx';
export type { AppearanceSettingsProps } from './AppearanceSettings.tsx';
export { StatusEffect } from './effects/StatusEffect.tsx';
export type { StatusEffectProps } from './effects/StatusEffect.tsx';
export { appearanceTestIds, optionTestId } from './options.ts';
export { copyAppearance, defaultAppearance, normalizeAppearance, sameAppearance } from './types.ts';
export type {
  Appearance,
  BackgroundName,
  EffectChoice,
  LayoutName,
  NormalizedAppearance,
  PageCatalog,
  PageLook,
  PaletteName,
  PerformanceChoice,
  ShellName,
  ThemeName,
} from './types.ts';
