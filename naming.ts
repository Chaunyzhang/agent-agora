import { lstatSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const brand = "Hubdek";
export const slug = "hubdek";
const legacy = "agora";
export type McpName = typeof slug | typeof legacy;

type Env = Readonly<NodeJS.ProcessEnv>;
export const prefix = slug.toUpperCase() + "_";
const oldPrefix = legacy.toUpperCase() + "_";

// Never silently combine different data roots, grants or credentials.
export function setting(key: string, env: Env = process.env) {
  const current = env[prefix + key], prior = env[oldPrefix + key];
  if (current !== undefined && prior !== undefined && current !== prior) throw new Error("conflicting_configuration");
  return current ?? prior;
}

export function mcpAccess(env: Env = process.env) {
  const url = setting("MCP_URL", env), token = setting("MCP_TOKEN", env);
  // An endpoint supplied under one name must never receive the other's token.
  for (const p of [prefix, oldPrefix]) {
    if ((env[p + "MCP_URL"] === undefined) !== (env[p + "MCP_TOKEN"] === undefined)) {
      throw new Error("incomplete_mcp_access");
    }
  }
  return { url: url ?? "", token: token ?? "" };
}

export function dataHome(base = process.cwd(), env: Env = process.env) {
  const override = setting("HOME", env);
  if (override !== undefined) {
    if (!override.trim()) throw new Error("invalid_home");
    return resolve(base, override);
  }
  const current = resolve(base, "." + slug), prior = resolve(base, "." + legacy);
  if (!lstatSync(prior, { throwIfNoEntry: false })) return current;
  if (lstatSync(current, { throwIfNoEntry: false })) throw new Error("ambiguous_home");
  return prior;
}

// Choose once per data directory. Changing an environment key must not change
// the names in restored tool permissions or the input hash of an earlier run.
export function mcpProfile(directory: string): { name: McpName; initialize?(): void } {
  const leaf = basename(resolve(directory));
  if (leaf === "." + legacy) return { name: legacy };
  if (leaf === "." + slug) return { name: slug };
  // Only new custom homes need a marker. Leave pre-existing databases alone.
  const marker = join(directory, "." + slug + "-mcp");
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile()) throw new Error("invalid_mcp_profile");
    return { name: slug };
  }
  if (lstatSync(join(directory, "runtime.sqlite3"), { throwIfNoEntry: false })) return { name: legacy };
  // Call after the application has checked ownership and acquired the database locks.
  return { name: slug, initialize: () => writeFileSync(marker, "", { flag: "wx", mode: 0o600 }) };
}
