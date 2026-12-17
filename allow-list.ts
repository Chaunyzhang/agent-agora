import type { Authenticate } from "./gateway-server.ts";
import { prefix } from "./naming.ts";

type Entry = { from: string; read: string[]; write: string[]; readSent?: string[] };

export function allowList(entries: ReadonlyMap<string, Entry>): Authenticate {
  return request => {
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const entry = token && entries.get(token);
    if (!entry) return null;
    return {
      from: entry.from,
      allow(op, to) {
        if (entries.get(token) !== entry) return false;
        return (op === "read" || op === "live" ? entry.read : entry.write).includes(to);
      },
      allowSent: from => entries.get(token) === entry && entry.readSent?.includes(from) === true,
    };
  };
}

export function parseAllowList(raw: string | undefined): Authenticate {
  const addresses = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === "string");
  try {
    const config = JSON.parse(raw ?? "");
    const entries = new Map(Object.entries<Entry>(config));
    if (!Array.isArray(config) && entries.size && [...entries].every(([token, entry]) =>
      /^\S+$/.test(token) && typeof entry.from === "string" && addresses(entry.read) && addresses(entry.write) &&
      (entry.readSent === undefined || addresses(entry.readSent)))) {
      return allowList(entries);
    }
  } catch { /* Never include credentials in configuration errors. */ }
  throw new Error(prefix + "ACCESS requires a JSON map of bearer tokens to { from, read, write }");
}
