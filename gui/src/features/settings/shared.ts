// 功能模块之间不互相导入。本机接入窗口用到的几项页面内约定与会话管理共用 ui/panel.ts 的同一份，这里原样转出。
export { pick, settle, useBoard, useLatest } from "../../ui/panel.ts";
