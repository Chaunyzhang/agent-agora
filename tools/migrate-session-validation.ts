// One-time offline operation. Never invoked by the product or the runtime.
// Use only on a stopped, backed-up set of databases. No paths are rebound.
import { lstatSync } from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { key } from "../product/store.ts";

const [directory, mode, ...args] = process.argv.slice(2);
const approved = mode === "--apply" ? args.shift() : undefined;
const [source,...rest] = args;
if (!directory || !["--check","--apply"].includes(mode) || rest.length ||
    (source !== undefined && !["--standalone","--before-workspaces"].includes(source))) throw new Error("invalid_arguments");
const state = lstatSync(directory);
if (!state.isDirectory() || (state.mode & 0o077) || state.uid !== process.getuid?.()) {
  throw new Error("private_directory_required");
}
const file = join(directory,"runtime.sqlite3"), productFile = join(directory,"product.sqlite3");
if (!lstatSync(file).isFile()) throw new Error("runtime_file_required");
const productEntry = lstatSync(productFile,{throwIfNoEntry:false});
if (source === "--standalone" ? productEntry !== undefined : !productEntry?.isFile()) throw new Error("check_database_set");
function verifiedTables(db: DatabaseSync) {
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error("integrity_check_failed");
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r=>r.name);
}

const db = new DatabaseSync(file,{readOnly:mode === "--check"});
let product: DatabaseSync | undefined;
try {
  db.exec(mode === "--check" ? "BEGIN" : "BEGIN EXCLUSIVE");
  if (verifiedTables(db).join(",") !== "runs,sessions") throw new Error("expected_unmigrated_runtime");
  db.prepare("SELECT released_at,release_ref FROM runs LIMIT 0").get();
  const bindings = db.prepare(`SELECT session_id,instance_id,agent,adapter,cwd,external_ref
    FROM sessions ORDER BY session_id`).all();
  const sessions = new Map(bindings.map(s=>[String(s.session_id),s.instance_id]));
  const required = new Set<string>();
  let address: string | undefined;
  if (source !== "--standalone") {
    product = new DatabaseSync(productFile,{readOnly:true});
    product.exec("BEGIN");
    const tables = verifiedTables(product);
    if (!source && !tables.includes("session_creations")) throw new Error("receipts_table_missing");
    const expected = source ? "letters,owner,stars,turns" : "letters,owner,session_creations,stars,turns,workspace_roots";
    if (tables.join(",") !== expected) throw new Error("check_database_set");
    const owner = product.prepare("SELECT address FROM owner WHERE id=1").get()?.address;
    if (typeof owner !== "string") throw new Error("owner_missing");
    address = owner;
    if (!source) {
      const receipts = product.prepare("SELECT session_id,instance_id,request_id,confirmed FROM session_creations");
      for (const row of receipts.iterate()) {
        const id = key("session",owner,String(row.request_id));
        if (row.session_id !== id) throw new Error("binding_mismatch");
        if (!sessions.has(id) && !row.confirmed) continue; // Interrupted before a binding existed.
        if (sessions.get(id) !== row.instance_id) throw new Error("binding_mismatch");
        required.add(id);
      }
    }
  }
  const unmanaged = [...sessions.keys()].filter(id=>!required.has(id));
  // Unmanaged sessions can legitimately have product history. Surface those
  // references for verification without inferring ownership from activity.
  const referenced = new Set(product?.prepare("SELECT peer FROM turns UNION SELECT peer FROM stars UNION SELECT peer FROM letters")
    .all().map(r=>r.peer));
  const roots = new Set(!source && product ? product.prepare("SELECT root FROM workspace_roots").all().map(r=>r.root) : []);
  for (const {session_id,cwd} of bindings) {
    if (roots.has(cwd) || String(cwd).endsWith(sep+"workspaces"+sep+session_id)) referenced.add(session_id);
  }
  const review = unmanaged.filter(id=>referenced.has(id));
  const plan = key("validation",JSON.stringify([source,address,bindings,unmanaged,review]));
  if (mode === "--apply") {
    if (approved !== plan) throw new Error("plan_mismatch");
    db.exec("CREATE TABLE session_validation (session_id TEXT PRIMARY KEY REFERENCES sessions(session_id)) STRICT");
    const mark = db.prepare("INSERT INTO session_validation(session_id) VALUES (?)");
    for (const id of required) mark.run(id);
  }
  db.exec("COMMIT");
  console.log(JSON.stringify({mode,plan,sessions:sessions.size,required:required.size,unmanaged,review}));
} finally { product?.close(); db.close(); }
