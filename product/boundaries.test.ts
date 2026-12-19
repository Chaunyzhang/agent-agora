import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { test } from "node:test";
import ts from "typescript";

// Only relative file dependencies are checked. Runtime behaviour needs separate tests.
function check(entry: string, source: (path: string) => string, done = new Set<string>(), parents: string[] = []) {
  if (done.has(entry)) return;
  const path = [...parents, entry];
  assert.ok(!parents.includes(entry), "循环引用 " + path.join(" → "));
  assert.doesNotMatch(entry, /(^|\/)(?:gui|fixtures|\.\.)\/|(?:\.test|\.live|\/live|-fixture)\.[cm]?[jt]s$/, path.join(" → "));
  for (const edge of ts.preProcessFile(source(entry), true, true).importedFiles) {
    if (edge.fileName.startsWith(".")) check(posix.join(posix.dirname(entry), edge.fileName), source, done, path);
  }
  done.add(entry);
}

test("产品入口无相对路径循环、GUI 或测试夹具依赖", () => {
  const read = (file:string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");
  check("product/server.ts", read);
  check("product/client.mjs", read);
  check("product/local-launch.mjs", read);
});

test("依赖检查能识别间接引入的夹具、真实联调入口与反向依赖", () => {
  for (const destination of ["./fixtures/fake.ts", "./sample.test.ts", "./accept.live.ts", "../gui/main.js", "./server.ts"]) {
    assert.throws(() => check("product/server.ts", file =>
      file.endsWith("server.ts") ? 'import "./child.ts"' : 'import("' + destination + '")'), /child\.ts/);
  }
});
