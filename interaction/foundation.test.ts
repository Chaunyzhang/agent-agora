import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const rules = readFileSync(join(root, "AGENTS.md"), "utf8").split("## 底层实现已锁止")[1].split("\n## ")[0];
const files = [...rules.matchAll(/`([\w./-]+\.ts)`/g)].map(match => match[1]).sort();
const sources = new Map(files.map(file => [file, readFileSync(join(root, file))]));

test("锁止清单和 33 个底层文件与验收基线一致", () => {
  assert.equal(sources.size, 33);
  const hash = createHash("sha256");
  for (const [file, source] of sources) hash.update(file).update("\0").update(source).update("\0");
  assert.equal(hash.digest("hex"), "014b6b8b3c594d1a471b2ac7d16f759f8e2cd4793abb73f6acc59f61555e175b",
    "请核对授权范围与锁止标签对应的差异，禁止自动更新摘要。");
});

// Check file edges, including type imports, re-exports and literal dynamic imports.
function checkImports(modules: ReadonlyMap<string, Buffer>) {
  const checked = new Set<string>();
  function visit(file: string, chain: string[]) {
    if (checked.has(file)) return;
    const source = modules.get(file);
    const path = [...chain, file];
    assert.ok(source, "依赖未锁止文件 " + path.join(" → "));
    assert.ok(!chain.includes(file), "循环依赖 " + path.join(" → "));
    for (const { fileName } of ts.preProcessFile(source.toString(), true, true).importedFiles) {
      if (fileName.startsWith(".")) visit(posix.join(posix.dirname(file), fileName), path);
    }
    checked.add(file);
  }
  for (const file of modules.keys()) visit(file, []);
}

test("底层的相对路径依赖全部受保护且无循环", () => checkImports(sources));

test("锁止检查会拒绝跨层引用和多文件循环", () => {
  const sample = new Map([
    ["a.ts", Buffer.from('import type { B } from "./b.ts"')],
    ["b.ts", Buffer.from('export * from "./c.ts"')],
  ]);
  assert.throws(() => checkImports(sample), /依赖未锁止文件 a.ts → b.ts → c.ts/);
  sample.set("c.ts", Buffer.from('import("./a.ts")'));
  assert.throws(() => checkImports(sample), /循环依赖 a.ts → b.ts → c.ts → a.ts/);
});
