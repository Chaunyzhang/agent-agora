/**
 * 交给绘制模块的语义颜色。
 *
 * 取值必须与同目录 light.css、dark.css 里的 --accent 和 --green 一致，视觉测试会逐项核对。
 * 颜色按组件收到的主题直接查表，不读取计算样式。
 * 这样即使 body 上的主题标记比组件晚一拍更新，画布也不会用到上一套主题的颜色。
 */
import type { EffectColors, Rgb } from '../effects/contract.ts';
import type { ThemeName } from '../types.ts';

export const effectHex: Record<ThemeName, { readonly accent: string; readonly glow: string }> = {
  light: { accent: '#3169e8', glow: '#21ac79' },
  dark: { accent: '#7aa2ff', glow: '#35c08d' },
};

/** 把 #rrggbb 换算成 0–1 的分量。格式不符时回到黑色，不抛出。 */
export function hexToRgb(hex: string): Rgb {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (match === null) return [0, 0, 0];
  const channel = (text: string | undefined): number => Number.parseInt(text ?? '0', 16) / 255;
  return [channel(match[1]), channel(match[2]), channel(match[3])];
}

export const effectPalette: Record<ThemeName, EffectColors> = {
  light: { accent: hexToRgb(effectHex.light.accent), glow: hexToRgb(effectHex.light.glow) },
  dark: { accent: hexToRgb(effectHex.dark.accent), glow: hexToRgb(effectHex.dark.glow) },
};
