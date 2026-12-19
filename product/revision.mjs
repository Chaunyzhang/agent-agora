// 只对随产品交付的服务端源码取一次摘要。进程启动后固定，热替换磁盘文件不会改变运行中的版本。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const hash = createHash("sha256");
for (const dir of ["", "agent", "agent/adapters", "application", "interaction", "interaction/actions", "product"]) {
  for (const file of readdirSync(join(root, dir), { withFileTypes: true }).filter(item =>
    item.isFile() && /\.(?:ts|mjs|js)$/.test(item.name) && !/(?:^live|\.live|\.test|-fixture)\./.test(item.name)
  ).map(item => item.name).sort()) {
    const name = join(dir, file);
    hash.update(name).update("\0").update(readFileSync(join(root, name))).update("\0");
  }
}
export const productRevision = hash.digest("hex");
