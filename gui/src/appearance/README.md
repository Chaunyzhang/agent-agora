# appearance · 外观

只决定呈现。不读写存储，不接触桌面接口，不持有会话或消息。上层只从 `index.ts` 导入。

```ts
import { AppearanceSettings, StatusEffect, defaultAppearance } from './appearance/index.ts';
import type { Appearance } from './appearance/index.ts';
```

| 导出 | 说明 |
|---|---|
| `Appearance` | `theme` 皮肤，`layout` 疏密，`effect` 纯 CSS、Canvas 2D、WebGL 或自动，`performance` 自动、节能、均衡或高画质，`shell` 骨架，`background` 聊天背景，`pages` 按页面编号保存的视图和配色 |
| `defaultAppearance` | 浅色、标准、纯 CSS、自动、三栏、纯色背景，没有按页面的选择。首次启动不创建任何绘制上下文 |
| `normalizeAppearance(value, catalog)` | 把读回的偏好收敛为合法取值。每项单独判断，不认识的只让这一项回到默认，丢弃多余字段，并报告有没有未采用的取值。`catalog` 是上层给出的每个页面登记的视图 |
| `sameAppearance(a, b)`、`copyAppearance(value)` | 比较两份选择；只带走登记字段复制一份 |
| `StatusEffect` | 属性 `active`、`appearance`。对话标题旁的执行状态装饰 |
| `AppearanceSettings` | 属性 `value`、`onChange`。受控的外观设置 |

## 登记清单

`registry.ts` 登记皮肤、疏密、骨架、单页配色和聊天背景。类型、设置选项、绘制颜色和校验都从清单推导，清单第一项是默认值。

| 清单 | 新增一项需要 |
|---|---|
| `skins` | 一条登记（编号、名称、说明、明暗、绘制颜色），`themes/<编号>.css` 定义与浅色逐项对应的变量，从 `index.ts` 载入 |
| `densities` | 一条登记，`layouts/density.css` 里 `body[data-layout='<编号>']` 定义与标准逐项对应的尺寸 |
| `shells` `palettes` `backgrounds` | 一条登记和对应样式 |

编号小写字母开头，只含小写字母、数字和连字符，最长 32 个字符。主进程保存时只核对这个格式；是否认识某个编号由页面按清单判断。视觉测试对每个登记项运行同样的检查。

## 上层需要做的事

导入 `index.ts` 即载入全部皮肤、疏密和结构样式。之后只需保持 `body` 上的标记与当前取值一致，React 挂在 `#root`。

| 标记 | 取值 | 作用 |
|---|---|---|
| `data-theme` | 皮肤清单中的编号 | 选用语义颜色。缺省按浅色 |
| `data-layout` | 疏密清单中的编号 | 选用尺寸变量。缺省按标准 |
| `data-performance` | `auto` `eco` `balanced` `high` | `eco` 时样式层直接停用装饰动画 |
| `data-shell` | 骨架清单中的编号 | 选用 `layouts/shells/` 下的排法。缺省按三栏 |
| `data-entry` | 页面编号 | 按页面选用侧栏宽度（登记在 `density.css`） |
| `data-opens` | `side` `content` | 当前页面可打开的对话列在侧栏还是内容区，决定返回按钮和窄窗排法 |
| `data-chat` | `open` `closed` | 当前页面是否打开着对话 |
| `data-side` | `open` `collapsed` | 用户是否收起了侧栏，只有可收起的骨架使用 |
| `data-preferences` | `loading` `ready` | 本机外观偏好是否已读完。`loading` 时显示的是默认外观；读到、读取失败或被用户更早的新选择取代后为 `ready` |

切换皮肤、疏密和结构只改标记和变量，不重建元素。输入框、选区、滚动位置和正在显示的回复都留在原处。

骨架只读上面这些标记，不按页面编号判断，也不从组件结构推断对话是否打开。新增骨架：在清单 `shells` 登记一条，`layouts/shells/<编号>.css` 里所有规则写在 `body[data-shell='<编号>']` 之下，宽、中、窄三档各给出排法，再从 `index.ts` 载入。

`nav`、`aside`、`main` 需要是 `#root` 的直属子元素，或共同放在 `#root` 下的一层包裹元素里。竖排导航时最后一个按钮沉底，连接状态跟在它后面；设置弹出层锚定在导航栏里带 `popovertarget` 的按钮上。

## 稳定语义类

组件用稳定的语义类选择样式，例如 `.composer`。全局规则里唯一保留的 ID 是挂载点 `#root`。

| 区域 | 类名 |
|---|---|
| 通用 | `panel` `scroll` `search` `status` `primary` `square` `line` `preview` `actions` `notice` |
| 导航 | `source` `connection` `side-toggle` |
| 侧栏 | `conversations` `conversation` `groups` `create` `local-open` `local-compact` |
| 通讯录与欢迎页 | `welcome` `art` `browse` `filters` `filter` `people` `person` `star` `open` |
| 对话 | `chat` `back` `presence` `session-details` `power` `join` `history` `earlier` `mine` `progress` `receipt` `send-now` `cancel-turn` `activity` `activity-toggle` `activity-refresh` `composer` `send-actions` `send-status` |
| 弹窗 | `details-dialog` `detail-*` `workspace` `workspace-choice` `workspace-check` `permissions-dialog` `permission-*` `turn-limit` `controls-dialog` `control-*` `recovery-dialog` `recovery-*` `local-dialog` `local-*` `preferences` `create-error` |

两处同时认语义属性，类名缺失时仍然可用。

- 历史列表：`.history` 或 `role="log"`。
- 输入区：`.composer` 或 `.chat` 下的直属 `form`。

对话是否打开由上层写在 `data-chat` 上，骨架不再从页面结构推断。

当前项用 `aria-current`，星标用 `aria-pressed`，运行状态用 `data-running`，离线用 `data-state="offline"`，发送警告用 `data-warning`。弹窗用原生 `dialog`，弹出层用 `popover`，菜单用 `role="menu"` 和 `role="menuitem"`。

页面的内容安全策略只允许同源样式表。本目录不写内联样式，也请勿在这些元素上用 `style` 属性覆盖外观。

## 目录

```text
appearance/
├── index.ts                    公共入口，按依赖顺序载入样式
├── registry.ts                 登记清单
├── types.ts                    取值、默认值与校验，从清单推导
├── options.ts                  设置文案与测试标签
├── AppearanceSettings.tsx      外观设置
├── themes/                     皮肤层：只放颜色
│   ├── light.css  dark.css     皮肤的语义变量，逐项对应
│   └── palette.ts              交给绘制模块的颜色，与样式变量一致
├── views/                      视图层：组件样式，颜色只取变量
│   ├── base.css                文字、控件、聚焦
│   ├── surfaces.css            弹窗、弹出层、菜单、提示
│   ├── navigation.css          导航栏与侧栏列表
│   ├── directory.css           欢迎页与通讯录
│   ├── chat.css                历史、处理经过、输入区
│   └── panels.css              会话管理与设置类弹窗
├── layouts/
│   ├── density.css             标准与紧凑两套尺寸变量，按页面选用的侧栏宽度
│   ├── shell.css               各骨架共用的区域、面板、设置弹出层
│   └── shells/                 每种骨架一个文件：classic、side-right、top-nav、collapsible
└── effects/
    ├── contract.ts             绘制契约，只有类型
    ├── manifest.ts             内置清单，两个绘制模块各自动态导入
    ├── plan.ts  meter.ts       候选顺序、绘制质量、帧耗时采样
    ├── host.ts                 宿主：装载、更新、暂停、降级、释放
    ├── environment.ts          宿主运行环境的浏览器实现
    ├── status.ts  describe.ts  实际采用的效果及其中文说明
    ├── canvas2d.ts             Canvas 2D 波形
    ├── webgl.ts                WebGL 光球
    └── StatusEffect.tsx        执行状态装饰
```

## 执行状态装饰

整个窗口只放一个，位于对话标题旁。`active` 为真时显示并绘制，为假时不占位、不装载、不排帧。组件对辅助技术隐藏，不接收指针和焦点。「正在执行」的文字和操作由所在页面保留。

| 选择 | 行为 |
|---|---|
| 纯 CSS | 三个光点由样式动画驱动。不加载绘制模块，不创建画布 |
| Canvas 2D | 首次执行时加载 `canvas2d.ts`，画两条流动的波形和一颗光点 |
| WebGL | 首次执行时加载 `webgl.ts`，画一颗呼吸的光球和绕行的卫星 |
| 自动 | 高画质依次尝试 WebGL、Canvas 2D、纯 CSS，其余依次尝试 Canvas 2D、纯 CSS |

| 性能偏好 | 行为 |
|---|---|
| 自动 | 完整精度起步。实测绘制平均超过 4 毫秒或页面低于约 24 帧时，先把像素比例降到 1、帧率降到约 30，仍偏慢才停用该方式 |
| 节能 | 只显示静态圆点 |
| 均衡 | 像素比例上限 1.5，每秒约 30 帧 |
| 高画质 | 像素比例上限 2，跟随显示器刷新 |

宿主保证的行为如下。宿主和两个绘制模块一侧有反例覆盖。`environment.ts` 里对浏览器事件和观察器的适配没有在测试里运行。

- **换肤竞态**　每次改变装载目标都换一个代次。迟到的模块不创建实例，不会覆盖较新的选择。颜色按传入的主题查表，不读计算样式，不受 `body` 标记更新先后的影响。
- **隐藏暂停**　窗口隐藏、区域滚出视口或没有尺寸时停止排帧。恢复后用最新的尺寸和颜色继续。
- **失败只降级本区域**　不支持、装载失败、初始化失败、绘制异常、实测偏慢，都退回静态圆点。自动选择则换下一个候选。用户的选择保留不变。
- **上下文丢失**　立即停帧并显示静态圆点。收到恢复事件后重建一次，重建失败则保持静态。
- **不持续重试**　失败记录只在用户改选效果或性能偏好时清除。
- **减少动态效果**　系统开启后不加载模块、不创建上下文。运行中开启会释放已有上下文。
- **清理**　替换和卸载时取消帧回调，移除事件监听和观察器，删除缓冲与着色器程序，归还 WebGL 上下文，移除画布。外层容器始终保留。

实际采用的效果写在装饰元素的 `data-actual` 上，并由外观设置里的状态行用中文说明。

## 测试

`gui/tests/visual.test.ts`，使用 Node 自带的测试运行器，不需要浏览器。

```sh
npm run test:ts
node --test tests/visual.test.ts
```

测试由 Node 直接运行 TypeScript 源码，不经过构建，也不在 `tsconfig.json` 的检查范围内。它只导入本目录不含 JSX 和样式的 `.ts` 模块，组件和样式表按源码文本核对。
