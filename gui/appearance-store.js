// 外观偏好只保存在本机 Electron 用户目录。不接触产品数据，也不接受页面给出的文件名或路径。
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const options = {
  theme: ["light", "dark"],
  layout: ["standard", "compact"],
  effect: ["css", "canvas", "webgl", "auto"],
  performance: ["auto", "eco", "balanced", "high"],
};
const fields = Object.keys(options);
const defaults = { theme: "light", layout: "standard", effect: "css", performance: "auto" };
const file = "appearance.json";
// 对外只给固定代码，不带系统错误原文或路径。
const fail = code => new Error(code);

// 只认恰好四个字段的普通对象。多余字段直接拒绝，不裁剪后保存。
export function checkAppearance(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw fail("invalid_request");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw fail("invalid_request");
  if (Reflect.ownKeys(input).length !== fields.length) throw fail("invalid_request");
  const result = {};
  for (const field of fields) {
    // 只读自有的数据属性，不执行调用方的取值函数。
    const slot = Object.getOwnPropertyDescriptor(input, field);
    if (typeof slot?.value !== "string" || !options[field].includes(slot.value)) throw fail("invalid_request");
    result[field] = slot.value;
  }
  return result;
}

// directory 在每次读写时取值，由主进程提供 Electron 的 userData 目录。
export function appearanceStore(directory) {
  // 读写按调用顺序排队，连续保存时较早的值不会后落盘。
  let tail = Promise.resolve();
  const queue = task => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
  const home = () => {
    const folder = directory();
    // 相对路径会落到当前工作目录，可能是产品数据目录。
    if (typeof folder !== "string" || !isAbsolute(folder)) throw fail("appearance_unavailable");
    return folder;
  };

  async function load() {
    let text;
    try {
      text = await readFile(join(home(), file), "utf8");
    } catch (error) {
      // 从未保存过属于正常情况。读取不创建目录或文件。
      if (error?.code === "ENOENT") return { ...defaults };
      throw fail("appearance_unreadable");
    }
    try {
      return checkAppearance(JSON.parse(text));
    } catch {
      // 损坏的文件原样保留，由页面回到默认值并提示，下次保存时整份替换。
      throw fail("appearance_unreadable");
    }
  }

  async function store(value) {
    let draft;
    try {
      const folder = home();
      await mkdir(folder, { recursive: true, mode: 0o700 });
      // 先写同目录的临时文件再改名。中途失败时上一份完整偏好仍在。
      draft = join(folder, `${file}.${randomUUID()}.tmp`);
      await writeFile(draft, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
      await rename(draft, join(folder, file));
    } catch {
      if (draft) await rm(draft, { force: true }).catch(() => {});
      throw fail("appearance_unsaved");
    }
    return { ...value };
  }

  return {
    // 参数个数也在这里核对，主进程把页面传来的参数原样交入。
    async read(...args) {
      if (args.length) throw fail("invalid_request");
      return queue(load);
    },
    async save(...args) {
      if (args.length !== 1) throw fail("invalid_request");
      // 入队前完成校验并取值，调用方之后改动原对象不影响落盘内容。
      const value = checkAppearance(args[0]);
      return queue(() => store(value));
    },
  };
}
