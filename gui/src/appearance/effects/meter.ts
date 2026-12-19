/** 帧耗时采样。只在自动性能下使用，结论只用于降档，不会自动升档。 */

export type FrameVerdict = 'pending' | 'ok' | 'slow';

export interface FrameMeterOptions {
  /** 起始阶段忽略的帧数，避开着色器编译等一次性开销。 */
  readonly warmup: number;
  /** 每个统计窗口的帧数。 */
  readonly window: number;
  /** 单次绘制的平均耗时上限，毫秒。 */
  readonly drawBudgetMs: number;
  /** 相邻两帧的平均间隔上限，毫秒。超过表示页面整体已低于约 24 帧。 */
  readonly intervalBudgetMs: number;
}

export interface FrameMeter {
  /** 记录一帧。interval 为距上一帧的间隔，draw 为本帧绘制耗时，本帧未绘制时传 null。 */
  sample(intervalMs: number | null, drawMs: number | null): FrameVerdict;
  reset(): void;
}

export const defaultMeterOptions: FrameMeterOptions = {
  warmup: 5,
  window: 40,
  drawBudgetMs: 4,
  intervalBudgetMs: 42,
};

export function createFrameMeter(options: FrameMeterOptions = defaultMeterOptions): FrameMeter {
  let frames = 0;
  let intervalTotal = 0;
  let intervalCount = 0;
  let drawTotal = 0;
  let drawCount = 0;

  function reset(): void {
    frames = 0;
    intervalTotal = 0;
    intervalCount = 0;
    drawTotal = 0;
    drawCount = 0;
  }

  function sample(intervalMs: number | null, drawMs: number | null): FrameVerdict {
    frames += 1;
    if (frames <= options.warmup) return 'pending';
    if (intervalMs !== null) {
      intervalTotal += intervalMs;
      intervalCount += 1;
    }
    if (drawMs !== null) {
      drawTotal += drawMs;
      drawCount += 1;
    }
    if (frames < options.warmup + options.window) return 'pending';
    const slowDraw = drawCount > 0 && drawTotal / drawCount > options.drawBudgetMs;
    const slowPage = intervalCount > 0 && intervalTotal / intervalCount > options.intervalBudgetMs;
    reset();
    return slowDraw || slowPage ? 'slow' : 'ok';
  }

  return { sample, reset };
}
