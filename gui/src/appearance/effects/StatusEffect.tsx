/**
 * 执行状态装饰。放在对话标题旁，同一时间整个窗口只需要一个。
 *
 * 只表达「正在执行」这一视觉状态。文字说明和可用操作由所在页面保留，
 * 本组件对辅助技术隐藏，不接收指针和焦点，也不发出任何产品命令。
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import { appearanceTestIds } from '../options.ts';
import { effectPalette } from '../themes/palette.ts';
import type { Appearance } from '../types.ts';
import type { ShownEffect } from './contract.ts';
import { createBrowserEnvironment } from './environment.ts';
import { createEffectHost } from './host.ts';
import type { EffectHost, EffectStatus } from './host.ts';
import { builtinEffects } from './manifest.ts';
import { publishEffectStatus, retractEffectStatus } from './status.ts';
import styles from './StatusEffect.module.css';

export interface StatusEffectProps {
  /** 对话正在执行时为真。为假时不装载绘制模块，也不绘制。 */
  active: boolean;
  appearance: Appearance;
}

export function StatusEffect({ active, appearance }: StatusEffectProps): ReactElement {
  const rootRef = useRef<HTMLSpanElement>(null);
  const surfaceRef = useRef<HTMLSpanElement>(null);
  const hostRef = useRef<EffectHost | null>(null);
  const [status, setStatus] = useState<EffectStatus | null>(null);
  const { effect, performance, theme } = appearance;

  // 宿主随组件挂载创建一次。切换主题、布局、效果都只更新它，不重建外层容器。
  useEffect(() => {
    const root = rootRef.current;
    const surface = surfaceRef.current;
    if (root === null || surface === null) return undefined;
    const owner = {};
    const host = createEffectHost({
      environment: createBrowserEnvironment(root, surface),
      manifest: builtinEffects,
      onStatus: (next) => {
        setStatus(next);
        publishEffectStatus(owner, next);
      },
    });
    hostRef.current = host;
    return () => {
      hostRef.current = null;
      host.dispose();
      retractEffectStatus(owner);
    };
  }, []);

  // 颜色按传入的主题查表，不依赖 body 上的标记何时更新。
  useEffect(() => {
    hostRef.current?.update({ active, effect, performance, colors: effectPalette[theme] });
  }, [active, effect, performance, theme]);

  // 宿主的回报晚于本次渲染。未激活时一律不显示，刚激活而尚无回报时先给静态圆点。
  const reported = active ? status : null;
  let shown: ShownEffect = 'none';
  if (active) shown = reported === null || reported.actual === 'none' ? 'static' : reported.actual;

  return (
    <span
      ref={rootRef}
      className={styles['root']}
      aria-hidden="true"
      data-testid={appearanceTestIds.statusEffect}
      data-active={active ? 'true' : 'false'}
      data-requested={effect}
      data-actual={shown}
      data-paused={reported !== null && reported.paused ? 'true' : 'false'}
      data-reason={reported !== null && reported.reason !== null ? reported.reason : undefined}
    >
      <span className={styles['dots']}>
        <span className={styles['dot']} />
        <span className={styles['dot']} />
        <span className={styles['dot']} />
      </span>
      <span ref={surfaceRef} className={styles['surface']} />
    </span>
  );
}
