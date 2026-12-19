// Offline only. Never infer intent from an old request or synthesize tool reports.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activitySchema, toolSchema } from "../product/activity.ts";
import { key } from "../product/store.ts";

export function migrateProduct(directory: string, apply: boolean) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) || dir.uid !== process.getuid?.()) throw Error("private_directory_required");
  if (lstatSync(join(directory,"product.sock"), {throwIfNoEntry:false})) throw Error("stop_service_first");
  const handles: DatabaseSync[] = [];
  function open(file: string) {
    const path = join(directory, file);
    for (const suffix of ["", "-shm", "-wal", "-journal"]) {
      const s = lstatSync(path + suffix, {throwIfNoEntry:false});
      if (!s && suffix) continue;
      if (!s?.isFile() || s.nlink !== 1 || s.uid !== dir.uid) throw Error("unsafe_database");
    }
    const db = new DatabaseSync(path,{readOnly: !apply});
    handles.push(db);
    db.exec("PRAGMA trusted_schema=OFF");
    db.exec(apply ? "BEGIN EXCLUSIVE" : "BEGIN");
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw Error("integrity_check_failed");
    return db;
  }

  const plan: string[] = [];
  try {
    const product = open("product.sqlite3");
    const owner = product.prepare("SELECT address FROM owner WHERE id=1").get()?.address;
    const columns = product.prepare("SELECT name FROM pragma_table_info('turns')").all().map(c=>c.name);
    const required = "request_id,peer,fingerprint,message_id,run_id,status,seq,created_at,reply_id,error,pending,large_body,publisher,notice";
    if (typeof owner !== "string" || ![required,required+",intent"].includes(columns.join(",")) ||
        product.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' OR type='view'").get()) throw Error("wrong_product_database");
    if (!columns.includes("intent")) plan.push("turns.intent");
    if (lstatSync(join(directory,"activity.sqlite3"),{throwIfNoEntry:false})) {
      const activity = open("activity.sqlite3");
      const tables = activity.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
      const hasTools = tables.some(t=>t.sql===toolSchema);
      const expected = activitySchema.filter(sql=>hasTools || sql!==toolSchema);
      if (tables.length!==expected.length || expected.some(sql=>!tables.some(t=>t.sql===sql)) ||
          activity.prepare("SELECT identity FROM owner WHERE id=1").get()?.identity!==key("activity-owner",owner)) {
        throw Error("wrong_activity_database");
      }
      if (!hasTools) {
        plan.push("tool_runs");
        if (apply) activity.exec(toolSchema);
      }
    }
    // Both steps are additive and idempotent. Validate both files before committing either.
    if (apply && plan.includes("turns.intent")) product.exec("ALTER TABLE turns ADD COLUMN intent TEXT");
    if (apply) for (const db of handles) db.exec("COMMIT");
    return plan;
  } finally {
    for (const db of handles) db.close();
  }
}

if (import.meta.main) {
  const [directory,mode,...extra] = process.argv.slice(2);
  if (!directory || !["--check","--apply"].includes(mode) || extra.length) throw Error("invalid_arguments");
  console.log(JSON.stringify(migrateProduct(directory, mode==="--apply")));
}
