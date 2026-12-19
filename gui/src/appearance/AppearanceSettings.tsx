/**
 * 外观设置。结构、皮肤、疏密、本页视图、本页配色、聊天背景、执行状态效果、性能偏好分别选择。
 *
 * 受控组件，只通过 onChange 交回新的取值，不读写任何存储，也不接触桌面接口。
 * 皮肤和疏密用按钮，其余用原生下拉框，全部可以用键盘操作。
 * 本页视图和本页配色只改当前页面的记录，其他页面的选择不变。当前页面只登记了一种视图时不显示视图选择。
 */
import { useId, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement } from 'react';

import { describeEffect } from './effects/describe.ts';
import { readEffectStatus, subscribeEffectStatus } from './effects/status.ts';
import {
  appearanceLabels,
  appearanceTestIds,
  backgroundImageHint,
  backgroundOptions,
  effectOptions,
  hintOf,
  layoutOptions,
  optionTestId,
  paletteLabel,
  paletteOptions,
  performanceOptions,
  shellOptions,
  themeOptions,
  viewLabel,
} from './options.ts';
import {
  isBackgroundImage,
  isBackgroundName,
  isEffectChoice,
  isPaletteName,
  isPerformanceChoice,
  isShellName,
} from './types.ts';
import type { Appearance, BackgroundName, LayoutName, ThemeName } from './types.ts';
import styles from './AppearanceSettings.module.css';

/** 页面登记的一种视图。 */
export interface AppearanceView {
  readonly value: string;
  readonly label: string;
}

/** 当前页面。本页视图和配色写到这个页面的记录里；还没有记录时视图用该页默认视图。 */
export interface AppearancePage {
  readonly id: string;
  readonly label: string;
  /** 默认视图。 */
  readonly view: string;
  /** 本页登记的全部视图，顺序与登记一致。 */
  readonly views: readonly AppearanceView[];
}

export interface AppearanceSettingsProps {
  value: Appearance;
  page: AppearancePage;
  onChange: (value: Appearance) => void;
  /** 请上层打开系统文件窗口选聊天背景图片。选好后由上层改写取值。 */
  onPickImage: () => void;
}

export function AppearanceSettings({ value, page, onChange, onPickImage }: AppearanceSettingsProps): ReactElement {
  const id = useId();
  const status = useSyncExternalStore(subscribeEffectStatus, readEffectStatus, readEffectStatus);
  const shellId = `${id}shell`;
  const paletteId = `${id}palette`;
  const viewId = `${id}view`;
  const backgroundId = `${id}background`;
  const look = value.pages[page.id];
  const palette = look?.palette ?? 'skin';
  const current = look?.view ?? page.view;
  const themeId = `${id}theme`;
  const layoutId = `${id}layout`;
  const effectId = `${id}effect`;
  const performanceId = `${id}performance`;
  const statusId = `${id}status`;

  function pickShell(event: ChangeEvent<HTMLSelectElement>): void {
    const shell = event.target.value;
    if (isShellName(shell) && shell !== value.shell) onChange({ ...value, shell });
  }

  function pickView(event: ChangeEvent<HTMLSelectElement>): void {
    const next = event.target.value;
    if (next === current || !page.views.some((option) => option.value === next)) return;
    onChange({ ...value, pages: { ...value.pages, [page.id]: { view: next, palette } } });
  }

  function pickPalette(event: ChangeEvent<HTMLSelectElement>): void {
    const next = event.target.value;
    if (!isPaletteName(next) || next === palette) return;
    onChange({ ...value, pages: { ...value.pages, [page.id]: { view: current, palette: next } } });
  }

  function pickBackground(event: ChangeEvent<HTMLSelectElement>): void {
    const background = event.target.value;
    if ((isBackgroundName(background) || isBackgroundImage(background)) && background !== value.background) {
      onChange({ ...value, background });
    }
  }
  const image = isBackgroundImage(value.background);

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

      {page.views.length > 1 ? (
        <div className={styles['row']}>
          <label htmlFor={viewId} className={styles['label']}>
            {viewLabel(page.label)}
          </label>
          <select
            id={viewId}
            className={styles['select']}
            value={current}
            data-testid={appearanceTestIds.view}
            onChange={pickView}
          >
            {page.views.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <div className={styles['row']}>
        <label htmlFor={paletteId} className={styles['label']}>
          {paletteLabel(page.label)}
        </label>
        <select
          id={paletteId}
          className={styles['select']}
          value={palette}
          aria-describedby={`${paletteId}hint`}
          data-testid={appearanceTestIds.palette}
          onChange={pickPalette}
        >
          {paletteOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <small id={`${paletteId}hint`} className={styles['hint']}>
          {hintOf(paletteOptions, palette)}
        </small>
      </div>

      <div className={styles['row']}>
        <label htmlFor={backgroundId} className={styles['label']}>
          {appearanceLabels.background}
        </label>
        <select
          id={backgroundId}
          className={styles['select']}
          value={value.background}
          aria-describedby={`${backgroundId}hint`}
          data-testid={appearanceTestIds.background}
          onChange={pickBackground}
        >
          {backgroundOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          {image ? <option value={value.background}>{appearanceLabels.image}</option> : null}
        </select>
        <button
          type="button"
          className={styles['pick']}
          data-testid={appearanceTestIds.pickImage}
          onClick={onPickImage}
        >
          {appearanceLabels.pickImage}
        </button>
        <small id={`${backgroundId}hint`} className={styles['hint']}>
          {image ? backgroundImageHint : hintOf(backgroundOptions, value.background as BackgroundName)}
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
