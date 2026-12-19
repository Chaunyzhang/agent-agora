/**
 * 导入边界检查的实现，只供同目录的 boundaries.test.ts 使用。
 * 落实《Hubdek 桌面前端工程骨架与验收方案》第 5 节“自动检查”一行。
 *
 * 入口取自真实文件：package.json 的 main、主进程里 webPreferences.preload 的写法、index.html 的脚本，
 * 再补上 src 下的全部源码。每个文件用 TypeScript 语法树找出导入，注释不产生语法节点，不会被误认。
 * 每处导入先解析到实际文件，再按文件所在目录判断是否允许。别名、类型导入、再导出和动态导入走同一套规则。
 *
 * 只看 gui 目录。文件树只接受 gui 内的相对路径，指向 gui 以外的导入只比对路径，从不打开。
 * node_modules 同样不打开，包只按名字对照 package.json 的声明。
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { posix, resolve } from "node:path";
import ts from "typescript";

// ---------------------------------------------------------------------------
// 结果
// ---------------------------------------------------------------------------

export type Rule =
  | "entry" // 入口缺失或写法无法识别
  | "unresolved" // 找不到实际文件、未声明的包、非字面量路径、语法错误
  | "outside" // 越出 gui 目录
  | "layer" // 越层引用、反向依赖、宿主与页面互相导入、文件没有归属
  | "cross-feature" // 功能之间互相导入
  | "type-only" // model 对桌面契约只能引用类型
  | "package" // 该位置不允许的包或内置模块
  | "test-fixture" // 生产入口引入测试
  | "effect" // 效果实现的隔离
  | "cycle" // 循环导入
  | "bridge"; // 越权使用 window.hubdek

export type ImportKind = "static" | "type" | "reexport" | "dynamic" | "require";

export interface Problem {
  readonly rule: Rule;
  /** 相对 gui 的路径。 */
  readonly file: string;
  /** 从 1 起算。0 表示问题不对应具体某一行。 */
  readonly line: number;
  readonly message: string;
}

export interface CheckedImport {
  readonly from: string;
  readonly kind: ImportKind;
  /** 源码里写的路径。不是字符串字面量时为 undefined。 */
  readonly specifier: string | undefined;
  /** 实际指向：文件路径（gui 以外的以 ../ 开头）、包名或内置模块名。无法确定时为 undefined。 */
  readonly to: string | undefined;
}

export interface Report {
  readonly problems: readonly Problem[];
  readonly entries: { readonly main: string; readonly preload: readonly string[]; readonly page: readonly string[] };
  /** 实际解析并检查过的生产源码。 */
  readonly files: readonly string[];
  readonly imports: readonly CheckedImport[];
}

export function formatProblem({ rule, file, line, message }: Problem): string {
  return `[${rule}] ${file}${line > 0 ? `:${line}` : ""} ${message}`;
}

// ---------------------------------------------------------------------------
// 文件树
// ---------------------------------------------------------------------------

/** 路径一律相对 gui 根目录，用正斜杠，根目录是空串。 */
export interface Tree {
  kind(path: string): "file" | "directory" | undefined;
  read(path: string): string | undefined;
  list(path: string): string[];
}

/** 只看得见 gui 目录的磁盘文件树。 */
export function diskTree(directory: string): Tree {
  const base = resolve(directory);
  const known = new Map<string, "file" | "directory" | undefined>([["", "directory"]]);
  // 路径逐段核对后才接触磁盘：空段、"."、".." 和反斜杠都过不了，也就走不出 gui。
  // 依赖目录、构建产物和点开头的条目不是源码，同样当作不存在。
  const visible = (path: string): boolean =>
    !path.includes("\\") &&
    path !== "dist" &&
    !path.startsWith("dist/") &&
    path.split("/").every(part => part !== "" && !part.startsWith(".") && part !== "node_modules");
  const kind = (path: string): "file" | "directory" | undefined => {
    if (known.has(path)) return known.get(path);
    let found: "file" | "directory" | undefined;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (visible(path) && kind(parent) === "directory") {
      // lstat 不跟随符号链接。链接既不算文件也不算目录，它指向哪里都不去查看。
      const stat = lstatSync(resolve(base, path), { throwIfNoEntry: false });
      found = stat?.isFile() ? "file" : stat?.isDirectory() ? "directory" : undefined;
    }
    known.set(path, found);
    return found;
  };
  return {
    kind,
    read: path => (kind(path) === "file" ? readFileSync(resolve(base, path), "utf8") : undefined),
    list: path =>
      kind(path) === "directory"
        ? readdirSync(resolve(base, path))
            .filter(name => kind(path === "" ? name : `${path}/${name}`) !== undefined)
            .sort()
        : [],
  };
}

/** 内存里的文件树，用来伪造违规样例。键是相对路径，值是文件内容。 */
export function memoryTree(files: Readonly<Record<string, string>>): Tree {
  const paths = Object.keys(files);
  const under = (path: string): string[] => {
    const prefix = path === "" ? "" : `${path}/`;
    return paths.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
  };
  return {
    kind: path => (Object.hasOwn(files, path) ? "file" : under(path).length > 0 ? "directory" : undefined),
    read: path => (Object.hasOwn(files, path) ? files[path] : undefined),
    list: path => [...new Set(under(path).map(rest => rest.split("/")[0] ?? rest))].sort(),
  };
}

function filesUnder(tree: Tree, directory: string): string[] {
  return tree.list(directory).flatMap(name => {
    const path = `${directory}/${name}`;
    return tree.kind(path) === "directory" ? filesUnder(tree, path) : [path];
  });
}

// ---------------------------------------------------------------------------
// 按目录位置分配职责
// ---------------------------------------------------------------------------

const client = "src/desktop/client.ts";
const contract = "src/desktop/contract.ts";
const effects = "src/appearance/effects/";
const effectManifest = `${effects}manifest.ts`;
const effectContract = `${effects}contract.ts`;
const iconComponent = "src/ui/Icon.tsx";
const iconSprite = "icons.svg";
const bridgeName = "hubdek";
const uiPackages = ["react", "react-dom"];

/** 主进程允许的三个外部依赖。只按路径放行，从不打开。 */
export const hostExternals: readonly string[] = [
  "../naming.ts",
  "../product/client.mjs",
  "../product/local-launch.mjs",
];

/**
 * 第 5 节依赖图：每个模块可以直接导入的其他模块，类型导入同样受限。
 * 模块内部互相导入不在此列。features 以具体功能为单位，功能之间另行禁止。
 * src/desktop 下除 contract.ts 以外的文件都算 desktop/client 一侧。
 */
const allowed: Readonly<Record<string, readonly string[]>> = {
  app: ["features", "model", "desktop/client", "appearance", "ui"],
  features: ["model", "ui", "appearance"],
  model: ["desktop/contract"],
  "desktop/client": ["desktop/contract"],
  "desktop/contract": [],
  ui: [],
  appearance: [],
};

const scripts = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** 测试与夹具按位置和命名识别。最后一项是由 Electron 直接运行的窗口测试脚本。 */
const testFiles = [
  /(?:^|\/)(?:tests|__tests__|fixtures?)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(?:^|[/.-])fixtures?\.[cm]?[jt]sx?$/,
  /\.(?:renderer|live|managed)\.cjs$/,
];
const isTest = (path: string): boolean => testFiles.some(pattern => pattern.test(path));

/**
 * 文件归属只由所在目录决定。src 以外的生产文件属于桌面宿主，其中被声明为 preload 的是预加载脚本。
 * 返回 "src" 表示文件在 src 下却不属于任何模块目录。
 */
function homeOf(path: string, preloads: ReadonlySet<string>): string {
  if (isTest(path)) return "test";
  const [top, layer = "", third, fourth] = path.split("/");
  if (top !== "src") return preloads.has(path) ? "preload" : "main";
  if (third === undefined) return "src";
  if (layer === "features") return fourth === undefined ? "src" : `features/${third}`;
  if (layer === "desktop") return path === contract ? "desktop/contract" : "desktop/client";
  return Object.hasOwn(allowed, layer) ? layer : "src";
}

const group = (home: string): string => (home.startsWith("features/") ? "features" : home);

// ---------------------------------------------------------------------------
// 从语法树取出导入、桌面桥的使用和预加载入口
// ---------------------------------------------------------------------------

interface Found {
  readonly kind: ImportKind;
  readonly line: number;
  readonly specifier: string | undefined;
}

interface Mention {
  readonly line: number;
  readonly text: string;
}

interface PreloadRef extends Mention {
  /** 相对所在文件目录的路径。写法认不出时为 undefined。 */
  readonly path: string | undefined;
}

interface Analysis {
  readonly imports: readonly Found[];
  readonly bridge: readonly Mention[];
  readonly preloads: readonly PreloadRef[];
  readonly syntax: string | undefined;
}

const named = (name: ts.PropertyName, text: string): boolean =>
  (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === text;

/** 认得 join(import.meta.dirname, "a", "b")，以及 __dirname、resolve 的同形写法。 */
function joinedPath(value: ts.Expression, source: ts.SourceFile): string | undefined {
  if (!ts.isCallExpression(value)) return undefined;
  const callee = value.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  const [base, ...rest] = value.arguments;
  if ((name !== "join" && name !== "resolve") || base === undefined || rest.length === 0) return undefined;
  const from = base.getText(source);
  if (from !== "import.meta.dirname" && from !== "__dirname") return undefined;
  return rest.every(ts.isStringLiteralLike) ? rest.map(part => part.text).join("/") : undefined;
}

function analyse(path: string, text: string): Analysis {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const imports: Found[] = [];
  const bridge: Mention[] = [];
  const preloads: PreloadRef[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const brief = (node: ts.Node): string => {
    const flat = node.getText(source).replace(/\s+/g, " ");
    return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
  };
  const add = (node: ts.Node, kind: ImportKind, target: ts.Node | undefined): void => {
    const literal = target !== undefined && ts.isStringLiteralLike(target) ? target.text : undefined;
    imports.push({ kind, line: lineOf(node), specifier: literal });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      // import { type A } 在运行时仍保留为一次导入，只有整句 import type 才算类型导入。
      add(node, node.importClause?.isTypeOnly === true ? "type" : "static", node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined) add(node, node.isTypeOnly ? "type" : "reexport", node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (ts.isExternalModuleReference(reference)) add(node, node.isTypeOnly ? "type" : "require", reference.expression);
    } else if (ts.isImportTypeNode(node)) {
      // 类型位置上的 import("x").T 和 typeof import("x")。
      add(node, "type", ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) add(node, "dynamic", node.arguments[0]);
      else if (ts.isIdentifier(callee) && callee.text === "require") add(node, "require", node.arguments[0]);
      else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isMetaProperty(callee.expression) &&
        callee.name.text.startsWith("glob")
      ) {
        // import.meta.glob 一次带入一批文件，无法逐个核对。
        add(node, "dynamic", undefined);
      }
    } else if (ts.isPropertyAssignment(node) && named(node.name, "preload")) {
      preloads.push({ line: lineOf(node), text: brief(node), path: joinedPath(node.initializer, source) });
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "preload") {
      preloads.push({ line: lineOf(node), text: brief(node), path: undefined });
    }
    // 名为 hubdek 的标识符或字符串字面量，覆盖 window.hubdek、window["hubdek"]、解构和全局声明。
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === bridgeName) {
      bridge.push({ line: lineOf(node), text: brief(node.parent) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // 语法错误会让语法树残缺，导入可能漏看，所以单独报出。
  const errors =
    (source as unknown as { readonly parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
  const first = errors[0];
  const syntax =
    first === undefined
      ? undefined
      : `第 ${source.getLineAndCharacterOfPosition(first.start).line + 1} 行：${ts.flattenDiagnosticMessageText(first.messageText, " ")}`;
  return { imports, bridge, preloads, syntax };
}

function scriptSources(html: string): string[] {
  const visible = html.replace(/<!--[\s\S]*?-->/g, "");
  const tags = visible.matchAll(/<script\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi);
  return [...tags].map(match => match[1] ?? match[2] ?? "");
}

// ---------------------------------------------------------------------------
// 解析到实际路径
// ---------------------------------------------------------------------------

type Target =
  | { readonly kind: "file" | "outside"; readonly path: string }
  | { readonly kind: "builtin" | "package"; readonly name: string }
  | { readonly kind: "missing"; readonly reason: string };

interface Link extends Found {
  readonly target: Target;
}

const opaque: Target = { kind: "missing", reason: "导入目标不是单个字符串字面量路径，实际文件无法核对" };

/** 交给 TypeScript 的虚拟根。它只看得到这个前缀下的路径，gui 以外的位置一律不存在。 */
const root = "/gui";

function createResolver(tree: Tree, configError: (reason: string) => void): (from: string, specifier: string) => Target {
  const escapes: string[] = [];
  const local = (path: string): string | undefined => {
    if (path === root) return "";
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
    // 逐级向上找 node_modules 是正常探测。其余落在 gui 以外的探测说明别名指向了外面。
    if (!path.includes("/node_modules")) escapes.push(path);
    return undefined;
  };
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: true,
    getCurrentDirectory: () => root,
    readDirectory: () => [],
    fileExists: path => {
      const inside = local(path);
      return inside !== undefined && tree.kind(inside) === "file";
    },
    directoryExists: path => {
      const inside = local(path);
      return inside !== undefined && tree.kind(inside) === "directory";
    },
    readFile: path => {
      const inside = local(path);
      return inside === undefined ? undefined : tree.read(inside);
    },
  };

  // 别名以 tsconfig.json 为准：类型检查要求页面用到的别名都在这里声明。
  const configPath = `${root}/tsconfig.json`;
  const parsed = ts.parseConfigFileTextToJson(configPath, tree.read("tsconfig.json") ?? "{}");
  if (parsed.error !== undefined) configError(ts.flattenDiagnosticMessageText(parsed.error.messageText, " "));
  const options = ts.parseJsonConfigFileContent(parsed.config ?? {}, host, root, undefined, configPath).options;
  options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;

  // 扩展名补全、目录入口、tsconfig 的 paths 和 package.json 的 imports 都交给 TypeScript。
  const probe = (from: string, name: string): Target | undefined => {
    escapes.length = 0;
    const found = ts.resolveModuleName(name, `${root}/${from}`, options, host).resolvedModule?.resolvedFileName;
    const inside = found === undefined ? undefined : local(found);
    if (inside !== undefined) return { kind: "file", path: inside };
    const escaped = escapes[0];
    return escaped === undefined ? undefined : { kind: "outside", path: posix.relative(root, escaped) };
  };

  return (from, specifier) => {
    // electron 在 Electron 自带的 Node 里算内置模块。这里一律按包处理，结论不随运行环境变化。
    const electron = specifier === "electron" || specifier.startsWith("electron/");
    if (!electron && isBuiltin(specifier)) return { kind: "builtin", name: specifier };
    if (specifier === "" || specifier.startsWith("/")) {
      return { kind: "missing", reason: "空路径或绝对路径导入无法核对，请改用相对路径" };
    }
    if (/^\.\.?(?:\/|$)/.test(specifier)) {
      // Vite 的 ?url、?raw 等后缀不改变所指文件。
      const plain = specifier.replace(/\?.*$/, "");
      const path = posix.join(posix.dirname(from), plain);
      // 越出 gui 的路径到此为止，不交给文件树，也不交给 TypeScript。
      if (path === ".." || path.startsWith("../")) return { kind: "outside", path };
      // 写明的路径本身是文件时就是它。Node 和 Vite 都如此，不会把 a.js 换成 a.ts。
      if (tree.kind(path) === "file") return { kind: "file", path };
      return probe(from, plain) ?? { kind: "missing", reason: "找不到实际模块文件" };
    }
    const aliased = probe(from, specifier);
    if (aliased !== undefined) return aliased;
    const parts = specifier.split("/");
    return { kind: "package", name: specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier) };
  };
}

// ---------------------------------------------------------------------------
// 检查
// ---------------------------------------------------------------------------

const verbs: Readonly<Record<ImportKind, string>> = {
  static: "导入",
  type: "类型导入",
  reexport: "再导出",
  dynamic: "动态导入",
  require: "require",
};

function wording(link: Link): string {
  const written = link.specifier === undefined ? "（非字面量）" : `"${link.specifier}"`;
  const target = link.target;
  const actual = target.kind === "file" || target.kind === "outside" ? `（实际 ${target.path}）` : "";
  return `${verbs[link.kind]} ${written}${actual}`;
}

const destination = (target: Target): string | undefined =>
  target.kind === "missing" ? undefined : target.kind === "file" || target.kind === "outside" ? target.path : target.name;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

function readJson(text: string | undefined): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(text ?? ""));
  } catch {
    return {};
  }
}

const localVersion = /^(?:(?:file|link|portal|workspace):|\.{1,2}\/|\/|~\/)/;
const remote = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** 深度优先找回边。同一个环以字典序最小的文件为起点，只报一次。 */
function findCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const found = new Map<string, string[]>();
  const visit = (node: string): void => {
    state.set(node, "open");
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!state.has(next)) visit(next);
      else if (state.get(next) === "open") {
        const loop = stack.slice(stack.indexOf(next));
        const start = loop.indexOf([...loop].sort()[0] ?? next);
        const ordered = [...loop.slice(start), ...loop.slice(0, start)];
        found.set(ordered.join("\n"), ordered);
      }
    }
    stack.pop();
    state.set(node, "done");
  };
  for (const node of [...graph.keys()].sort()) if (!state.has(node)) visit(node);
  return [...found.values()];
}

export function checkBoundaries(tree: Tree): Report {
  const problems: Problem[] = [];
  const report = (rule: Rule, file: string, line: number, message: string): void => {
    problems.push({ rule, file, line, message });
  };

  // 依赖声明。包只按名字核对，指向本地路径的依赖等于一个看不见的别名，直接拒绝。
  const pkg = readJson(tree.read("package.json"));
  const runtime = new Map(Object.entries(asRecord(pkg.dependencies)));
  const declared = new Map([...Object.entries(asRecord(pkg.devDependencies)), ...runtime]);
  for (const [name, version] of declared) {
    if (typeof version === "string" && localVersion.test(version)) {
      report("outside", "package.json", 0, `依赖 ${name} 指向本地路径 ${version}，包名会成为绕过目录边界的别名`);
    }
  }

  const resolveImport = createResolver(tree, reason => {
    report("unresolved", "tsconfig.json", 0, `tsconfig.json 无法解析，别名不能按构建配置核对：${reason}`);
  });

  // 从入口出发，沿每一种导入走到所有能到达的 gui 内源码。测试文件只记录这条边，不再深入。
  const analyses = new Map<string, Analysis>();
  const links = new Map<string, Link[]>();
  const scan = (start: string): void => {
    const pending = [start];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const from = next;
      const text = links.has(from) ? undefined : tree.read(from);
      if (text === undefined) continue;
      const analysis = analyse(from, text);
      const out = analysis.imports.map(
        (found): Link => ({
          ...found,
          target: found.specifier === undefined ? opaque : resolveImport(from, found.specifier),
        }),
      );
      analyses.set(from, analysis);
      links.set(from, out);
      for (const { target } of out) {
        if (target.kind === "file" && scripts.test(target.path) && !isTest(target.path)) pending.push(target.path);
      }
    }
  };

  // 主进程入口。
  const main = posix.normalize(typeof pkg.main === "string" ? pkg.main : "index.js");
  const mainFound = tree.kind(main) === "file";
  if (mainFound) scan(main);
  else report("entry", "package.json", 0, `main 指向的主进程入口 ${main} 不存在`);

  // 预加载脚本不经导入装载，入口从主进程侧 webPreferences.preload 的写法里取。
  const preloads = new Set<string>();
  const declarations = [...analyses]
    .filter(([path]) => !path.startsWith("src/"))
    .flatMap(([path, analysis]) => analysis.preloads.map(ref => ({ path, ref })));
  for (const { path, ref } of declarations) {
    const target = ref.path === undefined ? undefined : posix.join(posix.dirname(path), ref.path);
    if (target === undefined) {
      report("entry", path, ref.line, `无法识别预加载入口的写法：${ref.text}。请写成 join(import.meta.dirname, "文件名")`);
    } else if (tree.kind(target) === "file") preloads.add(target);
    else report("entry", path, ref.line, `预加载入口 ${target} 不存在或不在 gui 内`);
  }
  if (mainFound && declarations.length === 0) {
    report("entry", main, 0, "主进程侧没有声明 webPreferences.preload，预加载入口无法核对");
  }
  for (const path of preloads) scan(path);

  // 页面入口。
  const page: string[] = [];
  const sources = scriptSources(tree.read("index.html") ?? "");
  if (sources.length === 0) report("entry", "index.html", 0, "index.html 不存在或没有脚本，页面入口无法核对");
  for (const source of sources) {
    const path = remote.test(source) ? undefined : posix.normalize(source.replace(/[?#].*$/, "").replace(/^\/+/, ""));
    if (path !== undefined && path.startsWith("src/") && scripts.test(path) && tree.kind(path) === "file") page.push(path);
    else report("entry", "index.html", 0, `页面入口 ${source} 必须是 src 内实际存在的本地模块`);
  }
  for (const path of page) scan(path);

  // src 下尚未接入入口的源码同样受约束。
  for (const path of filesUnder(tree, "src")) if (scripts.test(path) && !isTest(path)) scan(path);

  const home = (path: string): string => homeOf(path, preloads);
  // 效果实现：登记清单按需加载的绘制模块。
  const implementations = new Set(
    (links.get(effectManifest) ?? []).flatMap(({ kind, target }) =>
      kind === "dynamic" && target.kind === "file" && target.path.startsWith(effects) ? [target.path] : [],
    ),
  );

  const judge = (from: string, link: Link): readonly [Rule, string] | undefined => {
    const side = home(from);
    const inPage = side !== "main" && side !== "preload";
    const target = link.target;

    if (target.kind === "missing") return ["unresolved", target.reason];

    if (target.kind === "outside") {
      if (side === "main" && hostExternals.includes(target.path)) return undefined;
      return ["outside", `越出 gui 目录。只有主进程侧可以直接导入 ${hostExternals.join("、")}`];
    }

    if (target.kind === "builtin") {
      if (side === "preload") return ["package", "预加载脚本只能取用 electron"];
      if (inPage) return ["package", "页面在沙箱中运行，不得导入 Node 内置模块"];
      return target.name === "node:test" ? ["test-fixture", "生产代码不得引入测试运行器"] : undefined;
    }

    if (target.kind === "package") {
      const name = target.name;
      if (side === "preload") return name === "electron" ? undefined : ["package", "预加载脚本只能取用 electron"];
      if (!declared.has(name)) return ["unresolved", "找不到实际模块文件，也不是 package.json 声明的依赖"];
      if (!inPage) return undefined;
      if (name === "electron") return ["package", `页面不得导入 electron，桌面能力只经 ${client} 取得`];
      if (!runtime.has(name)) return ["package", "页面只能导入 package.json 的 dependencies 中声明的运行时依赖"];
      const plain = side === "model" || side.startsWith("desktop/") || implementations.has(from);
      if (plain && uiPackages.includes(name)) {
        return ["package", `${implementations.has(from) ? "效果实现" : side} 不依赖界面库，不得导入 ${name}`];
      }
      return undefined;
    }

    const to = target.path;
    const dest = home(to);
    if (dest === "test") return ["test-fixture", "生产入口不得引入测试或测试夹具"];
    if (side === "preload") return ["layer", "预加载脚本只能取用 electron，不得导入其他文件"];
    if (side === "main") {
      if (dest === "main") return undefined;
      return dest === "preload"
        ? ["layer", "预加载脚本只由 webPreferences.preload 装载，主进程不得导入"]
        : ["layer", "桌面宿主不得导入页面源码"];
    }

    // 以下都是页面一侧。
    if (from === iconComponent && to === iconSprite) {
      return link.kind === "static" ? undefined : ["layer", `${iconSprite} 只能作为静态资源用 import 引用`];
    }
    if (!to.startsWith("src/")) {
      return ["layer", `页面只能导入 src 内的文件，唯一例外是 ${iconComponent} 静态引用 ${iconSprite}`];
    }
    // 没有归属的文件按文件报一次，这里不再逐条导入重复。
    if (side !== dest && side !== "src") {
      const a = group(side);
      const b = group(dest);
      if (a === "features" && b === "features") {
        const [mine, theirs] = [side.slice(9), dest.slice(9)];
        return ["cross-feature", `功能 ${mine} 不得导入功能 ${theirs}，跨功能的组合与跳转交给 src/app 的回调`];
      }
      const may = allowed[a] ?? [];
      if (!may.includes(b)) {
        const label = (allowed[b] ?? []).includes(a) ? "反向依赖" : "越层引用";
        const list = may.length > 0 ? may.join("、") : "无，只能导入本模块内的文件";
        return ["layer", `${label}：${side} 不得导入 ${dest === "src" ? "没有归属的文件" : dest}。${side} 可以直接导入的模块：${list}`];
      }
    }
    if (side === "model" && dest === "desktop/contract" && link.kind !== "type") {
      return ["type-only", "model 对桌面契约只引用类型，请改用 import type 或 export type"];
    }
    if (implementations.has(to) && !(from === effectManifest && link.kind === "dynamic")) {
      return ["effect", `效果实现只能由登记清单 ${effectManifest} 按需加载`];
    }
    if (implementations.has(from) && to !== effectContract) {
      return ["effect", `效果实现只能依赖绘制契约 ${effectContract} 和绘制库，不能导入上层、其他效果或登记清单`];
    }
    return undefined;
  };

  for (const [from, out] of links) {
    for (const link of out) {
      const verdict = judge(from, link);
      if (verdict !== undefined) report(verdict[0], from, link.line, `${wording(link)}：${verdict[1]}`);
    }
  }

  for (const [path, analysis] of analyses) {
    if (analysis.syntax !== undefined) {
      report("unresolved", path, 0, `源码有语法错误，导入无法完整核对（${analysis.syntax}）`);
    }
    if (!path.startsWith("src/")) continue;
    // 不含导入的 .d.ts 只是环境声明，可以直接放在 src 下。
    if (home(path) === "src" && !(path.endsWith(".d.ts") && analysis.imports.length === 0)) {
      report("layer", path, 0, "文件没有归属：src 下的源码须放在 app、desktop、model、features/<功能>、ui、appearance 之一");
    }
    if (path === client) continue;
    for (const mention of analysis.bridge) {
      const rule = `页面内只有 ${client} 可以读取 window.hubdek，其余位置使用注入的接口`;
      report("bridge", path, mention.line, `越权使用桌面桥 ${mention.text}：${rule}`);
    }
  }

  // 循环按全部导入计算。类型导入不影响运行顺序，但同样说明两个文件互相依赖。
  const graph = new Map(
    [...links].map(([from, out]): [string, string[]] => [
      from,
      [...new Set(out.flatMap(({ target }) => (target.kind === "file" && links.has(target.path) ? [target.path] : [])))].sort(),
    ]),
  );
  for (const loop of findCycles(graph)) {
    const first = loop[0] ?? "";
    report("cycle", first, 0, `循环导入：${[...loop, first].join(" → ")}。类型导入、再导出和动态导入同样计入`);
  }

  problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return {
    problems,
    entries: { main, preload: [...preloads].sort(), page },
    files: [...links.keys()].sort(),
    imports: [...links].flatMap(([from, out]) =>
      out.map(link => ({ from, kind: link.kind, specifier: link.specifier, to: destination(link.target) })),
    ),
  };
}
