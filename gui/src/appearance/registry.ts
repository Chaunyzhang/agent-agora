/**
 * 外观登记清单。皮肤、疏密、骨架、单页配色和聊天背景各自按编号登记，类型、选项和校验都从这里推导。
 *
 * 新增一项只在这里登记一条，并提供同名样式：皮肤放在 themes/<编号>.css，疏密写进 layouts/density.css。
 * 视觉测试对每个登记项运行同样的检查。编号小写字母开头，只含小写字母、数字和连字符，最长 32 个字符。
 * 不引用样式文件，节点测试可以直接导入本文件。
 */

export interface RegistryEntry {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
}

/** 皮肤：一套颜色变量。effect 是交给绘制模块的颜色，必须与皮肤样式里的 --accent、--green 一致。 */
export const skins = [
  {
    id: 'light',
    label: '浅色',
    hint: '明亮背景，适合白天使用。',
    scheme: 'light',
    effect: { accent: '#3169e8', glow: '#21ac79' },
  },
  {
    id: 'dark',
    label: '深色',
    hint: '深色背景，适合弱光环境。',
    scheme: 'dark',
    effect: { accent: '#7aa2ff', glow: '#35c08d' },
  },
  {
    id: 'sand',
    label: '暖纸',
    hint: '米色纸面配赭红强调色，长时间阅读更柔和。',
    scheme: 'light',
    effect: { accent: '#b4572e', glow: '#2f9e6e' },
  },
] as const satisfies readonly (RegistryEntry & {
  readonly scheme: 'light' | 'dark';
  readonly effect: { readonly accent: string; readonly glow: string };
})[];

/** 疏密：一组尺寸变量。 */
export const densities = [
  { id: 'standard', label: '标准', hint: '间距宽松，层次清楚。' },
  { id: 'compact', label: '紧凑', hint: '收窄边栏和行高，同屏显示更多内容。' },
] as const satisfies readonly RegistryEntry[];

/** 骨架：导航、侧栏和内容区的排法。样式放在 layouts/shells/<编号>.css。 */
export const shells = [
  { id: 'classic', label: '三栏', hint: '导航、列表和内容从左到右排列。' },
  { id: 'side-right', label: '列表在右', hint: '导航在左，内容居中，列表放在右侧。' },
  { id: 'top-nav', label: '顶部导航', hint: '导航横排在窗口顶部，下面是列表和内容。' },
  { id: 'collapsible', label: '可收起列表', hint: '与三栏相同，列表可以收起，让内容占满。' },
] as const satisfies readonly RegistryEntry[];

/**
 * 单页配色：在皮肤之上按页面覆盖底色、侧栏和分隔线，不改强调色和状态色。skin 表示不覆盖。
 * 样式放在 themes/palettes/<编号>.css，按明暗各给一组。
 */
export const palettes = [
  { id: 'skin', label: '跟随皮肤', hint: '沿用当前皮肤的颜色。' },
  { id: 'mist', label: '雾蓝', hint: '底色带一点冷蓝，适合需要专注的页面。' },
] as const satisfies readonly RegistryEntry[];

/** 聊天背景。底纹写在 themes/backgrounds.css。 */
export const backgrounds = [
  { id: 'plain', label: '纯色', hint: '沿用皮肤的内容区底色。' },
  { id: 'dots', label: '圆点', hint: '历史区铺一层浅色圆点。' },
  { id: 'grid', label: '方格', hint: '历史区铺一层浅色方格线。' },
] as const satisfies readonly RegistryEntry[];

/** 编号格式。主进程按同样的规则核对保存内容。 */
export const idPattern = /^[a-z][a-z0-9-]{0,31}$/;
