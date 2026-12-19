// @ts-check
// The desktop can inspect a native selection without loading the service or
// opening its database. Both processes pin and recheck the same directory.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, sep } from "node:path";

/** @param {string} location */
export function identify(location) {
  const root = realpathSync.native(location);
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error("invalid_workspace");
  return { location, root, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(":") };
}

/** @param {ReturnType<typeof identify>} expected */
export function check(expected) {
  try {
    const actual = identify(expected.location);
    return actual.root === expected.root && actual.identity === expected.identity ? "ready" : "changed";
  } catch { return "unavailable"; }
}

/** @param {ReturnType<typeof identify>} value @param {string} data */
export function allowed(value, data) {
  return isAbsolute(value.location) && value.root !== sep && value.root !== data &&
    !value.root.startsWith(data + sep) && !data.startsWith(value.root + sep);
}
