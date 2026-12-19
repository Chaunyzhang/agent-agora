/**
 * 效果绘制契约，只有类型。
 *
 * 绘制实现只能导入本文件。宿主交付局部画布、尺寸、像素比例上限内的比例和语义颜色。
 * 不交付消息正文、用户标识、凭证、完整状态对象或任何产品方法。
 */

/** 需要绘制上下文、按需装载的实现。 */
export type DrawnEffect = 'canvas' | 'webgl';

/** 内置实现的唯一标识。 */
export type EffectKind = 'css' | DrawnEffect;

/** 区域里实际显示的内容。none 表示未激活，static 表示不含动画的静态圆点。 */
export type ShownEffect = 'none' | 'static' | EffectKind;

/** 效果可以出现的位置。目前只有对话标题旁的执行状态装饰。 */
export type EffectSlot = 'status';

/** 归一化到 0–1 的 sRGB 红绿蓝分量。 */
export type Rgb = readonly [red: number, green: number, blue: number];

export interface EffectColors {
  /** 主题强调色。 */
  readonly accent: Rgb;
  /** 主题运行状态色，用作辉光与高光。 */
  readonly glow: Rgb;
}

export interface EffectViewport {
  /** 区域的 CSS 像素宽度。 */
  readonly width: number;
  /** 区域的 CSS 像素高度。 */
  readonly height: number;
  /** 画布像素与 CSS 像素之比，宿主已按性能偏好封顶。 */
  readonly pixelRatio: number;
}

export interface EffectCapabilities {
  readonly canvas2d: boolean;
  readonly webgl: boolean;
}

/** Canvas 2D 实现可以使用的上下文成员。 */
export type Draw2D = Pick<
  CanvasRenderingContext2D,
  | 'clearRect'
  | 'beginPath'
  | 'moveTo'
  | 'lineTo'
  | 'stroke'
  | 'arc'
  | 'fill'
  | 'lineWidth'
  | 'lineCap'
  | 'lineJoin'
  | 'strokeStyle'
  | 'fillStyle'
  | 'globalAlpha'
>;

/** WebGL 实现可以使用的上下文成员。 */
export type DrawGl = Pick<
  WebGLRenderingContext,
  | 'VERTEX_SHADER'
  | 'FRAGMENT_SHADER'
  | 'COMPILE_STATUS'
  | 'LINK_STATUS'
  | 'ARRAY_BUFFER'
  | 'STATIC_DRAW'
  | 'FLOAT'
  | 'TRIANGLE_STRIP'
  | 'COLOR_BUFFER_BIT'
  | 'createShader'
  | 'shaderSource'
  | 'compileShader'
  | 'getShaderParameter'
  | 'deleteShader'
  | 'createProgram'
  | 'attachShader'
  | 'linkProgram'
  | 'getProgramParameter'
  | 'deleteProgram'
  | 'useProgram'
  | 'getAttribLocation'
  | 'getUniformLocation'
  | 'createBuffer'
  | 'bindBuffer'
  | 'bufferData'
  | 'deleteBuffer'
  | 'enableVertexAttribArray'
  | 'vertexAttribPointer'
  | 'viewport'
  | 'clearColor'
  | 'clear'
  | 'uniform1f'
  | 'uniform2f'
  | 'uniform3f'
  | 'drawArrays'
> & {
  getExtension(name: 'WEBGL_lose_context'): { loseContext(): void } | null;
};

/** 宿主创建并挂入局部容器的画布。每次装载都换一块新画布，容器不变。 */
export interface EffectCanvas {
  width: number;
  height: number;
  getContext(kind: '2d', options?: CanvasRenderingContext2DSettings): Draw2D | null;
  getContext(kind: 'webgl', options?: WebGLContextAttributes): DrawGl | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  remove(): void;
}

export interface EffectSurface {
  readonly canvas: EffectCanvas;
  readonly viewport: EffectViewport;
  readonly colors: EffectColors;
}

/** 一个已初始化的绘制实例。不自行排帧、不订阅事件，生命周期全部由宿主驱动。 */
export interface EffectRenderer {
  /** 区域尺寸或像素比例变化。 */
  resize(viewport: EffectViewport): void;
  /** 主题颜色变化。 */
  recolor(colors: EffectColors): void;
  /** 按给定时刻画一帧。同一时刻重复调用结果相同。 */
  draw(timeMs: number): void;
  /** 清空画面。 */
  clear(): void;
  /** 图形上下文恢复后重建资源。失败时抛出。 */
  restore(): void;
  /** 释放纹理、缓冲、着色器与上下文。之后不再调用其他方法。 */
  dispose(): void;
}

/** 按需装载的绘制模块。初始化失败时由 create 抛出。 */
export interface EffectModule {
  create(surface: EffectSurface): EffectRenderer;
}

/** 图形上下文丢失与恢复的事件约定。 */
export interface EffectContextEvents {
  readonly lost: string;
  readonly restored: string;
  /**
   * 丢失事件是否要阻止默认行为才会恢复。
   * WebGL 必须阻止，Canvas 2D 相反，阻止后浏览器不再恢复。
   */
  readonly cancelLostToRestore: boolean;
}

/** 清单条目。只登记随应用发布的实现。 */
export interface EffectManifestEntry {
  /** 唯一标识。 */
  readonly id: EffectKind;
  /** 设置界面显示的名称。 */
  readonly label: string;
  /** 可用位置。 */
  readonly slots: readonly EffectSlot[];
  /** 绘制方式。 */
  readonly technique: 'css' | 'canvas-2d' | 'webgl';
  /** 失败、暂停或不支持时的替代画面。 */
  readonly fallback: 'static';
  /** 图形上下文丢失与恢复的事件。纯 CSS 实现没有上下文。 */
  readonly contextEvents: EffectContextEvents | null;
  /** 按需加载入口。纯 CSS 实现为 null，不加载任何绘制模块。 */
  readonly load: (() => Promise<EffectModule>) | null;
  /** 支持条件。只做不创建上下文的能力判断，真实结果以初始化为准。 */
  supported(capabilities: EffectCapabilities): boolean;
}
