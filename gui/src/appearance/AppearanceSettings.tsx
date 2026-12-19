/**
 * 外观设置。结构、皮肤、疏密、执行状态效果、性能偏好分别选择。
 *
 * 受控组件，只通过 onChange 交回新的取值，不读写任何存储，也不接触桌面接口。
 * 皮肤和疏密用按钮，结构、效果和性能用原生下拉框，全部可以用键盘操作。
 */
import { useId, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement } from 'react';

import { describeEffect } from './effects/describe.ts';
import { readEffectStatus, subscribeEffectStatus } from './effects/status.ts';
import {
  appearanceLabels,
  appearanceTestIds,
  effectOptions,
  hintOf,
  layoutOptions,
  optionTestId,
  performanceOptions,
  shellOptions,
  themeOptions,
} from './options.ts';
import { isEffectChoice, isPerformanceChoice, isShellName } from './types.ts';
import type { Appearance, LayoutName, ThemeName } from './types.ts';
import styles from './AppearanceSettings.module.css';

export interface AppearanceSettingsProps {
  value: Appearance;
  onChange: (value: Appearance) => void;
}

export function AppearanceSettings({ value, onChange }: AppearanceSettingsProps): ReactElement {
  const id = useId();
  const status = useSyncExternalStore(subscribeEffectStatus, readEffectStatus, readEffectStatus);
  const shellId = `${id}shell`;
  const themeId = `${id}theme`;
  const layoutId = `${id}layout`;
  const effectId = `${id}effect`;
  const performanceId = `${id}performance`;
  const statusId = `${id}status`;

  function pickShell(event: ChangeEvent<HTMLSelectElement>): void {
    const shell = event.target.value;
    if (isShellName(shell) && shell !== value.shell) onChange({ ...value, shell });
  }

  function pickTheme(theme: ThemeName): void {
    if (theme !== value.theme) onChange({ ...value, theme });
  }

  function pickLayout(layout: LayoutName): void {
    if (layout !== value.layout) onChange({ ...value, layout });
  }

  function pickEffect(event: ChangeEvent<HTMLSelectElement>): void {
    const effect = event.target.value;
    if (isEffectChoice(effect) && effect !== value.effect) onChange({ ...value, effect });
  }

  function pickPerformance(event: ChangeEvent<HTMLSelectElement>): void {
    const performance = event.target.value;
    if (isPerformanceChoice(performance) && performance !== value.performance) {
      onChange({ ...value, performance });
    }
  }

  return (
    <section
      className={styles['settings']}
      aria-label={appearanceLabels.title}
      data-testid={appearanceTestIds.root}
    >
      <div className={styles['row']}>
        <label htmlFor={shellId} className={styles['label']}>
          {appearanceLabels.shell}
        </label>
        <select
          id={shellId}
          className={styles['select']}
          value={value.shell}
          aria-describedby={`${shellId}hint`}
          data-testid={appearanceTestIds.shell}
          onChange={pickShell}
        >
          {shellOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <small id={`${shellId}hint`} className={styles['hint']}>
          {hintOf(shellOptions, value.shell)}
        </small>
      </div>

      <div className={styles['row']}>
        <span id={themeId} className={styles['label']}>
          {appearanceLabels.theme}
        </span>
        <div
          className={styles['segments']}
          role="group"
          aria-labelledby={themeId}
          aria-describedby={`${themeId}hint`}
          data-testid={appearanceTestIds.theme}
        >
          {themeOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              className={styles['segment']}
              aria-pressed={option.value === value.theme}
              title={option.hint}
              data-testid={optionTestId('theme', option.value)}
              onClick={() => {
                pickTheme(option.value);
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
        <small id={`${themeId}hint`} className={styles['hint']}>
          {hintOf(themeOptions, value.theme)}
        </small>
      </div>

      <div className={styles['row']}>
        <span id={layoutId} className={styles['label']}>
          {appearanceLabels.layout}
        </span>
        <div
          className={styles['segments']}
          role="group"
          aria-labelledby={layoutId}
          aria-describedby={`${layoutId}hint`}
          data-testid={appearanceTestIds.layout}
        >
          {layoutOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              className={styles['segment']}
              aria-pressed={option.value === value.layout}
              title={option.hint}
              data-testid={optionTestId('layout', option.value)}
              onClick={() => {
                pickLayout(option.value);
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
        <small id={`${layoutId}hint`} className={styles['hint']}>
          {hintOf(layoutOptions, value.layout)}
        </small>
      </div>

      <div className={styles['row']}>
        <label htmlFor={effectId} className={styles['label']}>
          {appearanceLabels.effect}
        </label>
        <select
          id={effectId}
          className={styles['select']}
          value={value.effect}
          aria-describedby={`${effectId}hint ${statusId}`}
          data-testid={appearanceTestIds.effect}
          onChange={pickEffect}
        >
          {effectOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <small id={`${effectId}hint`} className={styles['hint']}>
          {hintOf(effectOptions, value.effect)}
        </small>
      </div>

      <div className={styles['row']}>
        <label htmlFor={performanceId} className={styles['label']}>
          {appearanceLabels.performance}
        </label>
        <select
          id={performanceId}
          className={styles['select']}
          value={value.performance}
          aria-describedby={`${performanceId}hint ${statusId}`}
          data-testid={appearanceTestIds.performance}
          onChange={pickPerformance}
        >
          {performanceOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <small id={`${performanceId}hint`} className={styles['hint']}>
          {hintOf(performanceOptions, value.performance)}
        </small>
      </div>

      <p
        id={statusId}
        className={styles['status']}
        role="status"
        data-testid={appearanceTestIds.effectStatus}
      >
        {describeEffect(value, status)}
      </p>
    </section>
  );
}
