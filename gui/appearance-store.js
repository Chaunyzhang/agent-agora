// 外观偏好只保存在本机 Electron 用户目录。不接触产品数据，也不接受页面给出的文件名或路径。
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// 主进程只核对结构和编号格式，不核对具体有哪些选项。是否认识某个编号由页面按登记清单判断，
// 编号只用于在页面自带的选项中选择，这里不按它加载任何文件。
const scalars = ["theme", "layout", "effect", "performance", "shell", "background"];
const fields = [...scalars, "pages"];
const version = 2;
const maxPages = 32;
const idPattern = /^[a-z][a-z0-9-]{0,31}$/;
const file = "appearance.json";
// 对外只给固定代码，不带系统错误原文或路径。
const fail = code => new Error(code);

const isId = value => typeof value === "string" && idPattern.test(value);
const plain = input => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const proto = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
};
// 只读自有的数据属性，不执行调用方的取值函数。
const own = (input, key) => Object.getOwnPropertyDescriptor(input, key)?.value;

// 单个页面的视图和配色，恰好两个字段。
function checkPage(input) {
  if (!plain(input) || Reflect.ownKeys(input).length !== 2) throw fail("invalid_request");
  const view = own(input, "view");
  const palette = own(input, "palette");
  if (!isId(view) || !isId(palette)) throw fail("invalid_request");
  return { view, palette };
}

function checkPages(input) {
  if (!plain(input)) throw fail("invalid_request");
  const keys = Reflect.ownKeys(input);
  if (keys.length > maxPages) throw fail("invalid_request");
  const result = {};
  for (const key of keys) {
    if (!isId(key)) throw fail("invalid_request");
    result[key] = checkPage(own(input, key));
  }
  return result;
}

// 只认恰好这几个字段的普通对象。多余字段直接拒绝，不裁剪后保存。
export function checkAppearance(input) {
  if (!plain(input) || Reflect.ownKeys(input).length !== fields.length) throw fail("invalid_request");
  const result = {};
  for (const field of scalars) {
    const value = own(input, field);
    if (!isId(value)) throw fail("invalid_request");
    result[field] = value;
  }
  result.pages = checkPages(own(input, "pages"));
  return result;
}

// 读取时一个页面的视图和配色各自核对：格式相符的一项照常交给页面，另一项损坏或多出字段只丢弃那一项并标出。
// 两项都不可用时整页丢弃。写入仍由 checkPage 要求恰好两项。
function readPage(input) {
  if (!plain(input)) return { page: null, dropped: true };
  const page = {};
  let dropped = false;
  for (const key of Reflect.ownKeys(input)) {
    const value = own(input, key);
    if ((key === "view" || key === "palette") && isId(value)) page[key] = value;
    else dropped = true;
  }
  return Object.keys(page).length ? { page, dropped } : { page: null, dropped: true };
}

// 读取已存文件时逐项核对。格式不符或不属于外观偏好的内容丢弃并标出，其余各项照常交给页面。
// 从未保存过的项不出现，由页面用默认值补齐。
function readStored(input) {
  if (!plain(input)) throw fail("appearance_unreadable");
  const value = {};
  let dropped = false;
  for (const key of Reflect.ownKeys(input)) {
    const item = own(input, key);
    if (key === "version") {
      if (!Number.isSafeInteger(item) || item < 1) dropped = true;
    } else if (scalars.includes(key)) {
      if (isId(item)) value[key] = item;
      else dropped = true;
    } else if (key === "pages" && plain(item)) {
      const pages = {};
      let count = 0;
      for (const page of Reflect.ownKeys(item)) {
        const read = isId(page) && count < maxPages ? readPage(own(item, page)) : { page: null, dropped: true };
        if (read.dropped) dropped = true;
        if (read.page) {
          pages[page] = read.page;
          count += 1;
        }
      }
      value.pages = pages;
    } else {
      dropped = true;
    }
  }
  return { value, dropped };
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
      if (error?.code === "ENOENT") return { value: {}, dropped: false };
      throw fail("appearance_unreadable");
    }
    try {
      return readStored(JSON.parse(text));
    } catch {
      // 整份无法解析的文件原样保留，由页面回到默认值并提示，下次保存时整份替换。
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
      await writeFile(draft, JSON.stringify({ version, ...value }) + "\n", { mode: 0o600, flag: "wx" });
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
