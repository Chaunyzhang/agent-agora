/** 把宿主上报的状态写成给用户看的一句话。装饰本身对辅助技术隐藏，实际状态靠这里说明。 */
import type { EffectChoice, PerformanceChoice } from '../types.ts';
import type { EffectKind } from './contract.ts';
import type { EffectReason, EffectStatus } from './host.ts';
import { builtinEffects } from './manifest.ts';

const STATIC_NAME = '静态圆点';

function nameOf(kind: EffectKind): string {
  return builtinEffects.find((entry) => entry.id === kind)?.label ?? kind;
}

function because(reason: EffectReason | null): string {
  switch (reason) {
    case 'unsupported':
      return '在这台设备上不可用';
    case 'load-failed':
      return '载入失败';
    case 'init-failed':
      return '初始化失败';
    case 'context-lost':
      return '的图形上下文已丢失';
    case 'draw-failed':
      return '绘制出错';
    case 'slow':
      return '实测偏慢';
    default:
      return '暂时无法使用';
  }
}

function whenIdle(effect: EffectChoice, performance: PerformanceChoice): string {
  if (performance === 'eco') return `节能偏好下装饰保持静止，对话执行时显示${STATIC_NAME}。`;
  if (effect === 'auto') return '对话执行时按性能偏好和设备实测选择绘制方式。';
  return `对话执行时显示${nameOf(effect)}。`;
}

export interface EffectSelection {
  readonly effect: EffectChoice;
  readonly performance: PerformanceChoice;
}

/**
 * @param selection 用户当前的选择。
 * @param status 装饰区域最近一次上报。没有区域在场时为 null。
 */
export function describeEffect(selection: EffectSelection, status: EffectStatus | null): string {
  if (status === null || status.requested !== selection.effect || status.actual === 'none') {
    return whenIdle(selection.effect, selection.performance);
  }
  if (status.reason === 'reduced-motion') {
    return `系统已开启“减少动态效果”，当前显示${STATIC_NAME}。`;
  }
  if (status.reason === 'eco') {
    return `节能偏好已暂停动态装饰，当前显示${STATIC_NAME}。`;
  }
  if (status.loading !== null) {
    return `正在载入${nameOf(status.loading)}，暂时显示${STATIC_NAME}。`;
  }
  if (status.actual === 'static') {
    const subject = status.blamed === null ? '所选效果' : nameOf(status.blamed);
    if (status.reason === 'context-lost') {
      return `${subject}${because(status.reason)}，当前显示${STATIC_NAME}。上下文恢复后会继续，也可以重新选择。`;
    }
    return `${subject}${because(status.reason)}，当前显示${STATIC_NAME}。重新选择可以再试一次。`;
  }

  const parts = [
    status.requested === 'auto'
      ? `自动选择了${nameOf(status.actual)}。`
      : `实际采用${nameOf(status.actual)}。`,
  ];
  if (status.blamed !== null && status.reason !== null) {
    parts.push(`${nameOf(status.blamed)}${because(status.reason)}。`);
  }
  if (status.reduced) parts.push('已降低分辨率和帧率以保持流畅。');
  if (status.paused) parts.push('窗口或区域不可见，绘制已暂停。');
  return parts.join('');
}
