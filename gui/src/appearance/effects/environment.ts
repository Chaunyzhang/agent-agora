/**
 * 宿主运行环境的浏览器实现。
 *
 * 只读取局部挂载点所在文档的可见性、尺寸和系统动效偏好，不接触桌面接口。
 * 画布只挂在传入的 surface 里，外层容器始终保留。
 */
import type { EffectCanvas } from './contract.ts';
import type { HostEnvironment } from './host.ts';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * @param root 装饰区域的外层元素，用来量尺寸和判断是否在视口内。
 * @param surface 画布的局部挂载点。
 */
export function createBrowserEnvironment(root: HTMLElement, surface: HTMLElement): HostEnvironment {
  const page = root.ownerDocument;
  const view = page.defaultView ?? window;
  const motion = view.matchMedia(REDUCED_MOTION);
  let onScreen = true;

  return {
    now: () => view.performance.now(),
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => {
      view.cancelAnimationFrame(handle);
    },
    capabilities: () => ({
      canvas2d: 'CanvasRenderingContext2D' in view,
      webgl: 'WebGLRenderingContext' in view,
    }),
    measure: () => ({
      width: root.clientWidth,
      height: root.clientHeight,
      pixelRatio: view.devicePixelRatio,
    }),
    visible: () => page.visibilityState === 'visible' && onScreen,
    reducedMotion: () => motion.matches,
    createCanvas: (): EffectCanvas => {
      const canvas = page.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      surface.appendChild(canvas);
      return canvas;
    },
    watch(onChange) {
      const notify = (): void => {
        onChange();
      };
      page.addEventListener('visibilitychange', notify);
      motion.addEventListener('change', notify);
      // 窗口缩放或换到另一块屏幕时像素比例会变，区域的 CSS 尺寸却不变，单靠尺寸观察收不到。
      view.addEventListener('resize', notify);
      const resize = new view.ResizeObserver(notify);
      resize.observe(root);
      const intersection = new view.IntersectionObserver((entries) => {
        for (const entry of entries) onScreen = entry.isIntersecting;
        onChange();
      });
      intersection.observe(root);
      return () => {
        page.removeEventListener('visibilitychange', notify);
        motion.removeEventListener('change', notify);
        view.removeEventListener('resize', notify);
        resize.disconnect();
        intersection.disconnect();
      };
    },
  };
}
