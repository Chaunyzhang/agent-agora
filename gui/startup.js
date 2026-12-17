import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { brand, dataHome } from "../naming.ts";

export function desktopHome(cwd = process.cwd(), env = process.env) {
  // npm --prefix gui start 会把工作目录切换到 gui，产品服务从上一级启动。
  return dataHome(cwd === import.meta.dirname ? dirname(cwd) : cwd, env);
}

export function configureDesktop(app) {
  app.name = brand;
  // Electron 的偏好目录独立于后台数据目录。显式指定的配置和已有的新偏好优先。
  const base = app.getPath("appData");
  const current = join(base, brand);
  if (app.commandLine.hasSwitch("user-data-dir") || app.getPath("userData") !== current) return;
  const prior = join(base, "agent-agora");
  if (!lstatSync(prior, { throwIfNoEntry: false })?.isDirectory() ||
      lstatSync(join(current, "Preferences"), { throwIfNoEntry: false })) return;

  const defaultSession = app.getPath("sessionData") === current;
  app.setPath("userData", prior);
  if (defaultSession) app.setPath("sessionData", prior);
}
