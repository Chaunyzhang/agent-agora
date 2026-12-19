/** 把用户的两项偏好换算成候选顺序与绘制质量。纯函数，不接触环境。 */
import type { EffectChoice, PerformanceChoice } from '../types.ts';
import type { EffectKind } from './contract.ts';

export interface EffectPlan {
  /** 依次尝试的实现。纯 CSS 不会失败，出现时总在末位。静止时为空。 */
  readonly candidates: readonly EffectKind[];
  /** 不为 null 时整块装饰保持静止，不加载模块也不创建上下文。 */
  readonly still: 'reduced-motion' | 'eco' | null;
}

export interface EffectQuality {
  /** 画布像素比例上限。 */
  readonly pixelRatioCap: number;
  /** 两次绘制的最小间隔，0 表示跟随显示器刷新。 */
  readonly frameGapMs: number;
  /** 是否按实测帧耗时逐级降档。 */
  readonly adaptive: boolean;
}

/**
 * 明确选中某种实现时只用它，失败就静态回退，不悄悄换成别的技术。
 * 自动选择才有候选链，绘制技术不等同于性能等级，是否降档看实测。
 */
export function planEffect(
  effect: EffectChoice,
  performance: PerformanceChoice,
  reducedMotion: boolean,
): EffectPlan {
  if (reducedMotion) return { candidates: [], still: 'reduced-motion' };
  if (performance === 'eco') return { candidates: [], still: 'eco' };
  if (effect === 'css') return { candidates: ['css'], still: null };
  if (effect === 'canvas') return { candidates: ['canvas'], still: null };
  if (effect === 'webgl') return { candidates: ['webgl'], still: null };
  if (performance === 'high') return { candidates: ['webgl', 'canvas', 'css'], still: null };
  return { candidates: ['canvas', 'css'], still: null };
}

/** step 为 0 是初始档，大于 0 是自动性能实测偏慢后的降档。 */
export function qualityFor(performance: PerformanceChoice, step: number): EffectQuality {
  if (performance === 'high') return { pixelRatioCap: 2, frameGapMs: 0, adaptive: false };
  if (performance === 'balanced') return { pixelRatioCap: 1.5, frameGapMs: 33, adaptive: false };
  if (step > 0) return { pixelRatioCap: 1, frameGapMs: 33, adaptive: true };
  return { pixelRatioCap: 2, frameGapMs: 0, adaptive: true };
}
