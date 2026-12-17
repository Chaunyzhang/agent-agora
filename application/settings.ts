import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const changes = z.strictObject({
  title: z.string().min(1).refine(v => v.isWellFormed() && !v.includes("\0")).nullable(),
  auto_start: z.boolean(),
  join_communication: z.boolean(),
}).partial();
export type Changes = z.infer<typeof changes>;
export type SettingsRow = Required<Changes>;

function decode(row?: Record<string, unknown>): SettingsRow {
  return {
    title: (row?.title ?? null) as string | null,
    auto_start: row?.auto_start === 1, join_communication: row?.join_communication === 1,
  };
}

export class Settings {
  #db: DatabaseSync;

  constructor(path: string) {
    const db = this.#db = new DatabaseSync(path);
    try {
      if (!db.location()) throw new Error("disk_database_required");
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name!='session_settings'").get()) {
        throw new Error("wrong_database");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS session_settings (
        session_id TEXT PRIMARY KEY, title TEXT,
        auto_start INTEGER NOT NULL CHECK(auto_start IN (0,1)),
        join_communication INTEGER NOT NULL CHECK(join_communication IN (0,1))
      ) STRICT;
      COMMIT`);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get(id: string): SettingsRow {
    const row = this.#db.prepare("SELECT title, auto_start, join_communication FROM session_settings WHERE session_id=?").get(id);
    return decode(row);
  }

  snapshot() {
    const rows = this.#db.prepare("SELECT session_id, title, auto_start, join_communication FROM session_settings").all();
    const byId = new Map(rows.map(row => [row.session_id, row]));
    return (id: string) => decode(byId.get(id));
  }

  update(id: string, patch: Changes) {
    const parsed = changes.safeParse(patch);
    if (!parsed.success || Object.values(parsed.data).some(v => v === undefined)) throw new Error("invalid_settings");
    const next = { ...this.get(id), ...parsed.data };
    const { title, auto_start, join_communication } = next;
    if (title === null && !auto_start && !join_communication) {
      this.#db.prepare("DELETE FROM session_settings WHERE session_id=?").run(id);
    } else {
      this.#db.prepare(`INSERT INTO session_settings VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET title=excluded.title,
        auto_start=excluded.auto_start, join_communication=excluded.join_communication`)
        .run(id, title, Number(auto_start), Number(join_communication));
    }
    return next;
  }

  close() { if (this.#db.isOpen) this.#db.close(); }
}
