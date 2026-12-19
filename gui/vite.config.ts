import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 只构建渲染页面。主进程、预加载和产品端入口保持原路径，不进入构建产物。
export default defineConfig({
  // 以本文件所在的 gui 目录为根，不随启动命令的工作目录变化。
  root: fileURLToPath(new URL(".", import.meta.url)),
  // 页面经 file:// 加载，脚本、样式和图片一律使用相对路径。
  base: "./",
  plugins: [react()],
  build: {
    // main.js 加载并核验的就是这个目录里的 index.html。
    outDir: "dist/renderer",
    emptyOutDir: true,
    // 运行环境固定为随 Electron 发布的 Chromium，不做语法降级。
    target: "esnext",
    // 页面的内容安全策略不放行 data: 和联网请求。
    // 小资源也输出为独立文件，不注入基于 fetch 的预加载兼容代码。
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
