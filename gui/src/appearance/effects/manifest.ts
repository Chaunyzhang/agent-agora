/**
 * 内置效果清单。只登记随应用发布的实现，不接受远程或用户提供的脚本。
 *
 * 两个绘制模块各自一个动态导入，构建后是互相独立的分块。
 * 纯 CSS 实现没有加载入口，选中它时不会请求任何绘制代码。
 */
import type { EffectManifestEntry } from './contract.ts';

export const builtinEffects: readonly EffectManifestEntry[] = [
  {
    id: 'css',
    label: 'CSS 光点',
    slots: ['status'],
    technique: 'css',
    fallback: 'static',
    contextEvents: null,
    load: null,
    supported: () => true,
  },
  {
    id: 'canvas',
    label: 'Canvas 2D 波形',
    slots: ['status'],
    technique: 'canvas-2d',
    fallback: 'static',
    contextEvents: { lost: 'contextlost', restored: 'contextrestored', cancelLostToRestore: false },
    load: () => import('./canvas2d.ts'),
    supported: (capabilities) => capabilities.canvas2d,
  },
  {
    id: 'webgl',
    label: 'WebGL 光球',
    slots: ['status'],
    technique: 'webgl',
    fallback: 'static',
    contextEvents: {
      lost: 'webglcontextlost',
      restored: 'webglcontextrestored',
      cancelLostToRestore: true,
    },
    load: () => import('./webgl.ts'),
    supported: (capabilities) => capabilities.webgl,
  },
];
