/**
 * Canvas 2D 波形。两条反向流动的正弦波，外加一颗沿主波前进的光点。
 *
 * 只依赖绘制契约。不排帧、不订阅事件，由宿主按时刻调用 draw。
 */
import type {
  Draw2D,
  EffectColors,
  EffectRenderer,
  EffectSurface,
  EffectViewport,
  Rgb,
} from './contract.ts';

const TAU = Math.PI * 2;

interface Wave {
  /** 区域内的周期数。 */
  readonly cycles: number;
  /** 每秒流过的周期数，负值向左。 */
  readonly speed: number;
  /** 振幅占区域高度的比例。 */
  readonly amplitude: number;
  /** 线宽，CSS 像素。 */
  readonly weight: number;
  readonly alpha: number;
  readonly phase: number;
}

const PRIMARY: Wave = { cycles: 1.5, speed: 1.1, amplitude: 0.36, weight: 1.75, alpha: 1, phase: 0 };
const SECONDARY: Wave = { cycles: 2.25, speed: -0.7, amplitude: 0.24, weight: 1.25, alpha: 0.7, phase: 1.3 };

/** 光点走完整个区域所需的秒数。 */
const SWEEP_SECONDS = 1.6;

function toCss(color: Rgb): string {
  const channel = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 255);
  return `rgb(${channel(color[0])}, ${channel(color[1])}, ${channel(color[2])})`;
}

function toPixels(size: number, pixelRatio: number): number {
  return Math.max(1, Math.round(size * pixelRatio));
}

/** 波在横向位置 u（0–1）处相对中线的偏移，单位是区域高度。两端收拢到中线。 */
function offsetAt(wave: Wave, u: number, seconds: number): number {
  const envelope = Math.sin(Math.PI * u);
  const breath = 0.78 + 0.22 * Math.sin(seconds * 2.1 + wave.phase);
  const angle = u * TAU * wave.cycles - seconds * TAU * wave.speed + wave.phase;
  return Math.sin(angle) * wave.amplitude * envelope * breath;
}

export function create(surface: EffectSurface): EffectRenderer {
  const { canvas } = surface;
  const context: Draw2D | null = canvas.getContext('2d');
  if (context === null) throw new Error('Canvas 2D 上下文不可用');

  let viewport: EffectViewport = surface.viewport;
  let colors: EffectColors = surface.colors;
  let width = 1;
  let height = 1;

  function applySize(): void {
    width = toPixels(viewport.width, viewport.pixelRatio);
    height = toPixels(viewport.height, viewport.pixelRatio);
    canvas.width = width;
    canvas.height = height;
  }

  function strokeWave(target: Draw2D, wave: Wave, color: Rgb, seconds: number): void {
    const ratio = viewport.pixelRatio;
    const pad = wave.weight * ratio;
    const span = Math.max(1, width - pad * 2);
    const segments = Math.max(12, Math.round(span / (2 * ratio)));
    target.beginPath();
    for (let index = 0; index <= segments; index += 1) {
      const u = index / segments;
      const x = pad + u * span;
      const y = height / 2 + offsetAt(wave, u, seconds) * height;
      if (index === 0) target.moveTo(x, y);
      else target.lineTo(x, y);
    }
    target.globalAlpha = wave.alpha;
    target.lineWidth = wave.weight * ratio;
    target.strokeStyle = toCss(color);
    target.stroke();
  }

  function fillSpark(target: Draw2D, seconds: number): void {
    const ratio = viewport.pixelRatio;
    const pad = PRIMARY.weight * ratio;
    const span = Math.max(1, width - pad * 2);
    const u = (seconds / SWEEP_SECONDS) % 1;
    const x = pad + u * span;
    const y = height / 2 + offsetAt(PRIMARY, u, seconds) * height;
    // 光点在两端淡出，避免回到起点时跳变。
    target.globalAlpha = Math.sin(Math.PI * u);
    target.fillStyle = toCss(colors.glow);
    target.beginPath();
    target.arc(x, y, 2.1 * ratio, 0, TAU);
    target.fill();
  }

  applySize();

  return {
    resize(next: EffectViewport): void {
      viewport = next;
      applySize();
    },
    recolor(next: EffectColors): void {
      colors = next;
    },
    draw(timeMs: number): void {
      const seconds = timeMs / 1000;
      context.clearRect(0, 0, width, height);
      // 每帧都写全绘制状态，上下文被浏览器重置后无需额外恢复。
      context.lineCap = 'round';
      context.lineJoin = 'round';
      strokeWave(context, SECONDARY, colors.glow, seconds);
      strokeWave(context, PRIMARY, colors.accent, seconds);
      fillSpark(context, seconds);
      context.globalAlpha = 1;
    },
    clear(): void {
      context.clearRect(0, 0, width, height);
    },
    restore(): void {
      applySize();
    },
    dispose(): void {
      // 把位图缩到最小，尽早归还画布内存。
      canvas.width = 1;
      canvas.height = 1;
    },
  };
}
