// 聊天背景图片。用户在系统文件窗口里选图，主进程把它复制进 Electron 用户目录，页面只拿到不透明的编号。
// 页面通过应用专用的协议按编号取图，拿不到原始文件路径，也不能指定任何文件名。
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const backgroundScheme = "hubdek-media";
const folderName = "backgrounds";
const maxBytes = 8 * 1024 * 1024;
const idPattern = /^image-[0-9a-f]{16}$/;
const fail = code => new Error(code);

// 只认几种常见图片，按文件头判断，不看扩展名。
const kinds = [
  { ext: "png", type: "image/png", test: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: "jpg", type: "image/jpeg", test: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "gif", type: "image/gif", test: b => ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")) },
  { ext: "webp", type: "image/webp", test: b => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

export function isBackgroundId(value) {
  return typeof value === "string" && idPattern.test(value);
}

// 本模块管理的文件：图片本身和写入中的临时文件。目录里的其他文件一律不动。
const managedImage = /^(image-[0-9a-f]{16})\.(?:png|jpg|gif|webp)$/;
const managedDraft = /^(image-[0-9a-f]{16})\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

// directory 在每次调用时取值，由主进程提供 Electron 的 userData 目录。
export function backgroundStore(directory) {
  // 本进程选好、还没确认写进偏好的图片，按选择先后排列。回收时保留，以免连续选图时删掉稍后才保存的那张。
  const pending = [];
  // 回收按调用顺序排队，与偏好的保存顺序一致。
  let tail = Promise.resolve();
  const folder = () => {
    const home = directory();
    if (typeof home !== "string" || !isAbsolute(home)) throw fail("background_unavailable");
    return join(home, folderName);
  };

  // choose 打开系统文件窗口，返回用户选中的路径；取消时返回空。
  async function pick(choose) {
    const source = await choose();
    if (typeof source !== "string" || !isAbsolute(source)) return null;
    let data;
    try {
      const info = await stat(source);
      if (!info.isFile()) throw fail("background_unsupported");
      if (info.size > maxBytes) throw fail("background_too_large");
      data = await readFile(source);
    } catch (error) {
      throw fail(/^background_[a-z_]+$/.test(error?.message) ? error.message : "background_unreadable");
    }
    if (data.length > maxBytes) throw fail("background_too_large");
    const kind = kinds.find(item => item.test(data));
    if (!kind) throw fail("background_unsupported");
    const id = "image-" + randomBytes(8).toString("hex");
    // 先登记再写文件，回收看到写入中的临时文件时也会保留。
    pending.push(id);
    let draft;
    try {
      const target = folder();
      await mkdir(target, { recursive: true, mode: 0o700 });
      draft = join(target, `${id}.${randomUUID()}.tmp`);
      await writeFile(draft, data, { mode: 0o600, flag: "wx" });
      // 新图只暂存，不删旧图。旧图要等新偏好写好后由 commit 回收，写偏好失败时旧配置仍能显示原图。
      await rename(draft, join(target, `${id}.${kind.ext}`));
    } catch {
      if (draft) await rm(draft, { force: true }).catch(() => {});
      pending.splice(pending.indexOf(id), 1);
      throw fail("background_unsaved");
    }
    return id;
  }

  // 偏好写好后调用，saved 是已落盘的背景编号。回收被替换、不再引用的图片：
  // 保留已保存的这张，以及比它更晚选好、尚未保存的图片；比它早选的暂存图片已被取代，一并回收。
  // 只删本模块管理的图片和临时文件。回收失败不影响已保存的偏好，留到下次再收。
  function commit(saved) {
    const run = tail.then(async () => {
      const at = pending.indexOf(saved);
      if (at >= 0) pending.splice(0, at + 1);
      const keep = new Set([saved, ...pending]);
      let target;
      try {
        target = folder();
      } catch {
        return;
      }
      let entries;
      try {
        entries = await readdir(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const owner = (managedImage.exec(entry.name) ?? managedDraft.exec(entry.name))?.[1];
        if (owner && !keep.has(owner)) await rm(join(target, entry.name), { force: true }).catch(() => {});
      }
    });
    tail = run.catch(() => {});
    return run;
  }

  // 按编号取图。编号格式不符、文件不存在或不是认得的图片时返回空。
  async function open(id) {
    if (!isBackgroundId(id)) return null;
    try {
      const target = folder();
      const name = (await readdir(target)).find(entry => kinds.some(kind => entry === `${id}.${kind.ext}`));
      if (!name) return null;
      const data = await readFile(join(target, name));
      const kind = kinds.find(item => item.test(data));
      return kind ? { data, type: kind.type } : null;
    } catch {
      return null;
    }
  }

  return { pick, open, commit };
}
