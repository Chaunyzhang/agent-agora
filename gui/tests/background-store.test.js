// 聊天背景图片的隔离测试。只读写本次临时目录，不启动 Electron。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { backgroundStore, isBackgroundId } from "../background-store.js";

const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
  "1f15c4890000000d49444154789c6360f8cff0000003010100c9fe92ef0000000049454e44ae426082", "hex");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "hubdek-background-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.message, code);
  return true;
});

test("取消选择时什么也不写", async t => {
  const root = temp(t);
  const store = backgroundStore(() => join(root, "profile"));
  for (const answer of [null, undefined, "", "relative/a.png", 1]) {
    assert.equal(await store.pick(async () => answer), null);
  }
  assert.deepEqual(readdirSync(root), []);
});

test("选中的图片复制进用户目录，页面只拿到编号，按编号取回原样内容", async t => {
  const root = temp(t);
  const source = join(root, "我的图片.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const id = await store.pick(async () => source);
  assert.ok(isBackgroundId(id), id);
  assert.doesNotMatch(id, /我的图片|png|\//, "编号不带原文件名或路径");
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${id}.png`]);
  if (process.platform !== "win32") assert.equal(statSync(join(profile, "backgrounds", `${id}.png`)).mode & 0o777, 0o600);
  const image = await store.open(id);
  assert.equal(image.type, "image/png");
  assert.ok(image.data.equals(png));
  assert.ok(existsSync(source), "不动原文件");
});

test("只认图片文件头，不看扩展名；超出 8 MB 或不是文件一律拒绝，不留下文件", async t => {
  const root = temp(t);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const text = join(root, "fake.png");
  writeFileSync(text, "not an image");
  await rejects(store.pick(async () => text), "background_unsupported");
  const big = join(root, "big.png");
  writeFileSync(big, png);
  truncateSync(big, 8 * 1024 * 1024 + 1);
  await rejects(store.pick(async () => big), "background_too_large");
  const folder = join(root, "folder.png");
  mkdirSync(folder);
  await rejects(store.pick(async () => folder), "background_unsupported");
  await rejects(store.pick(async () => join(root, "missing.png")), "background_unreadable");
  assert.equal(existsSync(profile), false);

  const renamed = join(root, "photo.txt");
  writeFileSync(renamed, jpeg);
  const id = await store.pick(async () => renamed);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${id}.jpg`]);
  assert.equal((await store.open(id)).type, "image/jpeg");
});

test("再选一张时只留新图，旧编号取不到", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const store = backgroundStore(() => join(root, "profile"));
  const first = await store.pick(async () => source);
  const second = await store.pick(async () => source);
  assert.notEqual(first, second);
  assert.equal(await store.open(first), null);
  assert.ok(await store.open(second));
  assert.deepEqual(readdirSync(join(root, "profile", "backgrounds")), [`${second}.png`]);
});

test("取图只认编号格式，路径、文件名和其他文件一律取不到", async t => {
  const root = temp(t);
  const profile = join(root, "profile");
  writeFileSync(join(root, "secret.png"), png);
  mkdirSync(join(profile, "backgrounds"), { recursive: true });
  writeFileSync(join(profile, "appearance.json"), "{}");
  writeFileSync(join(profile, "backgrounds", "image-0123456789abcdef.txt"), png);
  const store = backgroundStore(() => profile);
  for (const id of ["../secret", "../appearance.json", "image-0123456789abcdef", "image-0123456789abcdef.png",
    "image-0123456789ABCDEF", "image-123", "secret", "", null, undefined, {}]) {
    assert.equal(await store.open(id), null, String(id));
  }
  writeFileSync(join(profile, "backgrounds", "image-0123456789abcdef.png"), "not an image");
  assert.equal(await store.open("image-0123456789abcdef"), null, "内容不是图片时不提供");
  assert.equal(readFileSync(join(profile, "appearance.json"), "utf8"), "{}");
});

test("用户目录无效时报固定代码，不写当前工作目录", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  for (const directory of [() => "", () => "relative-profile", () => undefined]) {
    const store = backgroundStore(directory);
    await rejects(store.pick(async () => source), "background_unsaved");
    assert.equal(await store.open("image-0123456789abcdef"), null);
  }
  assert.equal(existsSync("relative-profile"), false);
});
