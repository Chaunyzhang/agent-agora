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

// 原测试断言“再选一张时只留新图”，选图当时就删旧图。复审 04 指出这会在新偏好写好前删掉旧配置引用的图片。
// 同一保护（旧编号最终取不到、只留新图）改为在偏好写好、commit 之后核对。
test("再选一张时先暂存不删旧图；偏好写好并 commit 后才回收旧图，旧编号取不到", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const first = await store.pick(async () => source);
  await store.commit(first);
  const second = await store.pick(async () => source);
  assert.notEqual(first, second);
  assert.ok(await store.open(first), "偏好写好前旧图仍可取");
  assert.deepEqual(readdirSync(join(profile, "backgrounds")).sort(), [`${first}.png`, `${second}.png`].sort());
  await store.commit(second);
  assert.equal(await store.open(first), null);
  assert.ok(await store.open(second));
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${second}.png`]);
});

test("取消选择不影响已保存的图片和之后的回收", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const kept = await store.pick(async () => source);
  await store.commit(kept);
  assert.equal(await store.pick(async () => null), null);
  await store.commit(kept);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${kept}.png`]);
  assert.ok(await store.open(kept));
});

test("写偏好失败或两次写入之间退出：旧配置仍能取到原图；下次写好偏好后才回收未被引用的暂存图", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const old = await store.pick(async () => source);
  await store.commit(old);
  // 选了新图，但偏好没有写成（写失败或进程在两次写入之间退出），因此没有 commit。
  const staged = await store.pick(async () => source);
  assert.ok(await store.open(old), "旧配置引用的图片仍在");
  assert.ok(await store.open(staged));
  // 重开：新进程不知道上次暂存过什么，仍按已落盘的偏好显示旧图。
  const reopened = backgroundStore(() => profile);
  assert.ok(await reopened.open(old), "重开后旧配置仍能显示原图");
  // 之后某次偏好写好（例如改了主题，背景仍是旧图），未被引用的暂存图才回收。
  await reopened.commit(old);
  assert.ok(await reopened.open(old));
  assert.equal(await reopened.open(staged), null);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${old}.png`]);
});

test("连续选图：先选的那张写好偏好时，稍后选好、尚未保存的那张保留；后一张写好后回收前一张", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const store = backgroundStore(() => profile);
  const old = await store.pick(async () => source);
  await store.commit(old);
  const [a, b, c] = [await store.pick(async () => source), await store.pick(async () => source),
    await store.pick(async () => source)];
  // 页面按选择先后保存：a 先写好。
  await store.commit(a);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")).sort(), [a, b, c].map(id => `${id}.png`).sort());
  // c 写好时，比它早选的 b 已被取代，一并回收。
  await store.commit(c);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${c}.png`]);
  // 回收按调用顺序排队：同时提出的两次回收不会让较早的一次删掉较新的图。
  const d = await store.pick(async () => source);
  const e = await store.pick(async () => source);
  await Promise.all([store.commit(d), store.commit(e)]);
  assert.deepEqual(readdirSync(join(profile, "backgrounds")), [`${e}.png`]);
});

test("回收只删本模块管理的图片和遗留的临时文件，目录里的其他文件一律保留", async t => {
  const root = temp(t);
  const source = join(root, "a.png");
  writeFileSync(source, png);
  const profile = join(root, "profile");
  const folder = join(profile, "backgrounds");
  mkdirSync(join(folder, "image-1111111111111111.png"), { recursive: true });
  const unrelated = ["notes.txt", "image-0123456789abcdef.txt", "image-0123456789abcdef.png.bak", "photo.png",
    "image-0123456789ABCDEF.png", "image-0123456789abcdef.oops.tmp"];
  for (const name of unrelated) writeFileSync(join(folder, name), png);
  // 上次进程写到一半留下的临时文件，和一张已不被引用的旧图。
  const stale = ["image-2222222222222222.0f8fad5b-d9cb-469f-a165-70867728950e.tmp", "image-3333333333333333.webp"];
  for (const name of stale) writeFileSync(join(folder, name), png);
  const store = backgroundStore(() => profile);
  const id = await store.pick(async () => source);
  await store.commit(id);
  assert.deepEqual(readdirSync(folder).sort(),
    [...unrelated, "image-1111111111111111.png", `${id}.png`].sort());
  // 背景改回内置底纹：不再引用的图片回收，其他文件仍保留。
  await store.commit("plain");
  assert.deepEqual(readdirSync(folder).sort(), [...unrelated, "image-1111111111111111.png"].sort());
  for (const name of unrelated) assert.ok(readFileSync(join(folder, name)).equals(png), name);
});

test("回收不报错：目录不存在或用户目录无效时什么也不做", async t => {
  const root = temp(t);
  for (const directory of [() => join(root, "missing"), () => "", () => "relative-profile", () => undefined]) {
    await backgroundStore(directory).commit("image-0123456789abcdef");
  }
  assert.deepEqual(readdirSync(root), []);
  assert.equal(existsSync("relative-profile"), false);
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
