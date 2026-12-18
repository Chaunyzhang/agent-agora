import { dirname } from "node:path";
import { brand, dataHome } from "../naming.ts";

export function desktopHome(cwd = process.cwd(), env = process.env) {
  // npm --prefix gui start 会把工作目录切换到 gui，产品服务从上一级启动。
  return dataHome(cwd === import.meta.dirname ? dirname(cwd) : cwd, env);
}

export function configureDesktop(app) {
  app.name = brand;
}
