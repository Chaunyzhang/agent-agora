import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Binding, Control, Outcome, Run, Session } from "./contract.ts";

type Receipt = {
  run_id: string; session_id: string; status: "running" | Outcome["status"];
  error_code: string | null; started_at: string; finished_at: string | null; released_at: string | null;
  release_ref: string | null;
};

export class SessionStore {
  #db: DatabaseSync;

  constructor(path: string) {
    const db = this.#db = new DatabaseSync(path);
    try {
      if (!db.location()) throw new Error("disk_database_required");
      // Own recovery as well as writes. Never turn the message database into a runtime store.
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT IN ('sessions','runs','session_validation')").get()) {
        throw new Error("wrong_database");
      }
      // A previous runtime cannot distinguish protected bindings. Do not
      // interpret a missing set as "all unprotected", even during restore.
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      if (table.get("sessions") && !table.get("session_validation") && db.prepare("SELECT 1 FROM sessions LIMIT 1").get()) {
        throw new Error("validation_migration_required");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, agent TEXT NOT NULL,
          adapter TEXT NOT NULL, cwd TEXT NOT NULL, external_ref TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE (agent, adapter, instance_id, external_ref)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_validation (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions,
          input_hash TEXT NOT NULL, status TEXT NOT NULL, error_code TEXT,
          started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TEXT, released_at TEXT,
          release_ref TEXT
        ) STRICT;
      `);
      const columns = db.prepare("SELECT name FROM pragma_table_info('runs')").all().map(c => c.name);
      if (!["released_at", "release_ref"].every(c => columns.includes(c))) throw new Error("unsupported_schema");
      db.exec(`
        CREATE INDEX IF NOT EXISTS runs_by_session ON runs(session_id);
        CREATE UNIQUE INDEX IF NOT EXISTS occupied_session ON runs(session_id) WHERE released_at IS NULL;
        UPDATE runs SET status='unknown', error_code='interrupted', finished_at=CURRENT_TIMESTAMP
          WHERE status='running';
        COMMIT;
      `);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  requiresValidation(id: string) {
    return !!this.#db.prepare("SELECT 1 FROM session_validation WHERE session_id=?").get(id);
  }

  open(binding: Binding, requireValidation = false): Session {
    const { session_id, instance_id, agent, adapter, cwd } = binding;
    this.#db.exec("BEGIN");
    try {
      const insert = this.#db.prepare(`INSERT INTO sessions(session_id, instance_id, agent, adapter, cwd)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`).run(session_id, instance_id, agent, adapter, cwd);
      if (insert.changes && requireValidation) {
        this.#db.prepare("INSERT INTO session_validation(session_id) VALUES (?)").run(session_id);
      }
      const session = this.session(session_id);
      if (session.instance_id !== instance_id || session.agent !== agent || session.adapter !== adapter ||
          session.cwd !== cwd || (requireValidation && !this.requiresValidation(session_id))) throw new Error("session_conflict");
      this.#db.exec("COMMIT");
      return session;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  listSessions() {
    return this.#db.prepare(`SELECT session_id, instance_id, agent, adapter, created_at
      FROM sessions ORDER BY created_at, session_id`).all() as
      (Pick<Session, "session_id" | "instance_id" | "agent" | "adapter"> & { created_at: string })[];
  }

  session(id: string): Session {
    const row = this.#db.prepare("SELECT * FROM sessions WHERE session_id=?").get(id);
    if (!row) throw new Error("session_missing");
    return row as Session;
  }

  bind(id: string, ref: string) {
    if (!ref || !ref.isWellFormed() || ref.includes("\0")) throw new Error("invalid_reference");
    const result = this.#db.prepare(`UPDATE sessions SET external_ref=? WHERE session_id=?
      AND (external_ref IS NULL OR external_ref=?)`).run(ref, id, ref);
    if (!result.changes) throw new Error("session_mismatch");
  }

  inspect(id: string) {
    return this.#db.prepare(`SELECT run_id, session_id, status, error_code, started_at, finished_at, released_at, release_ref
      FROM runs WHERE run_id=?`).get(id) as Receipt | undefined;
  }

  latest(id: string) {
    const row = this.#db.prepare("SELECT run_id FROM runs WHERE session_id=? ORDER BY rowid DESC LIMIT 1").get(id);
    if (row) return this.inspect(row.run_id as string);
  }

  // Save the verification reference and release together. The original outcome never changes.
  confirmStopped(session: string, run: string, evidence: string) {
    const row = this.#db.prepare(`UPDATE runs SET released_at=CURRENT_TIMESTAMP, release_ref=?
      WHERE session_id=? AND run_id=? AND status='unknown' AND released_at IS NULL`).run(evidence, session, run);
    if (!row.changes) throw new Error("recovery_conflict");
    return this.inspect(run)!;
  }

  blocking(id: string) {
    const row = this.#db.prepare(`SELECT status FROM runs WHERE session_id=?
      AND released_at IS NULL`).get(id);
    return row?.status as "running" | "unknown" | undefined;
  }

  occupied() {
    const rows = this.#db.prepare("SELECT session_id, status FROM runs WHERE released_at IS NULL").all();
    return new Map(rows.map(row => [row.session_id as string, row.status as "running" | "unknown"]));
  }

  assertIdle(id: string) {
    const status = this.blocking(id);
    if (status) throw new Error(status === "running" ? "session_busy" : "session_uncertain");
  }

  start(run: Run | Control, beforeInsert?: () => void) {
    // Preserve existing chat hashes. A control cannot collide with a string prompt.
    const payload = "action" in run ? [null, run.action, run.value] :
      [run.input, run.attachments?.map(a => [a.name, a.uri]) ?? [], run.source_id];
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const prev = this.#db.prepare("SELECT session_id, input_hash FROM runs WHERE run_id=?").get(run.run_id);
    if (prev) {
      if (prev.session_id !== run.session_id || prev.input_hash !== hash) throw new Error("run_conflict");
      return this.inspect(run.run_id)!;
    }
    this.assertIdle(run.session_id);
    if (beforeInsert) beforeInsert();
    else if (this.requiresValidation(run.session_id)) throw new Error("permission_denied");
    this.#db.prepare(`INSERT INTO runs(run_id, session_id, input_hash, status)
      VALUES (?, ?, ?, 'running')`).run(run.run_id, run.session_id, hash);
  }

  finish(id: string, outcome: Outcome, stopped: boolean) {
    const code = "code" in outcome ? outcome.code : null;
    this.#db.prepare(`UPDATE runs SET status=?, error_code=?, finished_at=CURRENT_TIMESTAMP,
      released_at=CASE WHEN ? THEN CURRENT_TIMESTAMP END
      WHERE run_id=? AND status='running'`).run(outcome.status, code, Number(stopped), id);
  }

  close() { if (this.#db.isOpen) this.#db.close(); }
}
