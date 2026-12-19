// @ts-check
// Read-only discovery in the trusted desktop process. Do not search PATH, run
// discovery commands or resolve packages against an Agent's working directory.
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/** @param {unknown} value */
export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** @param {string} path */
export function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  return digest([path, stat.dev, stat.ino, stat.birthtimeNs].map(String));
}

/** @param {string} path */
export function trustedParent(path) {
  for (let dir = path; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (stat.uid !== process.getuid?.() && stat.uid !== 0)) return false;
    // A sticky system temp directory protects this user's entry. Homebrew
    // directories on macOS may be writable by the local admin group.
    if (!(stat.uid === 0 && (stat.mode & 0o1000)) &&
        ((stat.mode & 0o002) || ((stat.mode & 0o020) &&
          !(process.platform === "darwin" && stat.gid === 80 && (dir === "/opt/homebrew" || dir.startsWith("/opt/homebrew/")))))) return false;
    if (dirname(dir) === dir) return true;
  }
}

/** @param {string} path */
function program(path, executable = true) {
  try {
    if (!isAbsolute(path) || !trustedParent(realpathSync.native(dirname(path)))) return;
    const target = realpathSync.native(path);
    if (target.includes("/_npx/") || target.includes(":") || !trustedParent(dirname(target))) return;
    const stat = lstatSync(target, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o022n) ||
        (Number(stat.uid) !== process.getuid?.() && stat.uid !== 0n)) return;
    accessSync(target, executable ? constants.X_OK : constants.R_OK);
    return { target, id: digest([identity(target), String(stat.size), String(stat.mtimeNs)]) };
  } catch { return; }
}

/** @param {string} name @param {string[]} roots */
function installed(name, roots) {
  for (const root of roots) {
    const found = program(join(root, name));
    if (found) return found;
  }
}

// npm installs the JS front end even when the optional platform package is
// absent. Pin the native executable itself so a new package lookup cannot
// silently switch an existing session's CLI.
/** @param {string} path */
function codexCli(path) {
  const entry = program(path);
  if (!entry?.target.endsWith("/@openai/codex/bin/codex.js")) return entry;
  const platform = process.platform + "-" + process.arch;
  const target = (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  const root = dirname(dirname(entry.target));
  for (const pkg of [join(root, "node_modules/@openai/codex-" + platform),
                     join(dirname(root), "codex-" + platform), root]) {
    const binary = program(join(pkg, "vendor", target, "bin/codex"));
    if (binary) return binary;
  }
}

// This entry belongs to the running product revision. Check it alongside
// the selected executables on every fresh discovery, including relay checks.
const entry = join(import.meta.dirname, "codex-readonly.mjs");
const installedEntry = program(entry);
function currentEntry() {
  return installedEntry?.target === entry && program(entry)?.id === installedEntry.id;
}

/**
 * Only trusted application installation options. No renderer-supplied paths.
 * @typedef {{nodePath?:string, codexAcpPath?:string, codexPath?:string}} Installation
 * @param {Installation} options
 */
export function installation(options) {
  const user = userInfo();
  const system = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(user.homedir, ".local/bin")];
  const node = options.nodePath !== undefined ? program(options.nodePath)
    : process.versions.electron ? installed("node", system) : program(process.execPath);
  const modules = join(import.meta.dirname, "../node_modules");
  const platform = process.platform + "-" + process.arch;
  const sdk = program(join(modules, "@anthropic-ai/claude-agent-sdk/sdk.mjs"), false);
  const claude = program(join(modules, "@anthropic-ai/claude-agent-sdk-" + platform, "claude"));
  const bins = [join(modules, ".bin"), ...system];
  const bridge = options.codexAcpPath !== undefined ? program(options.codexAcpPath) : installed("codex-acp", bins);
  const candidates = options.codexPath !== undefined ? [options.codexPath] :
    [...system, join(modules, ".bin")].map(path => join(path, "codex"));
  const cli = candidates.map(codexCli).find(Boolean);
  const claudeProfile = sdk && claude && {
    id: digest([sdk.id, claude.id]),
    config: { adapter: /** @type {const} */ ("claude-sdk"), executable: claude.target,
      env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
  };
  const codexProfile = bridge && cli && currentEntry() ? {
    id: digest([bridge.id, cli.id]),
    config: { adapter: /** @type {const} */ ("acp"), agent: "codex", command: bridge.target, args: [],
      env: { CODEX_PATH: cli.target, INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
        CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled" }) } },
  } : undefined;
  return { node, profiles: { claude: claudeProfile, codex: codexProfile } };
}

// The selected programs and read-only intent are stable. The native profile
// name is per launch so a workspace's named profile cannot contribute grants.
/** @param {NonNullable<ReturnType<typeof installation>["profiles"]["codex"]>["config"]} config */
export function codexLaunch(config) {
  if (!currentEntry()) throw new Error("installation_unavailable");
  return { ...config, env: { ...config.env,
    HUBDEK_CODEX_CLI: config.env.CODEX_PATH, CODEX_PATH: entry,
    INITIAL_AGENT_MODE: "permission-profile:hubdek-" + randomUUID(),
  } };
}

/** @param {string} node */
export function environment(node) {
  const user = userInfo();
  return { HOME: user.homedir, USER: user.username, LANG: "en_US.UTF-8",
    PATH: [dirname(node), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":") };
}
