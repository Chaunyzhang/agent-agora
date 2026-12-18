import { resolve } from "node:path";

export const brand = "Hubdek";
export const slug = brand.toLowerCase();
export const prefix = brand.toUpperCase() + "_";
type Env = Readonly<NodeJS.ProcessEnv>;

export function setting(key: string, env: Env = process.env) {
  return env[prefix + key];
}

export function mcpAccess(env: Env = process.env) {
  const url = setting("MCP_URL", env), token = setting("MCP_TOKEN", env);
  if ((url === undefined) !== (token === undefined)) throw new Error("incomplete_mcp_access");
  return { url: url ?? "", token: token ?? "" };
}

export function dataHome(base = process.cwd(), env: Env = process.env) {
  const home = setting("HOME", env) ?? "." + slug;
  if (!home.trim()) throw new Error("invalid_home");
  return resolve(base, home);
}
