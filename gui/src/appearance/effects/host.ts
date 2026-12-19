/**
 * 视觉效果宿主。负责一块装饰区域的装载、更新、暂停、降级和释放。
 *
 * 不接触 DOM 与全局对象，运行环境由调用方注入，因此可以脱离浏览器测试。
 * 宿主只知道视觉状态，不持有消息、会话或任何产品方法。
 */
import type { EffectChoice, PerformanceChoice } from '../types.ts';
import type {
  DrawnEffect,
  EffectCanvas,
  EffectCapabilities,
  EffectColors,
  EffectContextEvents,
  EffectKind,
  EffectManifestEntry,
  EffectModule,
  EffectRenderer,
  EffectViewport,
  Rgb,
  ShownEffect,
} from './contract.ts';
import { createFrameMeter } from './meter.ts';
import { planEffect, qualityFor } from './plan.ts';

/** 实际显示与用户选择不一致的原因。 */
export type EffectReason =
  | 'inactive'
  | 'reduced-motion'
  | 'eco'
  | 'unsupported'
  | 'load-failed'
  | 'init-failed'
  | 'context-lost'
  | 'draw-failed'
  | 'slow';

export interface EffectInput {
  /** 是否处于需要装饰的视觉状态。为假时不装载也不绘制。 */
  readonly active: boolean;
  readonly effect: EffectChoice;
  readonly performance: PerformanceChoice;
  readonly colors: EffectColors;
}

export interface EffectStatus {
  /** 用户的选择。降级不会改写它。 */
  readonly requested: EffectChoice;
  /** 区域里实际显示的内容。 */
  readonly actual: ShownEffect;
  /** 正在装载的绘制模块。装载期间显示静态圆点。 */
  readonly loading: DrawnEffect | null;
  /** 因窗口隐藏或区域不可见而暂停绘制。 */
  readonly paused: boolean;
  /** 已按实测降低分辨率和帧率。 */
  readonly reduced: boolean;
  readonly reason: EffectReason | null;
  /** 最近一个被跳过或停用的绘制方式。 */
  readonly blamed: DrawnEffect | null;
}

/** 宿主需要的运行环境。浏览器实现见 environment.ts。 */
export interface HostEnvironment {
  now(): number;
  requestFrame(callback: (timeMs: number) => void): number;
  cancelFrame(handle: number): void;
  capabilities(): EffectCapabilities;
  /** 区域的 CSS 尺寸与设备像素比例。 */
  measure(): EffectViewport;
  /** 窗口可见且区域在视口内。 */
  visible(): boolean;
  /** 系统是否要求减少动态效果。 */
  reducedMotion(): boolean;
  /** 新建一块画布并挂入局部容器。 */
  createCanvas(): EffectCanvas;
  /** 订阅可见性、尺寸和系统偏好的变化。返回取消订阅的函数。 */
  watch(onChange: () => void): () => void;
}

export interface EffectHostOptions {
  readonly environment: HostEnvironment;
  readonly manifest: readonly EffectManifestEntry[];
  onStatus(status: EffectStatus): void;
}

export interface EffectHost {
  /** 传入最新的视觉状态与偏好。可以重复调用。 */
  update(input: EffectInput): void;
  /** 释放全部资源。之后的调用与迟到的装载结果都被忽略。 */
  dispose(): void;
}

interface Mounted {
  readonly kind: DrawnEffect;
  readonly canvas: EffectCanvas;
  readonly renderer: EffectRenderer;
  readonly unlisten: () => void;
  lost: boolean;
  viewport: EffectViewport;
  colors: EffectColors;
}

interface StatusDetail {
  readonly loading?: DrawnEffect | null;
  readonly paused?: boolean;
  readonly reduced?: boolean;
  readonly reason?: EffectReason | null;
  readonly blamed?: DrawnEffect | null;
}

/** 限速时允许的提前量，避免 60 Hz 下因时间戳抖动多跳一帧。 */
const FRAME_SLACK_MS = 4;

function fit(raw: EffectViewport, cap: number): EffectViewport {
  const ratio = Number.isFinite(raw.pixelRatio) && raw.pixelRatio > 0 ? raw.pixelRatio : 1;
  return { width: raw.width, height: raw.height, pixelRatio: Math.max(1, Math.min(ratio, cap)) };
}

function sameViewport(a: EffectViewport, b: EffectViewport): boolean {
  return a.width === b.width && a.height === b.height && a.pixelRatio === b.pixelRatio;
}

function sameRgb(a: Rgb, b: Rgb): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function sameColors(a: EffectColors, b: EffectColors): boolean {
  return a === b || (sameRgb(a.accent, b.accent) && sameRgb(a.glow, b.glow));
}

function sameStatus(a: EffectStatus, b: EffectStatus): boolean {
  return (
    a.requested === b.requested &&
    a.actual === b.actual &&
    a.loading === b.loading &&
    a.paused === b.paused &&
    a.reduced === b.reduced &&
    a.reason === b.reason &&
    a.blamed === b.blamed
  );
}

export function createEffectHost(options: EffectHostOptions): EffectHost {
  const { environment, manifest, onStatus } = options;
  /** 当前选择下已失败的绘制方式。只在用户改选时清空，不做定时重试。 */
  const failures = new Map<DrawnEffect, EffectReason>();
  const meter = createFrameMeter();

  let input: EffectInput | null = null;
  let selection = '';
  let mounted: Mounted | null = null;
  let loading: DrawnEffect | null = null;
  /** 每次改变装载目标都会递增，迟到的装载结果凭它识别并丢弃。 */
  let generation = 0;
  let frame: number | null = null;
  let looping = false;
  let lastTick: number | null = null;
  let lastDraw: number | null = null;
  let qualityStep = 0;
  let frameGapMs = 0;
  let adaptive = false;
  let lastStatus: EffectStatus | null = null;
  let disposed = false;

  function report(current: EffectInput, actual: ShownEffect, detail: StatusDetail = {}): void {
    const next: EffectStatus = {
      requested: current.effect,
      actual,
      loading: detail.loading ?? null,
      paused: detail.paused ?? false,
      reduced: detail.reduced ?? false,
      reason: detail.reason ?? null,
      blamed: detail.blamed ?? null,
    };
    if (lastStatus !== null && sameStatus(lastStatus, next)) return;
    lastStatus = next;
    onStatus(next);
  }

  function stopLoop(): void {
    looping = false;
    if (frame !== null) {
      environment.cancelFrame(frame);
      frame = null;
    }
  }

  function startLoop(): void {
    if (looping) return;
    looping = true;
    lastTick = null;
    lastDraw = null;
    meter.reset();
    if (frame === null) frame = environment.requestFrame(tick);
  }

  function cancelLoading(): void {
    if (loading === null) return;
    loading = null;
    generation += 1;
  }

  function release(): void {
    const target = mounted;
    if (target === null) return;
    mounted = null;
    target.unlisten();
    try {
      target.renderer.dispose();
    } catch {
      // 释放失败时画布仍会被移除，不影响页面其余部分。
    }
    target.canvas.remove();
  }

  function fail(kind: DrawnEffect, reason: EffectReason): void {
    failures.set(kind, reason);
    if (mounted !== null && mounted.kind === kind) release();
  }

  function wipe(target: Mounted): void {
    try {
      target.renderer.clear();
    } catch {
      // 清空失败时画布已由样式隐藏。
    }
  }

  function supported(kind: DrawnEffect, capabilities: EffectCapabilities): boolean {
    const entry = manifest.find((item) => item.id === kind);
    return entry !== undefined && entry.load !== null && entry.supported(capabilities);
  }

  function handleLost(canvas: EffectCanvas): void {
    const target = mounted;
    if (target === null || target.canvas !== canvas || target.lost) return;
    target.lost = true;
    reconcile();
  }

  function handleRestored(canvas: EffectCanvas): void {
    const target = mounted;
    if (target === null || target.canvas !== canvas || !target.lost) return;
    let rebuilt = true;
    try {
      target.renderer.restore();
    } catch {
      rebuilt = false;
    }
    if (rebuilt) target.lost = false;
    else fail(target.kind, 'init-failed');
    reconcile();
  }

  function createCanvas(): EffectCanvas | null {
    try {
      return environment.createCanvas();
    } catch {
      return null;
    }
  }

  function createRenderer(
    module: EffectModule,
    canvas: EffectCanvas,
    viewport: EffectViewport,
    colors: EffectColors,
  ): EffectRenderer | null {
    try {
      return module.create({ canvas, viewport, colors });
    } catch {
      return null;
    }
  }

  function mount(kind: DrawnEffect, events: EffectContextEvents | null, module: EffectModule): void {
    const current = input;
    if (current === null) return;
    release();
    const quality = qualityFor(current.performance, qualityStep);
    const viewport = fit(environment.measure(), quality.pixelRatioCap);
    const canvas = createCanvas();
    if (canvas === null) {
      failures.set(kind, 'init-failed');
      return;
    }
    const renderer = createRenderer(module, canvas, viewport, current.colors);
    if (renderer === null) {
      canvas.remove();
      failures.set(kind, 'init-failed');
      return;
    }
    const onLost = (event: Event): void => {
      if (events !== null && events.cancelLostToRestore) event.preventDefault();
      handleLost(canvas);
    };
    const onRestored = (): void => {
      handleRestored(canvas);
    };
    if (events !== null) {
      canvas.addEventListener(events.lost, onLost);
      canvas.addEventListener(events.restored, onRestored);
    }
    mounted = {
      kind,
      canvas,
      renderer,
      lost: false,
      viewport,
      colors: current.colors,
      unlisten: () => {
        if (events === null) return;
        canvas.removeEventListener(events.lost, onLost);
        canvas.removeEventListener(events.restored, onRestored);
      },
    };
  }

  function beginLoad(kind: DrawnEffect): void {
    generation += 1;
    const token = generation;
    loading = kind;
    const entry = manifest.find((item) => item.id === kind);
    void Promise.resolve()
      .then((): Promise<EffectModule> => {
        if (entry === undefined || entry.load === null) throw new Error(`未登记的效果：${kind}`);
        return entry.load();
      })
      .then(
        (module) => {
          // 选择已经变化或宿主已销毁时，迟到的模块不创建任何实例。
          if (disposed || token !== generation) return;
          loading = null;
          mount(kind, entry === undefined ? null : entry.contextEvents, module);
          reconcile();
        },
        () => {
          if (disposed || token !== generation) return;
          loading = null;
          failures.set(kind, 'load-failed');
          reconcile();
        },
      );
  }

  /** 按最新输入与环境决定这块区域应处的状态。可重复调用，结果只取决于当前事实。 */
  function reconcile(): void {
    const current = input;
    if (disposed || current === null) return;
    const plan = planEffect(current.effect, current.performance, environment.reducedMotion());

    if (!current.active) {
      cancelLoading();
      stopLoop();
      const idle = mounted;
      if (idle !== null) {
        if (!plan.candidates.includes(idle.kind)) release();
        else if (!idle.lost) wipe(idle);
      }
      report(current, 'none', { reason: 'inactive' });
      return;
    }

    if (plan.still !== null) {
      cancelLoading();
      stopLoop();
      release();
      report(current, 'static', { reason: plan.still });
      return;
    }

    const capabilities = environment.capabilities();
    let target: EffectKind | null = null;
    let reason: EffectReason | null = null;
    let blamed: DrawnEffect | null = null;
    for (const candidate of plan.candidates) {
      if (candidate === 'css') {
        target = candidate;
        break;
      }
      const failure: EffectReason | null =
        failures.get(candidate) ?? (supported(candidate, capabilities) ? null : 'unsupported');
      if (failure === null) {
        target = candidate;
        break;
      }
      reason = failure;
      blamed = candidate;
    }

    if (target === null || target === 'css') {
      cancelLoading();
      stopLoop();
      release();
      report(current, target === null ? 'static' : 'css', { reason, blamed });
      return;
    }

    if (mounted !== null && mounted.kind !== target) release();
    const live = mounted;
    if (live === null) {
      stopLoop();
      if (loading !== target) beginLoad(target);
      report(current, 'static', { loading: target, reason, blamed });
      return;
    }

    cancelLoading();
    if (live.lost) {
      stopLoop();
      report(current, 'static', { reason: 'context-lost', blamed: target });
      return;
    }

    const quality = qualityFor(current.performance, qualityStep);
    const viewport = fit(environment.measure(), quality.pixelRatioCap);
    const reduced = qualityStep > 0;
    if (!environment.visible() || viewport.width <= 0 || viewport.height <= 0) {
      stopLoop();
      report(current, target, { paused: true, reduced, reason, blamed });
      return;
    }

    let applied = true;
    try {
      if (!sameViewport(live.viewport, viewport)) {
        live.renderer.resize(viewport);
        live.viewport = viewport;
      }
      if (!sameColors(live.colors, current.colors)) {
        live.renderer.recolor(current.colors);
        live.colors = current.colors;
      }
    } catch {
      applied = false;
    }
    if (!applied) {
      fail(target, 'draw-failed');
      reconcile();
      return;
    }

    frameGapMs = quality.frameGapMs;
    adaptive = quality.adaptive;
    startLoop();
    report(current, target, { reduced, reason, blamed });
  }

  /** 实测偏慢时先降分辨率和帧率，仍然偏慢才停用这种绘制方式。 */
  function degrade(kind: DrawnEffect): void {
    if (qualityStep === 0) {
      qualityStep = 1;
      meter.reset();
    } else {
      fail(kind, 'slow');
    }
    reconcile();
  }

  function tick(timeMs: number): void {
    frame = null;
    const target = mounted;
    if (!looping || target === null || target.lost) {
      looping = false;
      return;
    }
    const interval = lastTick === null ? null : timeMs - lastTick;
    lastTick = timeMs;

    let cost: number | null = null;
    let broken = false;
    if (lastDraw === null || timeMs - lastDraw >= frameGapMs - FRAME_SLACK_MS) {
      const started = environment.now();
      try {
        target.renderer.draw(timeMs);
        cost = environment.now() - started;
        lastDraw = timeMs;
      } catch {
        broken = true;
      }
    }

    if (broken) {
      fail(target.kind, 'draw-failed');
      reconcile();
    } else if (adaptive && meter.sample(interval, cost) === 'slow') {
      degrade(target.kind);
    }
    scheduleNext();
  }

  /** 帧回调里可能已经停帧或换了目标，是否续帧只看此刻的状态。 */
  function scheduleNext(): void {
    if (looping && frame === null) frame = environment.requestFrame(tick);
  }

  function update(next: EffectInput): void {
    if (disposed) return;
    const key = `${next.effect}/${next.performance}`;
    if (key !== selection) {
      // 用户改选是唯一会清除失败记录的入口。
      selection = key;
      failures.clear();
      qualityStep = 0;
      meter.reset();
      if (mounted !== null && mounted.lost) release();
    }
    input = next;
    reconcile();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    generation += 1;
    loading = null;
    stopLoop();
    release();
    unwatch();
  }

  const unwatch = environment.watch(() => {
    reconcile();
  });

  return { update, dispose };
}
