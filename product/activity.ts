import { randomUUID } from "node:crypto";
import { closeSync, linkSync, lstatSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { key, type Turn } from "./store.ts";
import type { ToolRun } from "./tool-activity.ts";

export type Attempt = {
  id: string; parent_id: string | null; from: string; to: string; action: "send" | "reply";
  delivery: "stored" | "unconfirmed" | "rejected" | "pending"; message_id: string | null; received: true | null;
  relay: "scheduled" | "appended" | "blocked" | "not_requested" | "unconfirmed" | "duplicate";
  reason: string | null; run_id: string | null; at: string;
};
export type ActivityScope = {
  tools?(snapshot: ToolRun): void;
  begin(parent_id: string | null, from: string, to: string, action: Attempt["action"]): string | undefined;
  update(id: string, patch: Partial<Pick<Attempt, "delivery" | "message_id" | "received" | "relay" | "reason" | "run_id">>): void;
  finish(rootConfirmed?: boolean): void;
};
type Activity = {
  state: "untracked" | "recording" | "closed" | "partial" | "unavailable";
  attempts: Attempt[]; unverified?: true; tools?: ToolRun[] | null;
};

const limit = 128;
export const toolSchema = `CREATE TABLE tool_runs (root TEXT NOT NULL, run TEXT NOT NULL, value TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(root, run)) STRICT, WITHOUT ROWID`;
export const activitySchema = [
  toolSchema,
  "CREATE TABLE owner (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL) STRICT",
  "CREATE TABLE roots (run TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL, count INTEGER) STRICT",
  `CREATE TABLE attempts (run TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(run, position)) STRICT, WITHOUT ROWID`,
];

// Publish only a committed, closed database. A concurrent creator wins without replacement.
function initialize(file: string, identity: string) {
  const temporary = file + ".init-" + randomUUID() + ".tmp";
  closeSync(openSync(temporary, "wx", 0o600));
  try {
    const db = new DatabaseSync(temporary, { timeout: 0 });
    try {
      db.exec("BEGIN EXCLUSIVE");
      for (const sql of activitySchema) db.exec(sql);
      db.prepare("INSERT INTO owner VALUES (1,?)").run(identity);
      db.exec("COMMIT");
    } finally { db.close(); }
    linkSync(temporary, file);
  } finally { unlinkSync(temporary); }
}

function connect(directory: string, owner: string) {
  const parent = lstatSync(directory), uid = process.getuid?.();
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077)) throw new Error("private_directory_required");
  const file = join(directory, "activity.sqlite3");
  const identity = key("activity-owner", owner);
  const sidecars = ["-wal", "-shm", "-journal"];
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    if (sidecars.some(s => lstatSync(file + s, { throwIfNoEntry: false }))) throw new Error("unsafe_activity_file");
    initialize(file, identity);
  }
  const main = lstatSync(file, { bigint: true });
  if (!main.isFile() || main.uid !== BigInt(uid) || (main.mode & 0o077n)) throw new Error("unsafe_activity_file");
  // A crash between link and unlink leaves exactly two names for the committed file.
  const sameFile = (path: string) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat?.dev === main.dev && stat.ino === main.ino;
  };
  const staged = /^activity\.sqlite3\.init-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
  const alias = main.nlink === 2n && readdirSync(directory)
    .filter(name => staged.test(name)).map(name => join(directory, name)).find(sameFile);
  if (main.nlink !== 1n && !alias) throw new Error("unsafe_activity_file");
  for (const suffix of sidecars) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077))) throw new Error("unsafe_activity_file");
  }
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
    if (objects.length !== activitySchema.length || activitySchema.some(sql => !objects.some(row => row.sql === sql)) ||
        db.prepare("SELECT identity FROM owner WHERE id=1").get()?.identity !== identity) {
      throw new Error("wrong_activity_database");
    }
    if (alias) {
      if (!sameFile(file) || !sameFile(alias)) throw new Error("unsafe_activity_file");
      unlinkSync(alias);
    }
    // Independent observations may have gaps after power loss. Avoid an fsync on each tool callback.
    db.exec("COMMIT; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
    return db;
  } catch (error) { db.close(); throw error; }
}

export function openActivity(directory: string, owner: string) {
  let db: DatabaseSync | undefined;
  let toolWrites = true;
  const active = new Set<string>();
  function close() {
    active.clear();
    try { db?.close(); } catch { /* The recorder remains unavailable. */ }
    db = undefined;
  }
  try { db = connect(directory, owner); } catch { close(); }

  // A storage fault disables this handle. Never retry an action or report it failed because recording failed.
  function guard<T>(operation: (connection: DatabaseSync) => T): T | undefined {
    if (db) try { return operation(db); } catch { close(); }
  }
  function binding(t: Turn) {
    return key("activity-root", owner, t.request_id, t.peer, t.message_id, t.run_id, t.fingerprint,
      String(t.seq), t.created_at ?? "", t.publisher);
  }
  function start(t: Turn): ActivityScope | undefined {
    return guard<ActivityScope | undefined>(db => {
      const run = t.run_id, root = binding(t);
      if (!t.seq || !t.created_at || !db.prepare(`INSERT INTO roots VALUES (?,?,'recording',NULL)
        ON CONFLICT(run) DO NOTHING`).run(run, root).changes) return;
      active.add(run);
      const entries = new Map<string, { position: number; attempt: Attempt }>();
      let partial = false, finished = false;
      function save(position: number, attempt: Attempt) {
        const value = JSON.stringify(attempt);
        db.prepare(`INSERT INTO attempts VALUES (?,?,?,?) ON CONFLICT(run,position)
          DO UPDATE SET value=excluded.value, digest=excluded.digest`)
          .run(run, position, value, key("activity-attempt", root, String(position), value));
        entries.set(attempt.id, { position, attempt });
      }
      return {
        tools(snapshot) {
          if (finished || !toolWrites || !active.has(run)) return;
          try {
            const value = JSON.stringify(snapshot);
            const digest = key("activity-tools",root,snapshot.run_id,value);
            db.prepare(`INSERT INTO tool_runs VALUES (?,?,?,?) ON CONFLICT(root,run)
              DO UPDATE SET value=excluded.value, digest=excluded.digest`)
              .run(run,snapshot.run_id,value,digest);
          } catch { toolWrites = false; }
        },
        begin(parent_id, from, to, action) {
          return guard(() => {
            if (finished) return;
            if (entries.size >= limit || from.length > 4096 || to.length > 4096 ||
                (parent_id !== null && !entries.has(parent_id))) {
              if (!partial) db.prepare("UPDATE roots SET state='partial' WHERE run=?").run(run);
              partial = true;
              return;
            }
            const id = randomUUID();
            save(entries.size, { id, parent_id, from, to, action, delivery: "pending", message_id: null,
              received: null, relay: "unconfirmed", reason: null, run_id: null, at: new Date().toISOString() });
            return id;
          });
        },
        update(id, patch) {
          guard(() => {
            const entry = entries.get(id);
            if (!entry) return;
            const { attempt, position } = entry;
            if (finished) {
              // A late receipt can establish storage only. It cannot reopen a relay.
              if (patch.delivery === "stored" && patch.message_id &&
                  (attempt.delivery === "pending" || attempt.delivery === "unconfirmed")) {
                save(position, { ...attempt, delivery: "stored", message_id: patch.message_id });
              }
              return;
            }
            const { delivery, message_id, received, relay, reason, run_id } = { ...attempt, ...patch };
            save(position, { ...attempt, delivery, message_id, received, relay, reason, run_id });
          });
        },
        finish(rootConfirmed = true) {
          guard(() => {
            if (finished) return;
            const state = !rootConfirmed ? "unverified" : partial ? "partial" : "closed";
            db.prepare("UPDATE roots SET state=?, count=? WHERE run=?").run(state, entries.size, run);
            active.delete(run);
            finished = true;
          });
        },
      };
    });
  }

  function readTools(db: DatabaseSync, run: string, root: string): ToolRun[] | null | undefined {
    try {
      const rows = db.prepare("SELECT run,value,digest FROM tool_runs WHERE root=? LIMIT ?").all(run,limit + 2);
      if (rows.length > limit + 1 || !toolWrites) return null;
      if (!rows.length) return;
      return rows.map(item => {
        if (typeof item.value !== "string" || typeof item.run !== "string" ||
            key("activity-tools",root,item.run,item.value) !== item.digest) throw new Error("invalid_tool_record");
        const snapshot = JSON.parse(item.value) as ToolRun;
        if (snapshot.run_id !== item.run) throw new Error("invalid_tool_record");
        return snapshot;
      });
    } catch { return null; }
  }
  function read(t: Turn): Activity {
    return guard<Activity | undefined>(db => {
      const run = t.run_id;
      const group = db.prepare("SELECT binding,state,count FROM roots WHERE run=?").get(run);
      if (!group) return { state: "untracked", attempts: [] };
      if (group.binding !== binding(t)) return;
      if (group.state === "unverified") return { state: "partial", attempts: [], unverified: true };
      const rows = db.prepare("SELECT value,digest FROM attempts WHERE run=? ORDER BY position LIMIT ?").all(run, limit + 1);
      if (rows.length > limit || (group.count !== null && group.count !== rows.length)) return;
      const attempts: Attempt[] = [];
      for (const { value, digest } of rows) {
        if (typeof value !== "string" || key("activity-attempt", group.binding, String(attempts.length), value) !== digest) return;
        attempts.push(JSON.parse(value));
      }
      const state = group.state === "closed" ? "closed" :
        group.state === "recording" && active.has(run) ? "recording" : "partial";
      const tools = readTools(db,run,group.binding);
      return { state, attempts, ...(tools !== undefined && {tools}) };
    }) ?? { state: "unavailable", attempts: [] };
  }
  return { start, read, close };
}
