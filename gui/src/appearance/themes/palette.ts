/**
 * 交给绘制模块的语义颜色。
 *
 * 取值登记在皮肤清单里，必须与同名皮肤样式里的 --accent 和 --green 一致，视觉测试会逐项核对。
 * 颜色按组件收到的主题直接查表，不读取计算样式。
 * 这样即使 body 上的主题标记比组件晚一拍更新，画布也不会用到上一套主题的颜色。
 */
import type { EffectColors, Rgb } from '../effects/contract.ts';
import { skins } from '../registry.ts';
import type { ThemeName } from '../types.ts';

export const effectHex = Object.fromEntries(skins.map((skin) => [skin.id, skin.effect])) as Record<
  ThemeName,
  { readonly accent: string; readonly glow: string }
>;

/** 把 #rrggbb 换算成 0–1 的分量。格式不符时回到黑色，不抛出。 */
export function hexToRgb(hex: string): Rgb {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (match === null) return [0, 0, 0];
  const channel = (text: string | undefined): number => Number.parseInt(text ?? '0', 16) / 255;
  return [channel(match[1]), channel(match[2]), channel(match[3])];
}

export const effectPalette = Object.fromEntries(
  skins.map((skin) => [skin.id, { accent: hexToRgb(skin.effect.accent), glow: hexToRgb(skin.effect.glow) }]),
) as Record<ThemeName, EffectColors>;
