/**
 * 外观模块的视觉单元测试。
 *
 * 运行：在 gui/ 下执行 `node --test tests/visual.test.ts`（Node 需支持类型剥离）。
 * 只导入 appearance 中不含 JSX 与样式的 .ts 模块。绘制环境全部用假对象注入，不需要浏览器。
 * 第一部分是内置效果的降级反例，先于实现写下。其后依次核对真实绘制、清单与导入边界、主题与布局、偏好与文案。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import type {
  Draw2D,
  DrawGl,
  DrawnEffect,
  EffectCanvas,
  EffectCapabilities,
  EffectColors,
  EffectModule,
  EffectRenderer,
  EffectSurface,
  EffectViewport,
} from '../src/appearance/effects/contract.ts';
import { describeEffect } from '../src/appearance/effects/describe.ts';
import { createEffectHost } from '../src/appearance/effects/host.ts';
import type { EffectHost, EffectInput, EffectStatus, HostEnvironment } from '../src/appearance/effects/host.ts';
import { builtinEffects } from '../src/appearance/effects/manifest.ts';
import { createFrameMeter } from '../src/appearance/effects/meter.ts';
import { planEffect, qualityFor } from '../src/appearance/effects/plan.ts';
import {
  publishEffectStatus,
  readEffectStatus,
  retractEffectStatus,
  subscribeEffectStatus,
} from '../src/appearance/effects/status.ts';
import {
  appearanceLabels,
  appearanceTestIds,
  backgroundOptions,
  effectOptions,
  layoutOptions,
  optionTestId,
  paletteLabel,
  paletteOptions,
  performanceOptions,
  shellOptions,
  themeOptions,
  viewLabel,
} from '../src/appearance/options.ts';
import { effectHex, effectPalette, hexToRgb } from '../src/appearance/themes/palette.ts';
import { backgrounds, densities, idPattern, palettes, shells, skins } from '../src/appearance/registry.ts';
import {
  backgroundNames,
  defaultAppearance,
  effectChoices,
  layoutNames,
  normalizeAppearance,
  paletteNames,
  performanceChoices,
  sameAppearance,
  shellNames,
  themeNames,
} from '../src/appearance/types.ts';

// ---------------------------------------------------------------------------
// 假环境
// ---------------------------------------------------------------------------

type Listener = (event: Event) => void;

interface FakeContexts {
  draw2d: Draw2D | null;
  gl: DrawGl | null;
}

class FakeCanvas implements EffectCanvas {
  width = 300;
  height = 150;
  attached = true;
  readonly requested: string[] = [];
  readonly listeners = new Map<string, Set<Listener>>();
  readonly contexts: FakeContexts;

  constructor(contexts: FakeContexts) {
    this.contexts = contexts;
  }

  getContext(kind: '2d'): Draw2D | null;
  getContext(kind: 'webgl'): DrawGl | null;
  getContext(kind: '2d' | 'webgl'): Draw2D | DrawGl | null {
    this.requested.push(kind);
    return kind === '2d' ? this.contexts.draw2d : this.contexts.gl;
  }

  addEventListener(type: string, listener: Listener): void {
    const bucket = this.listeners.get(type) ?? new Set<Listener>();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  remove(): void {
    this.attached = false;
  }

  emit(type: string): Event {
    const event = new Event(type, { cancelable: true });
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }

  listenerCount(): number {
    let total = 0;
    for (const bucket of this.listeners.values()) total += bucket.size;
    return total;
  }
}

class FakeEnvironment implements HostEnvironment {
  time = 0;
  hidden = false;
  reduced = false;
  size: EffectViewport = { width: 44, height: 20, pixelRatio: 2 };
  support: EffectCapabilities = { canvas2d: true, webgl: true };
  readonly contexts: FakeContexts = { draw2d: null, gl: null };
  readonly canvases: FakeCanvas[] = [];
  readonly watchers = new Set<() => void>();
  readonly frames = new Map<number, (timeMs: number) => void>();
  nextFrame = 1;

  now(): number {
    return this.time;
  }

  requestFrame(callback: (timeMs: number) => void): number {
    const handle = this.nextFrame;
    this.nextFrame += 1;
    this.frames.set(handle, callback);
    return handle;
  }

  cancelFrame(handle: number): void {
    this.frames.delete(handle);
  }

  capabilities(): EffectCapabilities {
    return this.support;
  }

  measure(): EffectViewport {
    return this.size;
  }

  visible(): boolean {
    return !this.hidden;
  }

  reducedMotion(): boolean {
    return this.reduced;
  }

  createCanvas(): EffectCanvas {
    const canvas = new FakeCanvas(this.contexts);
    this.canvases.push(canvas);
    return canvas;
  }

  watch(onChange: () => void): () => void {
    this.watchers.add(onChange);
    return () => {
      this.watchers.delete(onChange);
    };
  }

  get pendingFrames(): number {
    return this.frames.size;
  }

  get attachedCanvases(): FakeCanvas[] {
    return this.canvases.filter((canvas) => canvas.attached);
  }

  /** 推进时间并执行已排队的帧。 */
  step(ms = 16): void {
    this.time += ms;
    const due = [...this.frames.values()];
    this.frames.clear();
    for (const callback of due) callback(this.time);
  }

  /** 模拟可见性、尺寸或系统偏好变化的通知。 */
  change(): void {
    for (const watcher of [...this.watchers]) watcher();
  }
}

interface FakeModule extends EffectModule {
  readonly log: string[];
  readonly surfaces: EffectSurface[];
  failCreate: boolean;
  failDraw: boolean;
  failRestore: boolean;
  onDraw: (() => void) | null;
}

function fakeModule(name: string): FakeModule {
  const log: string[] = [];
  const surfaces: EffectSurface[] = [];
  const module: FakeModule = {
    log,
    surfaces,
    failCreate: false,
    failDraw: false,
    failRestore: false,
    onDraw: null,
    create(surface: EffectSurface): EffectRenderer {
      if (module.failCreate) throw new Error(`${name} 初始化失败`);
      surfaces.push(surface);
      log.push('create');
      return {
        resize(viewport: EffectViewport): void {
          log.push(`resize:${viewport.width}x${viewport.height}@${viewport.pixelRatio}`);
        },
        recolor(): void {
          log.push('recolor');
        },
        draw(timeMs: number): void {
          if (module.failDraw) throw new Error(`${name} 绘制异常`);
          if (module.onDraw !== null) module.onDraw();
          log.push(`draw:${timeMs}`);
        },
        clear(): void {
          log.push('clear');
        },
        restore(): void {
          if (module.failRestore) throw new Error(`${name} 恢复失败`);
          log.push('restore');
        },
        dispose(): void {
          log.push('dispose');
        },
      };
    },
  };
  return module;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

type Loaders = Partial<Record<DrawnEffect, () => Promise<EffectModule>>>;

interface Rig {
  readonly environment: FakeEnvironment;
  readonly host: EffectHost;
  readonly statuses: EffectStatus[];
  readonly loads: DrawnEffect[];
  latest(): EffectStatus;
}

/** 用内置清单搭一个宿主，按需替换装载入口并记录每次装载。 */
function rig(loaders: Loaders = {}): Rig {
  const environment = new FakeEnvironment();
  const statuses: EffectStatus[] = [];
  const loads: DrawnEffect[] = [];
  const manifest = builtinEffects.map((entry) => {
    const id = entry.id;
    const original = entry.load;
    if (id === 'css' || original === null) return entry;
    const replacement = loaders[id];
    return {
      ...entry,
      load: (): Promise<EffectModule> => {
        loads.push(id);
        return replacement === undefined ? original() : replacement();
      },
    };
  });
  const host = createEffectHost({
    environment,
    manifest,
    onStatus: (status) => {
      statuses.push(status);
    },
  });
  return {
    environment,
    host,
    statuses,
    loads,
    latest: () => must(statuses[statuses.length - 1], '状态上报'),
  };
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`缺少${what}`);
  return value;
}

const colors: EffectColors = { accent: [0.19, 0.41, 0.91], glow: [0.13, 0.67, 0.47] };
const otherColors: EffectColors = { accent: [0.48, 0.64, 1], glow: [0.21, 0.75, 0.55] };

function input(patch: Partial<EffectInput> = {}): EffectInput {
  return { active: true, effect: 'css', performance: 'high', colors, ...patch };
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function count(module: FakeModule, prefix: string): number {
  return module.log.filter((line) => line.startsWith(prefix)).length;
}

// ---------------------------------------------------------------------------
// 一、内置效果降级反例
// ---------------------------------------------------------------------------

test('反例：纯 CSS 选择不得装载绘制模块、创建画布或排帧', async () => {
  const { environment, host, loads, latest } = rig();
  host.update(input({ effect: 'css' }));
  await settle();
  assert.deepEqual(loads, []);
  assert.equal(environment.canvases.length, 0);
  assert.equal(environment.pendingFrames, 0);
  assert.deepEqual(latest(), {
    requested: 'css',
    actual: 'css',
    loading: null,
    paused: false,
    reduced: false,
    reason: null,
    blamed: null,
  });
  host.dispose();
});

test('反例：未激活时不装载、不绘制', async () => {
  const module = fakeModule('webgl');
  const { environment, host, loads, latest } = rig({ webgl: () => Promise.resolve(module) });
  host.update(input({ effect: 'webgl', active: false }));
  await settle();
  assert.deepEqual(loads, []);
  assert.deepEqual(module.log, []);
  assert.equal(environment.canvases.length, 0);
  assert.equal(environment.pendingFrames, 0);
  assert.equal(latest().actual, 'none');
  assert.equal(latest().reason, 'inactive');
  host.dispose();
});

test('反例：WebGL 上下文不可用时只降级为静态，保留选择且不反复重试', async () => {
  const webgl = await import('../src/appearance/effects/webgl.ts');
  const { environment, host, loads, latest } = rig({ webgl: () => Promise.resolve(webgl) });
  environment.contexts.gl = null;
  host.update(input({ effect: 'webgl' }));
  await settle();

  const status = latest();
  assert.equal(status.requested, 'webgl', '用户的选择必须保留');
  assert.equal(status.actual, 'static');
  assert.equal(status.reason, 'init-failed');
  assert.equal(status.blamed, 'webgl');
  assert.deepEqual(must(environment.canvases[0], '画布').requested, ['webgl']);
  assert.equal(environment.attachedCanvases.length, 0, '失败的画布必须移除');
  assert.equal(environment.pendingFrames, 0);

  host.update(input({ effect: 'webgl' }));
  host.update(input({ effect: 'webgl', colors: otherColors }));
  environment.change();
  environment.step();
  await settle();
  assert.deepEqual(loads, ['webgl'], '同一选择下不得重试');
  assert.equal(environment.canvases.length, 1);

  host.update(input({ effect: 'css' }));
  host.update(input({ effect: 'webgl' }));
  await settle();
  assert.deepEqual(loads, ['webgl', 'webgl'], '用户重选后只再尝试一次');
  assert.equal(latest().actual, 'static');
  host.dispose();
});

test('反例：Canvas 2D 上下文不可用时静态回退', async () => {
  const canvas2d = await import('../src/appearance/effects/canvas2d.ts');
  const { environment, host, latest } = rig({ canvas: () => Promise.resolve(canvas2d) });
  environment.contexts.draw2d = null;
  host.update(input({ effect: 'canvas' }));
  await settle();
  assert.equal(latest().requested, 'canvas');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'init-failed');
  assert.equal(latest().blamed, 'canvas');
  assert.equal(environment.attachedCanvases.length, 0);
  assert.equal(environment.pendingFrames, 0);
  host.dispose();
});

test('反例：模块装载失败时静态回退且不重复装载', async () => {
  const { environment, host, loads, latest } = rig({
    canvas: () => Promise.reject(new Error('分块加载失败')),
  });
  host.update(input({ effect: 'canvas' }));
  await settle();
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'load-failed');
  assert.equal(latest().blamed, 'canvas');
  assert.equal(environment.canvases.length, 0);

  host.update(input({ effect: 'canvas' }));
  environment.change();
  await settle();
  assert.deepEqual(loads, ['canvas']);
  host.dispose();
});

test('反例：图形上下文丢失后停止绘制，收到恢复事件才继续', async () => {
  const module = fakeModule('webgl');
  const { environment, host, latest } = rig({ webgl: () => Promise.resolve(module) });
  host.update(input({ effect: 'webgl' }));
  await settle();
  environment.step();
  assert.equal(latest().actual, 'webgl');
  assert.equal(count(module, 'draw:'), 1);

  const canvas = must(environment.canvases[0], '画布');
  const lost = canvas.emit('webglcontextlost');
  assert.equal(lost.defaultPrevented, true, '不阻止默认行为就等不到恢复事件');
  assert.equal(latest().requested, 'webgl');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'context-lost');
  assert.equal(environment.pendingFrames, 0, '丢失后不得继续排帧');

  environment.step();
  environment.change();
  host.update(input({ effect: 'webgl' }));
  await settle();
  assert.equal(count(module, 'draw:'), 1, '丢失期间不得绘制');
  assert.equal(count(module, 'create'), 1, '没有恢复事件时不得自行重建');
  assert.equal(environment.canvases.length, 1);
  assert.equal(latest().actual, 'static');

  canvas.emit('webglcontextrestored');
  assert.equal(count(module, 'restore'), 1);
  assert.equal(latest().actual, 'webgl');
  assert.equal(latest().reason, null);
  environment.step();
  assert.equal(count(module, 'draw:'), 2);
  host.dispose();
});

test('反例：恢复事件后重建失败则释放并保持静态', async () => {
  const module = fakeModule('webgl');
  const { environment, host, latest } = rig({ webgl: () => Promise.resolve(module) });
  host.update(input({ effect: 'webgl' }));
  await settle();
  const canvas = must(environment.canvases[0], '画布');
  canvas.emit('webglcontextlost');
  module.failRestore = true;
  canvas.emit('webglcontextrestored');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'init-failed');
  assert.equal(count(module, 'dispose'), 1);
  assert.equal(canvas.attached, false);
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(environment.pendingFrames, 0);
  host.dispose();
});

test('反例：绘制抛出异常后释放资源并回退', async () => {
  const module = fakeModule('canvas');
  const { environment, host, loads, latest } = rig({ canvas: () => Promise.resolve(module) });
  host.update(input({ effect: 'canvas' }));
  await settle();
  environment.step();
  assert.equal(count(module, 'draw:'), 1);

  module.failDraw = true;
  environment.step();
  assert.equal(latest().requested, 'canvas');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'draw-failed');
  assert.equal(latest().blamed, 'canvas');
  assert.equal(count(module, 'dispose'), 1);
  const canvas = must(environment.canvases[0], '画布');
  assert.equal(canvas.attached, false);
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(environment.pendingFrames, 0);

  environment.step();
  environment.change();
  await settle();
  assert.deepEqual(loads, ['canvas'], '绘制失败后不得自动重试');
  host.dispose();
});

test('反例：迟到的装载结果不能覆盖较新的选择', async () => {
  const slow = deferred<EffectModule>();
  const canvasModule = fakeModule('canvas');
  const webglModule = fakeModule('webgl');
  const { environment, host, latest } = rig({
    canvas: () => slow.promise,
    webgl: () => Promise.resolve(webglModule),
  });
  host.update(input({ effect: 'canvas' }));
  await settle();
  assert.equal(latest().actual, 'static', '装载期间先显示静态');
  assert.equal(latest().loading, 'canvas');

  host.update(input({ effect: 'webgl' }));
  await settle();
  assert.equal(latest().actual, 'webgl');

  slow.resolve(canvasModule);
  await settle();
  assert.deepEqual(canvasModule.log, [], '迟到的模块不得创建绘制实例');
  assert.equal(environment.attachedCanvases.length, 1);
  assert.equal(latest().requested, 'webgl');
  assert.equal(latest().actual, 'webgl');
  host.dispose();
});

test('反例：快速来回切换只保留最新一次装载的实例', async () => {
  const pending: Deferred<EffectModule>[] = [];
  const module = fakeModule('canvas');
  const { environment, host, latest } = rig({
    canvas: () => {
      const next = deferred<EffectModule>();
      pending.push(next);
      return next.promise;
    },
  });
  host.update(input({ effect: 'canvas' }));
  await settle();
  host.update(input({ effect: 'css' }));
  host.update(input({ effect: 'canvas' }));
  await settle();
  assert.equal(pending.length, 2);

  must(pending[1], '第二次装载').resolve(module);
  must(pending[0], '第一次装载').resolve(module);
  await settle();
  assert.equal(count(module, 'create'), 1);
  assert.equal(environment.attachedCanvases.length, 1);
  assert.equal(latest().actual, 'canvas');
  host.dispose();
});

test('反例：装载途中改回纯 CSS 或销毁宿主，迟到模块不得创建实例', async () => {
  const module = fakeModule('webgl');

  const first = deferred<EffectModule>();
  const a = rig({ webgl: () => first.promise });
  a.host.update(input({ effect: 'webgl' }));
  await settle();
  a.host.update(input({ effect: 'css' }));
  first.resolve(module);
  await settle();
  assert.deepEqual(module.log, []);
  assert.equal(a.environment.canvases.length, 0);
  assert.equal(a.latest().actual, 'css');
  a.host.dispose();

  const second = deferred<EffectModule>();
  const b = rig({ canvas: () => second.promise });
  b.host.update(input({ effect: 'canvas' }));
  await settle();
  const seen = b.statuses.length;
  b.host.dispose();
  second.resolve(module);
  await settle();
  assert.deepEqual(module.log, []);
  assert.equal(b.environment.canvases.length, 0);
  assert.equal(b.statuses.length, seen, '销毁后不得再上报状态');
});

test('反例：窗口隐藏时停止排帧，恢复后按最新状态绘制', async () => {
  const module = fakeModule('canvas');
  const { environment, host, latest } = rig({ canvas: () => Promise.resolve(module) });
  host.update(input({ effect: 'canvas' }));
  await settle();
  environment.step();
  assert.equal(count(module, 'draw:'), 1);

  environment.hidden = true;
  environment.change();
  assert.equal(environment.pendingFrames, 0);
  assert.equal(latest().actual, 'canvas');
  assert.equal(latest().paused, true);
  environment.step(1000);
  assert.equal(count(module, 'draw:'), 1, '隐藏期间不得绘制');

  host.update(input({ effect: 'canvas', colors: otherColors }));
  environment.size = { width: 36, height: 16, pixelRatio: 2 };
  assert.equal(environment.pendingFrames, 0);

  environment.hidden = false;
  environment.change();
  assert.equal(latest().paused, false);
  assert.equal(environment.pendingFrames, 1);
  environment.step();
  assert.ok(module.log.includes('recolor'), '恢复时使用最新颜色');
  assert.ok(module.log.includes('resize:36x16@2'), '恢复时使用最新尺寸');
  assert.equal(module.log[module.log.length - 1], `draw:${environment.time}`);
  host.dispose();
});

test('反例：系统减少动态效果或节能偏好下不创建上下文', async () => {
  const module = fakeModule('webgl');
  const { environment, host, loads, latest } = rig({ webgl: () => Promise.resolve(module) });
  environment.reduced = true;
  host.update(input({ effect: 'webgl' }));
  await settle();
  assert.deepEqual(loads, []);
  assert.equal(environment.canvases.length, 0);
  assert.equal(latest().requested, 'webgl');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'reduced-motion');

  environment.reduced = false;
  environment.change();
  await settle();
  environment.step();
  assert.equal(latest().actual, 'webgl');
  assert.equal(count(module, 'draw:'), 1);

  environment.reduced = true;
  environment.change();
  assert.equal(latest().actual, 'static');
  assert.equal(count(module, 'dispose'), 1, '运行中开启减少动态效果要释放上下文');
  assert.equal(environment.attachedCanvases.length, 0);
  assert.equal(environment.pendingFrames, 0);

  environment.reduced = false;
  host.update(input({ effect: 'webgl', performance: 'eco' }));
  await settle();
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'eco');
  assert.deepEqual(loads, ['webgl'], '节能偏好不装载绘制模块');
  assert.equal(environment.attachedCanvases.length, 0);
  host.dispose();
});

test('反例：停止执行后清空并停帧，再次执行复用同一实例', async () => {
  const module = fakeModule('canvas');
  const { environment, host, loads, latest } = rig({ canvas: () => Promise.resolve(module) });
  host.update(input({ effect: 'canvas' }));
  await settle();
  environment.step();
  assert.equal(count(module, 'draw:'), 1);

  host.update(input({ effect: 'canvas', active: false }));
  assert.equal(environment.pendingFrames, 0);
  assert.equal(latest().actual, 'none');
  assert.equal(module.log[module.log.length - 1], 'clear');
  environment.step();
  environment.step();
  assert.equal(count(module, 'draw:'), 1);

  host.update(input({ effect: 'canvas' }));
  assert.equal(latest().actual, 'canvas');
  assert.equal(environment.pendingFrames, 1);
  environment.step();
  assert.equal(count(module, 'draw:'), 2);
  assert.equal(count(module, 'create'), 1);
  assert.deepEqual(loads, ['canvas']);
  host.dispose();
});

test('反例：销毁后释放监听、动画、观察和画布', async () => {
  const module = fakeModule('webgl');
  const { environment, host, statuses } = rig({ webgl: () => Promise.resolve(module) });
  host.update(input({ effect: 'webgl' }));
  await settle();
  environment.step();
  const canvas = must(environment.canvases[0], '画布');
  assert.equal(canvas.listenerCount(), 2);
  assert.equal(environment.watchers.size, 1);
  assert.equal(environment.pendingFrames, 1);

  host.dispose();
  assert.equal(count(module, 'dispose'), 1);
  assert.equal(canvas.attached, false);
  assert.equal(canvas.listenerCount(), 0);
  assert.equal(environment.watchers.size, 0);
  assert.equal(environment.pendingFrames, 0);

  const seen = statuses.length;
  host.update(input({ effect: 'canvas' }));
  host.dispose();
  await settle();
  assert.equal(statuses.length, seen);
  assert.equal(environment.canvases.length, 1);
  assert.equal(count(module, 'dispose'), 1);
});

test('反例：自动选择逐项降级，最终落到纯 CSS，不支持的方式不装载', async () => {
  const webglModule = fakeModule('webgl');
  webglModule.failCreate = true;
  const canvasModule = fakeModule('canvas');
  const { environment, host, loads, latest } = rig({
    webgl: () => Promise.resolve(webglModule),
    canvas: () => Promise.resolve(canvasModule),
  });
  host.update(input({ effect: 'auto', performance: 'high' }));
  await settle();
  assert.deepEqual(loads, ['webgl', 'canvas']);
  assert.equal(latest().requested, 'auto');
  assert.equal(latest().actual, 'canvas');
  assert.equal(latest().reason, 'init-failed');
  assert.equal(latest().blamed, 'webgl');
  assert.equal(environment.attachedCanvases.length, 1);

  environment.step();
  canvasModule.failDraw = true;
  environment.step();
  await settle();
  assert.equal(latest().actual, 'css');
  assert.equal(latest().reason, 'draw-failed');
  assert.equal(latest().blamed, 'canvas');
  assert.equal(environment.attachedCanvases.length, 0);
  assert.equal(environment.pendingFrames, 0);
  assert.deepEqual(loads, ['webgl', 'canvas']);
  host.dispose();

  const other = rig({
    webgl: () => Promise.resolve(fakeModule('webgl')),
    canvas: () => Promise.resolve(fakeModule('canvas')),
  });
  other.environment.support = { canvas2d: true, webgl: false };
  other.host.update(input({ effect: 'auto', performance: 'high' }));
  await settle();
  assert.deepEqual(other.loads, ['canvas']);
  assert.equal(other.latest().actual, 'canvas');
  assert.equal(other.latest().reason, 'unsupported');
  assert.equal(other.latest().blamed, 'webgl');

  other.host.update(input({ effect: 'webgl', performance: 'high' }));
  await settle();
  assert.deepEqual(other.loads, ['canvas']);
  assert.equal(other.latest().actual, 'static');
  assert.equal(other.latest().reason, 'unsupported');
  assert.equal(other.environment.attachedCanvases.length, 0);
  other.host.dispose();
});

test('反例：自动性能在持续超时后先降精度，再停用该绘制方式', async () => {
  const smooth = fakeModule('canvas');
  const calm = rig({ canvas: () => Promise.resolve(smooth) });
  calm.host.update(input({ effect: 'canvas', performance: 'auto' }));
  await settle();
  for (let index = 0; index < 200; index += 1) calm.environment.step();
  assert.equal(calm.latest().actual, 'canvas');
  assert.equal(calm.latest().reduced, false, '流畅时不降级');
  calm.host.dispose();

  const module = fakeModule('canvas');
  const { environment, host, latest } = rig({ canvas: () => Promise.resolve(module) });
  module.onDraw = () => {
    environment.time += 9;
  };
  host.update(input({ effect: 'canvas', performance: 'auto' }));
  await settle();
  for (let index = 0; index < 200 && !latest().reduced; index += 1) environment.step();
  assert.equal(latest().actual, 'canvas');
  assert.equal(latest().reduced, true);
  assert.ok(module.log.includes('resize:44x20@1'), '先降低绘制分辨率');

  for (let index = 0; index < 400 && latest().actual === 'canvas'; index += 1) environment.step();
  assert.equal(latest().requested, 'canvas');
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'slow');
  assert.equal(latest().blamed, 'canvas');
  assert.equal(count(module, 'dispose'), 1);
  assert.equal(environment.pendingFrames, 0);
  host.dispose();
});

test('反例：Canvas 2D 上下文丢失时不得阻止默认行为，否则浏览器不再恢复', async () => {
  const module = fakeModule('canvas');
  const { environment, host, latest } = rig({ canvas: () => Promise.resolve(module) });
  host.update(input({ effect: 'canvas' }));
  await settle();
  const canvas = must(environment.canvases[0], '画布');
  const lost = canvas.emit('contextlost');
  assert.equal(lost.defaultPrevented, false);
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'context-lost');
  assert.equal(environment.pendingFrames, 0);

  canvas.emit('contextrestored');
  assert.equal(latest().actual, 'canvas');
  assert.equal(environment.pendingFrames, 1);
  host.dispose();
});

test('反例：区域没有尺寸时不绘制，量到尺寸后才开始，像素比例封顶', async () => {
  const module = fakeModule('canvas');
  const { environment, host, latest } = rig({ canvas: () => Promise.resolve(module) });
  environment.size = { width: 0, height: 0, pixelRatio: 2 };
  host.update(input({ effect: 'canvas' }));
  await settle();
  assert.equal(latest().actual, 'canvas');
  assert.equal(latest().paused, true);
  assert.equal(environment.pendingFrames, 0);

  environment.size = { width: 44, height: 20, pixelRatio: 3 };
  environment.change();
  assert.equal(latest().paused, false);
  assert.ok(module.log.includes('resize:44x20@2'), '高画质的像素比例上限是 2');
  environment.step();
  assert.equal(count(module, 'draw:'), 1);
  host.dispose();
});

// ---------------------------------------------------------------------------
// 二、真实绘制模块
// ---------------------------------------------------------------------------

type Answers = Record<string, (...args: unknown[]) => unknown>;

/**
 * 记录调用的假上下文。全大写的成员当作常量，被赋过值的成员原样返回，其余成员当作方法。
 * 方法的返回值由 answers 提供，未提供时返回 undefined。
 */
function recordingContext(calls: unknown[][], answers: Answers = {}): unknown {
  const fields = new Map<string, unknown>();
  const constants = new Map<string, number>();
  return new Proxy(
    {},
    {
      get(_target, key): unknown {
        if (typeof key !== 'string') return undefined;
        if (/^[A-Z][A-Z0-9_]*$/.test(key)) {
          const known = constants.get(key);
          if (known !== undefined) return known;
          const value = 0x1000 + constants.size;
          constants.set(key, value);
          return value;
        }
        if (fields.has(key)) return fields.get(key);
        return (...args: unknown[]): unknown => {
          calls.push([key, ...args]);
          const answer = answers[key];
          return answer === undefined ? undefined : answer(...args);
        };
      },
      set(_target, key, value): boolean {
        if (typeof key === 'string') {
          fields.set(key, value);
          calls.push([`set:${key}`, value]);
        }
        return true;
      },
    },
  );
}

function fakeGl(calls: unknown[][], overrides: Answers = {}): { gl: DrawGl; lost(): number } {
  let lost = 0;
  const gl = recordingContext(calls, {
    createShader: () => ({}),
    createProgram: () => ({}),
    createBuffer: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getAttribLocation: () => 0,
    getUniformLocation: (_program, name) => ({ name }),
    getExtension: () => ({
      loseContext: () => {
        lost += 1;
      },
    }),
    ...overrides,
  }) as DrawGl;
  return { gl, lost: () => lost };
}

function named(calls: unknown[][], name: string): unknown[][] {
  return calls.filter((call) => call[0] === name);
}

const viewport: EffectViewport = { width: 44, height: 20, pixelRatio: 2 };

test('Canvas 2D 波形：动画随时间可辨，同一时刻结果一致，尺寸与颜色跟随输入', async () => {
  const { create } = await import('../src/appearance/effects/canvas2d.ts');
  const calls: unknown[][] = [];
  const canvas = new FakeCanvas({ draw2d: recordingContext(calls) as Draw2D, gl: null });
  const renderer = create({ canvas, viewport, colors });
  assert.deepEqual(canvas.requested, ['2d']);
  assert.equal(canvas.width, 88);
  assert.equal(canvas.height, 40);

  const frame = (timeMs: number): unknown[][] => {
    calls.length = 0;
    renderer.draw(timeMs);
    return calls.map((call) => [...call]);
  };
  const heights = (recorded: unknown[][]): number[] =>
    named(recorded, 'lineTo').map((call) => Number(call[2]));

  const first = frame(1000);
  const next = frame(1100);
  const again = frame(1100);
  assert.deepEqual(next, again, '同一时刻重复绘制必须一致');
  assert.equal(must(first[0], '首个调用')[0], 'clearRect', '每帧先清空');

  const before = heights(first);
  const after = heights(next);
  assert.equal(before.length, after.length);
  assert.ok(before.length >= 24, '波形要有足够的采样点');
  let shift = 0;
  before.forEach((y, index) => {
    shift = Math.max(shift, Math.abs(y - (after[index] ?? y)));
  });
  assert.ok(shift >= 2, `100 毫秒内波形至少移动 2 个画布像素，实际 ${shift}`);

  for (const call of named(next, 'lineTo')) {
    const x = Number(call[1]);
    const y = Number(call[2]);
    assert.ok(x >= 0 && x <= 88 && y >= 0 && y <= 40, '波形不得画出画布');
  }
  assert.equal(named(next, 'arc').length, 1, '主波上有一颗光点');
  assert.ok(
    next.some((call) => call[0] === 'set:strokeStyle' && call[1] === 'rgb(48, 105, 232)'),
    '主波使用主题强调色',
  );

  renderer.recolor(otherColors);
  assert.ok(
    frame(1200).some((call) => call[0] === 'set:strokeStyle' && call[1] === 'rgb(122, 163, 255)'),
    '换主题后下一帧使用新颜色',
  );

  renderer.resize({ width: 36, height: 16, pixelRatio: 1 });
  assert.equal(canvas.width, 36);
  assert.equal(canvas.height, 16);
  calls.length = 0;
  renderer.clear();
  assert.deepEqual(calls, [['clearRect', 0, 0, 36, 16]]);

  renderer.dispose();
  assert.equal(canvas.width, 1);
  assert.equal(canvas.height, 1);
});

test('WebGL 光球：每帧推进时间并绘制，时间回绕，释放时归还缓冲、程序与上下文', async () => {
  const { create } = await import('../src/appearance/effects/webgl.ts');
  const calls: unknown[][] = [];
  const { gl, lost } = fakeGl(calls);
  const canvas = new FakeCanvas({ draw2d: null, gl });
  const renderer = create({ canvas, viewport, colors });
  assert.deepEqual(canvas.requested, ['webgl']);
  assert.equal(canvas.width, 88);
  assert.equal(canvas.height, 40);
  assert.equal(named(calls, 'compileShader').length, 2);
  assert.equal(named(calls, 'linkProgram').length, 1);
  assert.equal(named(calls, 'createBuffer').length, 1);

  const timeAt = (timeMs: number): number => {
    calls.length = 0;
    renderer.draw(timeMs);
    return Number(must(named(calls, 'uniform1f')[0], '时间参数')[2]);
  };
  const before = timeAt(1000);
  const after = timeAt(1100);
  assert.ok(Math.abs(after - before - 0.1) < 1e-9, '时间参数随帧推进');
  assert.equal(named(calls, 'drawArrays').length, 1);
  assert.deepEqual(must(named(calls, 'uniform2f')[0], '尺寸参数').slice(2), [88, 40]);
  assert.deepEqual(
    named(calls, 'uniform3f').map((call) => call.slice(2)),
    [[...colors.accent], [...colors.glow]],
  );
  assert.ok(timeAt(24 * 3600 * 1000) < Math.PI * 10, '长时间运行后时间回绕，不损失精度');

  renderer.recolor(otherColors);
  renderer.resize({ width: 36, height: 16, pixelRatio: 1 });
  timeAt(0);
  assert.equal(canvas.width, 36);
  assert.deepEqual(must(named(calls, 'uniform2f')[0], '尺寸参数').slice(2), [36, 16]);
  assert.deepEqual(must(named(calls, 'uniform3f')[0], '颜色参数').slice(2), [...otherColors.accent]);

  calls.length = 0;
  renderer.restore();
  assert.equal(named(calls, 'compileShader').length, 2, '上下文恢复后重建着色器');
  timeAt(16);
  assert.equal(named(calls, 'drawArrays').length, 1);

  calls.length = 0;
  renderer.dispose();
  assert.equal(named(calls, 'deleteBuffer').length, 1);
  assert.equal(named(calls, 'deleteProgram').length, 1);
  assert.equal(lost(), 1, '释放时归还上下文');
  calls.length = 0;
  renderer.draw(2000);
  assert.deepEqual(calls, [], '释放后不再发出绘制调用');
});

test('反例：着色器编译失败时抛出、清理并归还上下文，宿主随即静态回退', async () => {
  const webgl = await import('../src/appearance/effects/webgl.ts');
  const calls: unknown[][] = [];
  const { gl, lost } = fakeGl(calls, { getShaderParameter: () => false });
  const canvas = new FakeCanvas({ draw2d: null, gl });
  assert.throws(() => webgl.create({ canvas, viewport, colors }));
  assert.equal(named(calls, 'deleteShader').length, 1);
  assert.equal(named(calls, 'drawArrays').length, 0);
  assert.equal(lost(), 1);

  const { environment, host, latest } = rig({ webgl: () => Promise.resolve(webgl) });
  environment.contexts.gl = fakeGl([], { getProgramParameter: () => false }).gl;
  host.update(input({ effect: 'webgl' }));
  await settle();
  assert.equal(latest().actual, 'static');
  assert.equal(latest().reason, 'init-failed');
  assert.equal(environment.attachedCanvases.length, 0);
  host.dispose();
});

// ---------------------------------------------------------------------------
// 三、清单与导入边界
// ---------------------------------------------------------------------------

const appearanceRoot = new URL('../src/appearance/', import.meta.url);

function read(relative: string): string {
  return readFileSync(new URL(relative, appearanceRoot), 'utf8');
}

/** 列出外观目录下的全部文件，路径相对该目录。 */
function listFiles(directory = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(new URL(directory, appearanceRoot), { withFileTypes: true })) {
    const path = `${directory}${entry.name}`;
    if (entry.isDirectory()) found.push(...listFiles(`${path}/`));
    else found.push(path);
  }
  return found.sort();
}

const files = listFiles();
const scripts = files.filter((path) => /\.tsx?$/.test(path));
const sheets = files.filter((path) => path.endsWith('.css'));

/** 去掉块注释和整行注释，避免说明文字干扰对代码的检查。 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

interface ImportEdge {
  readonly specifier: string;
  readonly dynamic: boolean;
}

/** 找出源码里的全部导入：静态导入、再导出、仅副作用导入和动态导入。 */
function importsOf(source: string): ImportEdge[] {
  const code = withoutComments(source);
  const edges: ImportEdge[] = [];
  for (const match of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    edges.push({ specifier: must(match[1], '导入路径'), dynamic: true });
  }
  for (const match of code.matchAll(/\b(?:from|import)\s+['"]([^'"]+)['"]/g)) {
    edges.push({ specifier: must(match[1], '导入路径'), dynamic: false });
  }
  return edges;
}

function entryOf(id: string): (typeof builtinEffects)[number] {
  return must(
    builtinEffects.find((entry) => entry.id === id),
    `清单条目 ${id}`,
  );
}

test('清单：三种内置实现标识唯一，各自声明位置、绘制方式、支持条件和静态回退', () => {
  assert.deepEqual(
    builtinEffects.map((entry) => entry.id),
    ['css', 'canvas', 'webgl'],
  );
  for (const entry of builtinEffects) {
    assert.ok(entry.slots.includes('status'));
    assert.equal(entry.fallback, 'static');
    assert.match(entry.label, /[一-鿿]/);
  }

  const css = entryOf('css');
  assert.equal(css.technique, 'css');
  assert.equal(css.load, null, '纯 CSS 没有装载入口');
  assert.equal(css.contextEvents, null);
  assert.equal(css.supported({ canvas2d: false, webgl: false }), true);

  const canvas = entryOf('canvas');
  assert.equal(canvas.technique, 'canvas-2d');
  assert.equal(typeof canvas.load, 'function');
  assert.equal(must(canvas.contextEvents, '上下文事件').cancelLostToRestore, false);
  assert.equal(canvas.supported({ canvas2d: false, webgl: true }), false);

  const webgl = entryOf('webgl');
  assert.equal(webgl.technique, 'webgl');
  assert.equal(typeof webgl.load, 'function');
  assert.equal(must(webgl.contextEvents, '上下文事件').cancelLostToRestore, true);
  assert.equal(webgl.supported({ canvas2d: true, webgl: false }), false);
});

test('清单：两个绘制模块各自按需装载并导出 create', async () => {
  for (const id of ['canvas', 'webgl']) {
    const load = must(entryOf(id).load, `${id} 的装载入口`);
    const module = await load();
    assert.equal(typeof module.create, 'function');
  }
});

test('边界：绘制模块只经清单动态导入，纯 CSS 路径不会带入绘制代码', () => {
  const drawn = /(?:^|\/)(?:canvas2d|webgl)\.ts$/;
  for (const path of scripts) {
    for (const edge of importsOf(read(path))) {
      if (!drawn.test(edge.specifier)) continue;
      assert.equal(edge.dynamic, true, `${path} 不得静态导入 ${edge.specifier}`);
      assert.equal(path, 'effects/manifest.ts', `只有清单可以装载 ${edge.specifier}`);
    }
  }
  const loads = importsOf(read('effects/manifest.ts'))
    .filter((edge) => edge.dynamic)
    .map((edge) => edge.specifier)
    .sort();
  assert.deepEqual(loads, ['./canvas2d.ts', './webgl.ts'], '两个模块分开装载');
});

test('边界：绘制实现只依赖绘制契约，不自行排帧或接触页面', () => {
  for (const path of ['effects/canvas2d.ts', 'effects/webgl.ts']) {
    const source = read(path);
    assert.deepEqual(
      importsOf(source).map((edge) => edge.specifier),
      ['./contract.ts'],
    );
    assert.match(source, /^import type \{/m, '契约只有类型，必须用类型导入');
    assert.doesNotMatch(
      withoutComments(source),
      /\b(?:window|document|requestAnimationFrame|addEventListener|setTimeout|setInterval)\b/,
      `${path} 不得自行排帧或接触页面`,
    );
  }
});

test('边界：外观模块只导入本目录与 React，路径带显式扩展名，不接触桌面接口', () => {
  for (const path of scripts) {
    const source = read(path);
    const location = new URL(path, appearanceRoot);
    for (const { specifier } of importsOf(source)) {
      if (!specifier.startsWith('.')) {
        assert.equal(specifier, 'react', `${path} 导入了 ${specifier}`);
        continue;
      }
      assert.match(specifier, /\.(?:ts|tsx|css)$/, `${path} 的导入 ${specifier} 缺少扩展名`);
      const target = new URL(specifier, location).href;
      assert.ok(target.startsWith(appearanceRoot.href), `${path} 越出外观目录：${specifier}`);
      assert.ok(
        files.includes(target.slice(appearanceRoot.href.length)),
        `${path} 导入的 ${specifier} 不存在`,
      );
    }
    assert.doesNotMatch(
      source,
      /window\.hubdek|\bipcRenderer\b|\brequire\s*\(/,
      `${path} 不得接触桌面接口`,
    );
  }
});

test('约束：不使用 any、ts-ignore、ts-nocheck，脚本不写内联样式', () => {
  assert.ok(scripts.length >= 12);
  for (const path of scripts) {
    const source = read(path);
    assert.doesNotMatch(source, /@ts-(?:ignore|nocheck|expect-error)/, path);
    assert.doesNotMatch(withoutComments(source), /\bany\b/, `${path} 出现 any`);
    // 页面的内容安全策略只允许同源样式表，外观一律走类名和数据属性。
    assert.doesNotMatch(source, /\bstyle=\{|\.style\./, `${path} 不得写内联样式`);
  }
});

test('公共入口：导出约定的名字，并按依赖顺序载入全部全局样式', () => {
  const entry = read('index.ts');
  assert.match(entry, /export \{ StatusEffect \} from '\.\/effects\/StatusEffect\.tsx';/);
  assert.match(entry, /export \{ AppearanceSettings \} from '\.\/AppearanceSettings\.tsx';/);
  assert.match(entry, /export \{[^}]*\bdefaultAppearance\b[^}]*\} from '\.\/types\.ts';/);
  assert.match(entry, /export type \{[^}]*\bAppearance\b[^}]*\} from '\.\/types\.ts';/);

  const loaded = importsOf(entry)
    .map((edge) => edge.specifier)
    .filter((specifier) => specifier.endsWith('.css'));
  assert.deepEqual(loaded, [
    './themes/light.css',
    './themes/dark.css',
    './themes/sand.css',
    './themes/palettes/mist.css',
    './themes/backgrounds.css',
    './views/base.css',
    './views/surfaces.css',
    './views/navigation.css',
    './views/directory.css',
    './views/chat.css',
    './views/panels.css',
    './layouts/density.css',
    './layouts/shell.css',
    './layouts/shells/classic.css',
    './layouts/shells/side-right.css',
    './layouts/shells/top-nav.css',
    './layouts/shells/collapsible.css',
  ]);
  const globalSheets = sheets
    .filter((path) => !path.endsWith('.module.css'))
    .map((path) => `./${path}`)
    .sort();
  assert.deepEqual([...loaded].sort(), globalSheets, '每个全局样式文件都要从入口载入');
  for (const skin of skins) {
    assert.ok(loaded.includes(`./themes/${skin.id}.css`), `登记的皮肤 ${skin.id} 要从入口载入`);
  }
  for (const shell of shells) {
    const index = loaded.indexOf(`./layouts/shells/${shell.id}.css`);
    assert.ok(index > loaded.indexOf('./layouts/shell.css'), `登记的骨架 ${shell.id} 要在共用结构之后载入`);
  }

  const effect = read('effects/StatusEffect.tsx');
  assert.match(effect, /active: boolean;/);
  assert.match(effect, /appearance: Appearance;/);
  assert.match(effect, /aria-hidden="true"/, '装饰对辅助技术隐藏');
  const settings = read('AppearanceSettings.tsx');
  assert.match(settings, /value: Appearance;/);
  assert.match(settings, /onChange: \(value: Appearance\) => void;/);
});

// ---------------------------------------------------------------------------
// 四、主题与布局
// ---------------------------------------------------------------------------

/** 读入样式并去掉注释。注释里会提到旧的元素 ID，不属于规则。 */
function sheet(path: string): string {
  return withoutComments(read(path));
}

function definedIn(source: string): string[] {
  return [...source.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => must(match[1], '变量名'));
}

function usedIn(source: string): string[] {
  return [...source.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((match) => must(match[1], '变量名'));
}

function valueOf(source: string, name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(source);
  return must(match === null ? null : match[1], `变量 ${name}`).trim();
}

/** 取出某个选择器之后的第一段声明块。 */
function blockAfter(source: string, selector: string): string {
  const start = source.indexOf(selector);
  assert.notEqual(start, -1, `缺少选择器 ${selector}`);
  const open = source.indexOf('{', start);
  const close = source.indexOf('}', open);
  return source.slice(open + 1, close);
}

// 原检查点名浅色与深色。改为对登记清单里的每套皮肤运行同样的检查，浅色与深色仍逐项覆盖，标准不变。
test('主题：登记的每套皮肤定义同一组语义变量，取值确有区别', () => {
  assert.deepEqual(themeNames.slice(0, 2), ['light', 'dark'], '官方的浅色与深色保留在清单中');
  assert.equal(themeNames[0], defaultAppearance.theme, '清单第一项是默认皮肤');
  assert.equal(new Set(themeNames).size, themeNames.length, '皮肤编号不得重复');
  const [first] = skins;
  const base = sheet(`themes/${first.id}.css`);
  const baseNames = definedIn(base).sort();
  assert.ok(baseNames.length >= 28);

  const required = [
    '--ink',
    '--muted',
    '--soft',
    '--paper',
    '--raised',
    '--pale',
    '--line',
    '--accent',
    '--accent-solid',
    '--on-accent',
    '--focus',
    '--hover',
    '--active',
    '--backdrop',
    '--shadow-dialog',
    '--warning',
    '--danger',
  ];
  for (const skin of skins) {
    assert.match(skin.id, idPattern);
    const source = sheet(`themes/${skin.id}.css`);
    const names = definedIn(source).sort();
    assert.deepEqual(names, baseNames, `${skin.id} 的变量必须与 ${first.id} 逐项对应`);
    assert.equal(new Set(names).size, names.length, `${skin.id} 内变量不得重复定义`);
    for (const name of required) assert.ok(names.includes(name), `${skin.id} 缺少 ${name}`);
    assert.match(source, new RegExp(`color-scheme:\\s*${skin.scheme};`));
    if (skin.id === first.id) {
      assert.match(source, new RegExp(`:root,\\s*body\\[data-theme='${skin.id}'\\]\\s*\\{`), '没有主题标记时用默认皮肤');
    } else {
      assert.match(source, new RegExp(`^\\s*body\\[data-theme='${skin.id}'\\]\\s*\\{`, 'm'), `${skin.id} 只由 body 上的标记启用`);
      assert.doesNotMatch(source, /:root/, `${skin.id} 不得覆盖默认皮肤`);
    }
  }
  for (const one of skins) {
    for (const two of skins) {
      if (one.id >= two.id) continue;
      const left = sheet(`themes/${one.id}.css`);
      const right = sheet(`themes/${two.id}.css`);
      assert.ok(baseNames.some((name) => valueOf(left, name) !== valueOf(right, name)), `${one.id} 与 ${two.id} 不得完全相同`);
      if (one.scheme === two.scheme) continue;
      for (const name of ['--paper', '--raised', '--ink', '--accent', '--line', '--warning', '--danger']) {
        assert.notEqual(valueOf(left, name), valueOf(right, name), `${name} 在 ${one.id} 与 ${two.id} 下应不同`);
      }
    }
  }
});

test('主题：交给绘制模块的颜色与样式变量一致', () => {
  for (const theme of themeNames) {
    const source = sheet(`themes/${theme}.css`);
    assert.equal(valueOf(source, '--accent'), effectHex[theme].accent);
    assert.equal(valueOf(source, '--green'), effectHex[theme].glow);
    assert.deepEqual(effectPalette[theme].accent, hexToRgb(effectHex[theme].accent));
    assert.deepEqual(effectPalette[theme].glow, hexToRgb(effectHex[theme].glow));
    for (const channel of [...effectPalette[theme].accent, ...effectPalette[theme].glow]) {
      assert.ok(channel >= 0 && channel <= 1);
    }
  }
  assert.deepEqual(Object.keys(effectPalette).sort(), [...themeNames].sort(), '每套皮肤都有绘制颜色');
  assert.notDeepEqual(effectPalette.light, effectPalette.dark);
  assert.deepEqual(hexToRgb('#ff0080'), [1, 0, 128 / 255]);
  assert.deepEqual(hexToRgb('不是颜色'), [0, 0, 0]);
});

test('主题：样式引用的变量都有定义，颜色只来自变量，不依赖元素 ID', () => {
  assert.ok(sheets.length >= 12);
  const defined = new Set(sheets.flatMap((path) => definedIn(sheet(path))));
  // 这两个变量由对话功能在按住排队按钮时写到历史列表上，样式里带有回退值。
  const runtime = new Set(['--held-preview', '--held-height']);
  for (const path of sheets) {
    const source = sheet(path);
    for (const name of usedIn(source)) {
      assert.ok(defined.has(name) || runtime.has(name), `${path} 引用了未定义的 ${name}`);
    }
    // 皮肤和单页配色是颜色的来源，各有自己的检查。
    if (themeNames.some((theme) => path === `themes/${theme}.css`) || path.startsWith('themes/palettes/')) continue;
    assert.doesNotMatch(source, /#[0-9a-f]{3,8}\b/i, `${path} 不得写死颜色`);
    assert.doesNotMatch(source, /\b(?:rgba?|hsla?)\(/, `${path} 不得写死颜色`);
    const ids = [...source.matchAll(/#[a-z][\w-]*/gi)].map((match) => match[0]);
    assert.deepEqual(
      [...new Set(ids)].filter((id) => id !== '#root'),
      [],
      `${path} 不得依赖挂载点以外的元素 ID`,
    );
  }
});

test('单页配色：每组按明暗各覆盖同一组底色变量，不改强调色和状态色，不依赖具体皮肤', () => {
  assert.equal(paletteNames[0], 'skin', '清单第一项是跟随皮肤');
  const skinNames = definedIn(sheet(`themes/${themeNames[0]}.css`));
  const schemes = [...new Set(skins.map((skin) => skin.scheme))].sort();
  const files = sheets.filter((path) => path.startsWith('themes/palettes/')).sort();
  assert.deepEqual(files, palettes.slice(1).map((palette) => `themes/palettes/${palette.id}.css`).sort(), '每组配色一个文件');
  for (const palette of palettes.slice(1)) {
    assert.match(palette.id, idPattern);
    const source = sheet(`themes/palettes/${palette.id}.css`);
    const blocks = schemes.map((scheme) => blockAfter(source, `body[data-palette='${palette.id}'][data-scheme='${scheme}']`));
    const names = definedIn(blocks[0] ?? '').sort();
    assert.ok(names.length >= 3, `${palette.id} 至少覆盖三个变量`);
    for (const block of blocks) assert.deepEqual(definedIn(block).sort(), names, `${palette.id} 各明暗覆盖同一组变量`);
    for (const name of names) {
      assert.ok(skinNames.includes(name), `${palette.id} 只能覆盖皮肤已有的变量 ${name}`);
      assert.doesNotMatch(name, /^--(?:accent|on-accent|focus|green|gold|warning|danger)/, `${palette.id} 不改强调色和状态色 ${name}`);
    }
    assert.doesNotMatch(source, /data-theme|data-entry/, `${palette.id} 不依赖具体皮肤或页面`);
  }
});

test('聊天背景：底纹只取皮肤变量，纯色不设底纹，历史区读取底纹变量并有回退', () => {
  assert.equal(backgroundNames[0], 'plain');
  const source = sheet('themes/backgrounds.css');
  assert.doesNotMatch(source, /data-background='plain'/);
  for (const background of backgrounds.slice(1)) {
    assert.match(background.id, idPattern);
    const block = blockAfter(source, `body[data-background='${background.id}']`);
    assert.deepEqual(definedIn(block).sort(), ['--chat-pattern', '--chat-pattern-size'], `${background.id} 给出底纹和尺寸`);
  }
  const chat = sheet('views/chat.css');
  assert.match(chat, /background-image:\s*var\(--chat-pattern, none\);/);
  assert.match(chat, /background-size:\s*var\(--chat-pattern-size, auto\);/);
});

test('主题：文本、控件、弹窗、菜单和聚焦状态都由语义变量上色', () => {
  const base = sheet('views/base.css');
  assert.match(base, /body\s*\{[^}]*color:\s*var\(--ink\)[^}]*background:\s*var\(--paper\)/);
  assert.match(base, /button\.primary\s*\{[^}]*var\(--on-accent\)[^}]*var\(--accent-solid\)/);
  assert.match(base, /select option\s*\{[^}]*var\(--raised\)/);
  assert.match(base, /::placeholder\s*\{[^}]*var\(--soft\)/);
  assert.match(base, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/);
  assert.match(base, /\.search:focus-within\s*\{[^}]*var\(--focus\)/);

  const surfaces = sheet('views/surfaces.css');
  assert.match(surfaces, /dialog[^{]*\{[^}]*background:\s*var\(--raised\)/);
  assert.match(surfaces, /dialog::backdrop\s*\{[^}]*var\(--backdrop\)/);
  assert.match(surfaces, /dialog input,\s*dialog select\s*\{[^}]*var\(--line-strong\)/);
  assert.match(surfaces, /\[role='menu'\][^{]*\{[^}]*background:\s*var\(--raised\)/);
  assert.match(surfaces, /\[role='menuitem'\]/);
  assert.match(surfaces, /\.notice\s*\{[^}]*color:\s*var\(--danger\)/);

  // 换主题不得隐藏警告与禁止状态：两种颜色都有定义，且仍被使用。
  const chat = sheet('views/chat.css');
  assert.match(chat, /\.send-status\[data-warning\]\s*\{[^}]*var\(--warning\)/);
  assert.match(chat, /:has\(textarea:disabled\)\s*\{[^}]*var\(--pale\)/);
  assert.match(chat, /:focus-within\s*\{[^}]*var\(--focus\)/);
});

// 原检查点名标准与紧凑。变量对应关系改为对清单里的每种疏密运行，紧凑更密和标准尺寸的检查保持原样。
test('布局：登记的每种疏密定义同一组尺寸变量，紧凑确实更密', () => {
  const density = sheet('layouts/density.css');
  assert.deepEqual(layoutNames.slice(0, 2), ['standard', 'compact'], '官方的标准与紧凑保留在清单中');
  assert.equal(layoutNames[0], defaultAppearance.layout, '清单第一项是默认疏密');
  const standard = blockAfter(density, "body[data-layout='standard']");
  const compact = blockAfter(density, "body[data-layout='compact']");
  for (const entry of densities) {
    assert.match(entry.id, idPattern);
    const block = blockAfter(density, `body[data-layout='${entry.id}']`);
    assert.deepEqual(definedIn(block).sort(), definedIn(standard).sort(), `${entry.id} 的尺寸变量必须与标准逐项对应`);
  }
  assert.ok(definedIn(standard).length >= 15);
  assert.match(density, /:root,\s*body\[data-layout='standard'\]\s*\{/, '没有布局标记时用标准布局');

  const size = (block: string, name: string): number => Number.parseFloat(valueOf(block, name));
  const tighter = [
    '--rail-wide',
    '--sidebar-messages',
    '--sidebar-contacts',
    '--header',
    '--row',
    '--nav-item-height',
    '--history-gap',
    '--composer-pad',
    '--effect-width',
    '--effect-height',
  ];
  for (const name of tighter) {
    assert.ok(size(compact, name) < size(standard, name), `${name} 在紧凑布局下应更小`);
  }

  // 标准布局沿用原样式的尺寸。
  assert.equal(size(standard, '--rail-wide'), 72);
  assert.equal(size(standard, '--sidebar-messages'), 288);
  assert.equal(size(standard, '--sidebar-contacts'), 220);
  assert.equal(size(standard, '--header'), 72);
  assert.equal(size(standard, '--row'), 64);
  assert.equal(size(compact, '--row'), 48);
  assert.doesNotMatch(density, /color|background|display/, '密度文件只放尺寸');
});

// 原检查锁定 shell.css 里的三栏与窄窗结构。三栏现在是登记的骨架之一，放在 layouts/shells/classic.css；
// 窄窗判断从「页面里有没有未隐藏的对话」改为读 body 上的 data-chat，按入口编号的判断改为读 data-opens。
// 下面对三栏保留原有的每一项检查，再对每种登记的骨架运行同样的结构检查。
function shellSheet(id: string): string {
  return sheet(`layouts/shells/${id}.css`);
}

function scopeOf(id: string): string {
  return id === defaultAppearance.shell
    ? "body:where(:not([data-shell]), [data-shell='classic'])"
    : `body[data-shell='${id}']`;
}

test('布局：保留三栏与窄窗结构，入口只看 body 上的标记', () => {
  const shell = shellSheet('classic');
  assert.match(shell, /grid-template-areas:\s*'nav side content';/);
  assert.match(
    shell,
    /grid-template-columns:\s*var\(--rail-width\) var\(--sidebar\) minmax\(0, 1fr\);/,
  );
  const base = sheet('layouts/shell.css');
  for (const area of ['nav', 'side', 'content']) {
    assert.match(base, new RegExp(`grid-area:\\s*${area};`));
  }
  assert.match(base, /#root/, '网格挂在 React 挂载点一侧');
  const density = sheet('layouts/density.css');
  assert.match(density, /body\[data-entry='contacts'\]\s*\{\s*--sidebar:/, '侧栏宽度按页面登记');
  assert.match(shell, /&\[data-opens='side'\] \.back\s*\{\s*display:\s*none;/);

  const medium = shell.indexOf('@media (max-width: 900px)');
  const narrow = shell.indexOf('@media (max-width: 680px)');
  assert.ok(medium > 0 && narrow > medium, '断点按从宽到窄排列');
  const narrowRules = shell.slice(narrow);
  assert.match(narrowRules, /'nav side'\s*'nav content'/);
  assert.match(narrowRules, /grid-template-rows:\s*auto 1fr;/);
  assert.match(narrowRules, /&\[data-opens='side'\]:not\(\[data-chat='open'\]\)[^{]*> main\s*\{\s*display:\s*none;/, '没有打开对话时列表占满');
  assert.match(narrowRules, /&\[data-chat='open'\][^{]*> aside\s*\{\s*display:\s*none;/, '打开对话后让出侧栏');
  assert.match(narrowRules, /\.back\s*\{\s*display:\s*inline-flex;/);

  for (const path of sheets.filter((item) => item.startsWith('themes/') || item.startsWith('views/'))) {
    assert.doesNotMatch(sheet(path), /grid-template-areas/, `${path} 不得改动页面网格`);
  }
  assert.doesNotMatch(base, /grid-template-areas/, '共用结构不决定区域排列');
});

test('布局：每种登记的骨架只在自己的标记下生效，三档宽度都有排法，只读结构标记', () => {
  assert.equal(shellNames[0], defaultAppearance.shell, '清单第一项是默认骨架');
  const files = sheets.filter((path) => path.startsWith('layouts/shells/')).sort();
  assert.deepEqual(files, shells.map((shell) => `layouts/shells/${shell.id}.css`).sort(), '每种骨架一个文件');
  for (const { id } of shells) {
    assert.match(id, idPattern);
    const source = withoutComments(shellSheet(id)).trim();
    const scope = scopeOf(id);
    assert.ok(source.startsWith(`${scope} {`), `${id} 的规则都要写在 ${scope} 之下`);
    assert.ok(source.endsWith('}'));
    // 顶层只有一条规则：作用域选择器后的花括号在文件末尾闭合。
    let depth = 0;
    let closedAt = -1;
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      if (source[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          closedAt = index;
          break;
        }
      }
    }
    assert.equal(closedAt, source.length - 1, `${id} 不得有作用域之外的规则`);

    assert.match(source, /grid-template-areas:/, `${id} 要排列三个区域`);
    for (const area of ['nav', 'side', 'content']) {
      assert.match(source, new RegExp(`grid-template-areas:[^;]*\\b${area}\\b`), `${id} 缺少 ${area} 区域`);
    }
    const narrow = source.indexOf('@media (max-width: 680px)');
    assert.ok(source.indexOf('@media (max-width: 900px)') > 0 && narrow > 0, `${id} 要有中等和窄窗两档`);
    const narrowRules = source.slice(narrow);
    assert.match(narrowRules, /\[data-chat='open'\][^{]*> aside\s*\{\s*display:\s*none;/, `${id} 窄窗打开对话后让出侧栏`);
    assert.match(narrowRules, /:not\(\[data-chat='open'\]\)[^{]*> main\s*\{\s*display:\s*none;/, `${id} 窄窗没有对话时列表占满`);
    assert.match(narrowRules, /\.back\s*\{\s*display:\s*inline-flex;/, `${id} 窄窗打开对话后可以返回`);
    assert.doesNotMatch(source, /data-entry/, `${id} 不按页面编号判断`);
    assert.doesNotMatch(source, /:has\(:is\(\.chat|\[role='log'\]/, `${id} 不从组件结构推断对话是否打开`);
    assert.doesNotMatch(source, /\b(?:color|background)\s*:/, `${id} 只管排列，不上色`);
  }
  assert.doesNotMatch(sheet('layouts/shell.css'), /data-entry|data-shell/, '共用结构不按页面或骨架判断');
});

test('装饰样式：不抢指针，按 active 占位，节能与减少动态效果时没有动画', () => {
  const source = sheet('effects/StatusEffect.module.css');
  assert.match(source, /pointer-events:\s*none;/);
  assert.match(source, /user-select:\s*none;/);
  assert.match(source, /\.root\[data-active='false'\]\s*\{\s*display:\s*none;/);
  assert.match(source, /width:\s*var\(--effect-width/);
  assert.match(source, /@keyframes pulse\s*\{/);
  assert.match(source, /\.root\[data-actual='css'\] \.dot\s*\{\s*animation:\s*pulse /);
  assert.doesNotMatch(
    blockAfter(source, ".root[data-actual='static']"),
    /animation/,
    '静态圆点不带动画',
  );
  assert.match(source, /body\[data-performance='eco'\]\) \.root \.dot\s*\{\s*animation:\s*none;/);
  assert.match(source, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*animation:\s*none/);
  assert.match(source, /\.root\[data-actual='canvas'\] \.surface,\s*\.root\[data-actual='webgl'\] \.surface/);
});

// ---------------------------------------------------------------------------
// 五、偏好、计划与文案
// ---------------------------------------------------------------------------

test('偏好：默认保留纯 CSS 界面，来源不可信的取值逐项回到默认', () => {
  assert.deepEqual(defaultAppearance, {
    theme: 'light',
    layout: 'standard',
    effect: 'css',
    performance: 'auto',
    shell: 'classic',
    background: 'plain',
    pages: {},
  });
  assert.ok(Object.isFrozen(defaultAppearance));
  assert.ok(Object.isFrozen(defaultAppearance.pages));
  for (const [names, chosen] of [
    [themeNames, defaultAppearance.theme],
    [layoutNames, defaultAppearance.layout],
    [shellNames, defaultAppearance.shell],
    [backgroundNames, defaultAppearance.background],
  ] as const) {
    assert.equal(names[0], chosen, '每个清单的第一项是默认值');
    for (const name of names) assert.match(name, idPattern);
  }
  assert.ok(paletteNames.includes('skin'), '单页配色可以选择跟随皮肤');

  for (const broken of [null, 'dark', 42, []]) {
    assert.deepEqual(normalizeAppearance(broken), { appearance: defaultAppearance, unrecognized: true });
  }
  for (const empty of [undefined, {}]) {
    assert.deepEqual(normalizeAppearance(empty), { appearance: defaultAppearance, unrecognized: false }, '从未保存过不提示');
  }
  assert.deepEqual(
    normalizeAppearance({
      theme: 'dark',
      layout: 'compact',
      effect: 'webgl',
      performance: 'eco',
      script: 'alert(1)',
      path: '/etc/passwd',
    }),
    {
      appearance: { ...defaultAppearance, theme: 'dark', layout: 'compact', effect: 'webgl', performance: 'eco' },
      unrecognized: true,
    },
    '只保留合法字段',
  );
  // 旧版只存四项。四项都认识时全部采用，缺的项用默认值，不提示。
  assert.deepEqual(normalizeAppearance({ theme: 'dark', layout: 'compact', effect: 'webgl', performance: 'eco' }), {
    appearance: { ...defaultAppearance, theme: 'dark', layout: 'compact', effect: 'webgl', performance: 'eco' },
    unrecognized: false,
  });
  assert.deepEqual(normalizeAppearance({ theme: 'neon', effect: 'canvas', performance: 3 }), {
    appearance: { ...defaultAppearance, effect: 'canvas' },
    unrecognized: true,
  });
  // 格式合规但未登记的编号只让这一项回到默认，其他项照常采用。
  for (const [field, unknown] of [
    ['theme', 'system'],
    ['layout', 'wide'],
    ['effect', 'webgl2'],
    ['effect', 'canvas2d'],
    ['performance', 'max'],
    ['shell', 'floating'],
    ['background', 'stars'],
  ] as const) {
    const chosen = { theme: 'dark', layout: 'compact', effect: 'webgl', performance: 'eco', [field]: unknown };
    const { appearance, unrecognized } = normalizeAppearance(chosen);
    assert.equal(unrecognized, true);
    assert.equal(appearance[field], defaultAppearance[field], `${field} 回到默认`);
    for (const other of ['theme', 'layout', 'effect', 'performance'] as const) {
      if (other !== field) assert.equal(appearance[other], chosen[other], `${field} 不认识时 ${other} 不受影响`);
    }
  }

  // 按页面的选择：只采用页面清单里登记的页面和视图，配色只认登记的配色。
  const catalog = { contacts: ['list', 'cards'], messages: ['list'] };
  const pages = {
    contacts: { view: 'cards', palette: 'skin' },
    messages: { view: 'grid', palette: 'skin' },
    stats: { view: 'list', palette: 'skin' },
  };
  assert.deepEqual(normalizeAppearance({ theme: 'dark', pages }, catalog), {
    appearance: {
      ...defaultAppearance,
      theme: 'dark',
      pages: { contacts: { view: 'cards', palette: 'skin' }, messages: { view: 'list', palette: 'skin' } },
    },
    unrecognized: true,
  });
  assert.deepEqual(
    normalizeAppearance({ pages: { contacts: { view: 'cards', palette: 'neon' } } }, catalog).appearance.pages,
    { contacts: { view: 'cards', palette: 'skin' } },
    '配色不认识时只换掉配色',
  );
  assert.equal(normalizeAppearance({ pages: { contacts: { view: 'cards', palette: 'skin' } } }, catalog).unrecognized, false);
  assert.equal(normalizeAppearance({ pages: { contacts: { view: 'cards', palette: 'skin' } } }).unrecognized, true, '页面没有登记时不采用');
  assert.equal(normalizeAppearance({ pages: { toString: { view: 'list', palette: 'skin' } } }, catalog).unrecognized, true);
  assert.equal(normalizeAppearance({ pages: [] }, catalog).unrecognized, true);
  // 主进程逐项恢复后交来的半页记录：缺的一项退回该页默认，留下的一项照常采用，并提示。其他页面和全局项不变。
  const partial = (look: object) => normalizeAppearance({ theme: 'dark', pages: {
    contacts: look, messages: { view: 'list', palette: 'mist' } } }, { ...catalog, contacts: ['list', 'cards', 'tree'] });
  assert.deepEqual(partial({ view: 'tree' }), {
    appearance: { ...defaultAppearance, theme: 'dark',
      pages: { contacts: { view: 'tree', palette: 'skin' }, messages: { view: 'list', palette: 'mist' } } },
    unrecognized: true,
  });
  assert.deepEqual(partial({ palette: 'mist' }).appearance.pages,
    { contacts: { view: 'list', palette: 'mist' }, messages: { view: 'list', palette: 'mist' } });
  assert.equal(partial({ palette: 'mist' }).unrecognized, true);
  // 格式合规但未登记的视图或配色：只换掉那一项。
  assert.deepEqual(partial({ view: 'grid', palette: 'mist' }).appearance.pages.contacts, { view: 'list', palette: 'mist' });
  assert.deepEqual(partial({ view: 'tree', palette: 'ocean' }).appearance.pages.contacts, { view: 'tree', palette: 'skin' });

  // 用户自己的背景图片按编号保存，编号格式不符时退回纯色。
  assert.deepEqual(normalizeAppearance({ background: 'image-0123456789abcdef' }), {
    appearance: { ...defaultAppearance, background: 'image-0123456789abcdef' },
    unrecognized: false,
  });
  for (const broken of ['image-', 'image-xyz', 'image-0123456789ABCDEF', 'image-0123456789abcdef0']) {
    assert.deepEqual(normalizeAppearance({ background: broken }), { appearance: defaultAppearance, unrecognized: true });
  }

  assert.notEqual(normalizeAppearance(null).appearance, defaultAppearance, '每次返回新的对象');
  assert.ok(sameAppearance(normalizeAppearance({ pages }, catalog).appearance, normalizeAppearance({ pages }, catalog).appearance));
  assert.ok(!sameAppearance(defaultAppearance, { ...defaultAppearance, pages: { contacts: { view: 'list', palette: 'skin' } } }));
  assert.ok(!sameAppearance(defaultAppearance, { ...defaultAppearance, shell: 'classic', background: 'plain', theme: 'dark' }));
});

test('计划：明确选择只用所选方式，自动选择才有候选链，静止时不给候选', () => {
  assert.deepEqual(planEffect('css', 'auto', false), { candidates: ['css'], still: null });
  assert.deepEqual(planEffect('canvas', 'high', false), { candidates: ['canvas'], still: null });
  assert.deepEqual(planEffect('webgl', 'balanced', false), { candidates: ['webgl'], still: null });
  assert.deepEqual(planEffect('auto', 'high', false).candidates, ['webgl', 'canvas', 'css']);
  assert.deepEqual(planEffect('auto', 'balanced', false).candidates, ['canvas', 'css']);
  assert.deepEqual(planEffect('auto', 'auto', false).candidates, ['canvas', 'css']);

  for (const effect of effectChoices) {
    assert.deepEqual(planEffect(effect, 'eco', false), { candidates: [], still: 'eco' });
    for (const performance of performanceChoices) {
      assert.deepEqual(planEffect(effect, performance, true), {
        candidates: [],
        still: 'reduced-motion',
      });
    }
  }

  assert.deepEqual(qualityFor('high', 0), { pixelRatioCap: 2, frameGapMs: 0, adaptive: false });
  assert.deepEqual(qualityFor('balanced', 0), {
    pixelRatioCap: 1.5,
    frameGapMs: 33,
    adaptive: false,
  });
  assert.equal(qualityFor('auto', 0).adaptive, true);
  assert.ok(qualityFor('auto', 1).pixelRatioCap < qualityFor('auto', 0).pixelRatioCap);
  assert.ok(qualityFor('auto', 1).frameGapMs > qualityFor('auto', 0).frameGapMs);
});

test('帧耗时采样：跳过起始帧，按窗口给出结论并重新计数', () => {
  const meter = createFrameMeter({ warmup: 2, window: 4, drawBudgetMs: 4, intervalBudgetMs: 42 });
  const run = (interval: number | null, draw: number | null, frames: number): string[] => {
    const verdicts: string[] = [];
    for (let index = 0; index < frames; index += 1) verdicts.push(meter.sample(interval, draw));
    return verdicts;
  };
  // 起始两帧再慢也不计入。
  assert.deepEqual(run(500, 100, 2), ['pending', 'pending']);
  assert.deepEqual(run(16, 1, 4), ['pending', 'pending', 'pending', 'ok']);
  // 绘制本身超出预算。
  assert.deepEqual(run(16, 9, 6).pop(), 'slow');
  // 绘制很快，但页面整体帧率过低。
  assert.deepEqual(run(60, 1, 6).pop(), 'slow');
  // 限速时没有绘制的帧不计入绘制耗时。
  assert.deepEqual(run(16, null, 6).pop(), 'ok');
  meter.sample(16, 100);
  meter.reset();
  assert.deepEqual(run(16, 1, 6).pop(), 'ok', '重置后丢弃之前的采样');
});

test('状态读数：后来的装饰区域接管，撤回只对当前发布者生效', () => {
  const base: EffectStatus = {
    requested: 'canvas',
    actual: 'canvas',
    loading: null,
    paused: false,
    reduced: false,
    reason: null,
    blamed: null,
  };
  const other: EffectStatus = { ...base, requested: 'webgl', actual: 'static', reason: 'init-failed' };
  const first = {};
  const second = {};
  let notified = 0;
  const unsubscribe = subscribeEffectStatus(() => {
    notified += 1;
  });

  assert.equal(readEffectStatus(), null);
  publishEffectStatus(first, base);
  assert.equal(readEffectStatus(), base);
  publishEffectStatus(second, other);
  assert.equal(readEffectStatus(), other);
  assert.equal(notified, 2);

  retractEffectStatus(first);
  assert.equal(readEffectStatus(), other, '旧发布者撤回不影响新读数');
  assert.equal(notified, 2);
  retractEffectStatus(second);
  assert.equal(readEffectStatus(), null);
  assert.equal(notified, 3);

  unsubscribe();
  publishEffectStatus(first, base);
  retractEffectStatus(first);
  assert.equal(notified, 3, '取消订阅后不再通知');
});

test('状态说明：用中文说明实际采用的效果和降级原因', () => {
  const running: EffectStatus = {
    requested: 'webgl',
    actual: 'webgl',
    loading: null,
    paused: false,
    reduced: false,
    reason: null,
    blamed: null,
  };
  const selection = { effect: 'webgl', performance: 'high' } as const;

  assert.match(describeEffect(selection, null), /对话执行时显示WebGL 光球/);
  assert.match(describeEffect({ effect: 'auto', performance: 'auto' }, null), /设备实测/);
  assert.match(describeEffect({ effect: 'canvas', performance: 'eco' }, null), /节能.*静态圆点/);
  assert.match(describeEffect(selection, { ...running, actual: 'none', reason: 'inactive' }), /对话执行时/);
  assert.match(
    describeEffect({ effect: 'css', performance: 'high' }, running),
    /对话执行时显示CSS 光点/,
    '上报与当前选择不符时按选择说明',
  );

  assert.match(describeEffect(selection, running), /实际采用WebGL 光球/);
  assert.match(describeEffect(selection, { ...running, paused: true }), /绘制已暂停/);
  assert.match(describeEffect(selection, { ...running, reduced: true }), /降低分辨率和帧率/);
  assert.match(
    describeEffect(selection, { ...running, actual: 'static', loading: 'webgl' }),
    /正在载入WebGL 光球.*静态圆点/,
  );
  assert.match(
    describeEffect(selection, {
      ...running,
      actual: 'static',
      reason: 'init-failed',
      blamed: 'webgl',
    }),
    /WebGL 光球初始化失败.*静态圆点.*重新选择/,
  );
  assert.match(
    describeEffect(selection, {
      ...running,
      actual: 'static',
      reason: 'context-lost',
      blamed: 'webgl',
    }),
    /WebGL 光球的图形上下文已丢失.*静态圆点/,
  );
  assert.match(
    describeEffect(selection, { ...running, actual: 'static', reason: 'reduced-motion' }),
    /减少动态效果.*静态圆点/,
  );
  assert.match(
    describeEffect(
      { effect: 'webgl', performance: 'eco' },
      { ...running, actual: 'static', reason: 'eco' },
    ),
    /节能.*静态圆点/,
  );
  assert.match(
    describeEffect(
      { effect: 'auto', performance: 'high' },
      { ...running, requested: 'auto', actual: 'canvas', reason: 'unsupported', blamed: 'webgl' },
    ),
    /自动选择了Canvas 2D 波形。WebGL 光球在这台设备上不可用。/,
  );
  assert.match(
    describeEffect(
      { effect: 'auto', performance: 'auto' },
      { ...running, requested: 'auto', actual: 'css', reason: 'slow', blamed: 'canvas' },
    ),
    /自动选择了CSS 光点。Canvas 2D 波形实测偏慢。/,
  );
});

function assertOptions(
  options: readonly { readonly value: string; readonly label: string; readonly hint: string }[],
  values: readonly string[],
): void {
  assert.deepEqual(options.map((option) => option.value).sort(), [...values].sort());
  for (const option of options) {
    assert.match(option.label, /[一-鿿]/, `${option.value} 的名称应为中文`);
    assert.match(option.hint, /[一-鿿]/, `${option.value} 的说明应为中文`);
  }
}

test('设置：文案为中文并覆盖全部取值，控件带可测试标签且可用键盘操作', () => {
  assertOptions(themeOptions, themeNames);
  assertOptions(layoutOptions, layoutNames);
  assertOptions(shellOptions, shellNames);
  assertOptions(paletteOptions, paletteNames);
  assertOptions(backgroundOptions, backgroundNames);
  assert.equal(paletteLabel('消息'), '消息页配色');
  assert.equal(viewLabel('通讯录'), '通讯录页视图');
  assertOptions(effectOptions, effectChoices);
  assertOptions(performanceOptions, performanceChoices);
  for (const label of Object.values(appearanceLabels)) assert.match(label, /^[一-鿿]+$/);

  const ids = Object.values(appearanceTestIds);
  assert.equal(new Set(ids).size, ids.length, '测试标签不得重复');
  assert.equal(optionTestId('theme', 'dark'), 'appearance-theme-dark');
  assert.equal(optionTestId('layout', 'compact'), 'appearance-layout-compact');

  const component = read('AppearanceSettings.tsx');
  for (const key of ['root', 'shell', 'theme', 'layout', 'view', 'palette', 'background', 'pickImage', 'effect', 'performance', 'effectStatus']) {
    assert.ok(component.includes(`data-testid={appearanceTestIds.${key}}`), `缺少 ${key} 的测试标签`);
  }
  assert.ok(component.includes("data-testid={optionTestId('theme', option.value)}"));
  assert.ok(component.includes("data-testid={optionTestId('layout', option.value)}"));

  // 皮肤与疏密是原生按钮，结构、本页视图、本页配色、聊天背景、效果与性能是带标签的原生下拉框，键盘行为交给浏览器。
  // 第三个按钮是选择背景图片。
  assert.equal(component.match(/<button\b/g)?.length, 3);
  assert.equal(component.match(/type="button"/g)?.length, 3);
  assert.equal(component.match(/aria-pressed=/g)?.length, 2);
  assert.equal(component.match(/role="group"/g)?.length, 2);
  assert.equal(component.match(/<select\b/g)?.length, 6);
  assert.equal(component.match(/<label htmlFor=/g)?.length, 6);
  assert.match(component, /role="status"/, '实际采用的效果要有文字说明');
  assert.doesNotMatch(component, /tabIndex=\{-1\}|onKeyDown/, '不拦截键盘，也不把控件移出焦点顺序');
  assert.ok(read('effects/StatusEffect.tsx').includes('data-testid={appearanceTestIds.statusEffect}'));
});
