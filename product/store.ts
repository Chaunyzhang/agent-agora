import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function key(kind: string, ...values: string[]) {
  return kind + ":" + createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
export type Letter = {
  id: string; seq: number; from: string; to: string; content: string; reply_to: string | null; created_at: string;
};
export type Turn = {
  request_id: string; peer: string; fingerprint: string; message_id: string; run_id: string;
  status: "sending" | "stored" | "queued" | "running" | "reply_pending" | "replied" | "failed" | "unknown" | "unconfirmed"
    | "stored_only" | "completed";
  publisher: "host" | "agent"; notice: string | null;
  seq: number | null; created_at: string | null; reply_id: string | null; error: string | null;
  pending: string | null; large_body?: string | null;
};
export type Page = { limit: number; cursor?: string };
type Ref = { seq: number; id: string; peer: string; mine: number };
export type WorkspaceRoot = { location: string; root: string; identity: string };
export type Creation = {
  session_id: string; request_id: string; title: string; instance_id: string;
  selection: string | null; workspace_id: string; private_identity: string | null; confirmed: number;
};

// Ordinary bodies stay in the gateway. Only an oversized answer needs a local
// body bound to the owner's exact original message and verified reply.
export class ProductStore {
  readonly #db: DatabaseSync;
  readonly owner: string;
  #newRoots?: Map<string, WorkspaceRoot>;

  constructor(file: string, address?: string, mode: "ready" | "startup" = "ready") {
    // An absent product file is evidence for standalone migration. Even an
    // empty SQLite file would change that evidence before the host accepts.
    const defer = mode === "startup" && !lstatSync(file, { throwIfNoEntry: false });
    this.#db = new DatabaseSync(file, { timeout: 0, open: !defer });
    if (defer) {
      this.owner = address ?? "user:" + randomUUID();
      this.#newRoots = new Map();
      return;
    }
    this.owner = this.#initialize(address, mode === "ready");
  }

  #initialize(address: string | undefined, commit: boolean) {
    const db = this.#db;
    try {
      if (!db.location()) throw new Error("disk_database_required");
      db.exec("PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (this.#newRoots && db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        throw new Error("startup_conflict");
      }
      if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('owner','stars','letters','turns','workspace_roots','session_creations')`).get()) throw new Error("wrong_database");
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), address TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS stars (peer TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS workspace_roots (
          id TEXT PRIMARY KEY, location TEXT NOT NULL, root TEXT NOT NULL, identity TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_creations (
          session_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, instance_id TEXT NOT NULL,
          title TEXT NOT NULL, selection TEXT, workspace_id TEXT NOT NULL,
          private_identity TEXT, confirmed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS letters (
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, peer TEXT NOT NULL, mine INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS by_peer ON letters(peer,seq);
        CREATE INDEX IF NOT EXISTS by_side ON letters(mine,seq);
        CREATE TABLE IF NOT EXISTS turns (
          request_id TEXT PRIMARY KEY, peer TEXT NOT NULL, fingerprint TEXT NOT NULL,
          message_id TEXT UNIQUE NOT NULL, run_id TEXT UNIQUE NOT NULL, status TEXT NOT NULL,
          seq INTEGER, created_at TEXT, reply_id TEXT, error TEXT, pending TEXT,
          large_body TEXT, publisher TEXT NOT NULL, notice TEXT
        ) STRICT;
      `);
      const columns = db.prepare("SELECT name FROM pragma_table_info('turns')").all().map(c => c.name);
      if (!["large_body", "publisher", "notice"].every(c => columns.includes(c))) throw new Error("unsupported_schema");
      db.prepare("INSERT OR IGNORE INTO owner VALUES (1,?)").run(address ?? "user:" + randomUUID());
      const owner = db.prepare("SELECT address FROM owner").get()!.address as string;
      if (address !== undefined && address !== owner) throw new Error("owner_mismatch");
      if (commit) db.exec("COMMIT");
      return owner;
    } catch (error) { db.close(); throw error; }
  }

  // Keep schema and registration in the same transaction. Closing the store
  // before this point rolls both back, including on migration refusal.
  commitStartup() {
    if (this.#newRoots) {
      this.#db.open();
      this.#initialize(this.owner, false);
      const roots = this.#newRoots;
      this.#newRoots = undefined;
      for (const [id, root] of roots) this.registerRoot(id, root);
    }
    this.#db.exec("COMMIT");
  }

  workspaceRoot(id: string) {
    if (this.#newRoots) return this.#newRoots.get(id);
    return this.#db.prepare("SELECT location,root,identity FROM workspace_roots WHERE id=?").get(id) as WorkspaceRoot | undefined;
  }
  registerRoot(id: string, value: WorkspaceRoot) {
    if (this.#newRoots) { this.#newRoots.set(id, value); return; }
    this.#db.prepare("INSERT INTO workspace_roots VALUES (?,?,?,?)")
      .run(id, value.location, value.root, value.identity);
  }
  creation(id: string) {
    if (this.#newRoots) return undefined;
    return this.#db.prepare("SELECT * FROM session_creations WHERE session_id=?").get(id) as Creation | undefined;
  }
  planCreation(row: Omit<Creation, "private_identity" | "confirmed">) {
    this.#db.prepare(`INSERT INTO session_creations(session_id,request_id,instance_id,title,selection,workspace_id)
      VALUES (?,?,?,?,?,?)`).run(row.session_id, row.request_id, row.instance_id, row.title, row.selection, row.workspace_id);
  }
  identifyPrivate(id: string, identity: string) {
    this.#db.prepare("UPDATE session_creations SET private_identity=? WHERE session_id=? AND private_identity IS NULL")
      .run(identity, id);
  }
  confirmCreation(id: string) {
    this.#db.prepare("UPDATE session_creations SET confirmed=1 WHERE session_id=?").run(id);
  }

  stars() {
    return new Set(this.#db.prepare("SELECT peer FROM stars").all().map(row => row.peer as string));
  }
  star(id: string, on: boolean) {
    this.#db.prepare(on ? "INSERT OR IGNORE INTO stars VALUES (?)" : "DELETE FROM stars WHERE peer=?").run(id);
  }

  index(letter: Letter) {
    const mine = letter.from === this.owner;
    if (mine === (letter.to === this.owner)) throw new Error("invalid_direction");
    const peer = mine ? letter.to : letter.from;
    // Commit the first verified answer with the inbox watermark. This also runs on cold replay.
    const link = !mine && letter.reply_to;
    if (link) this.#db.exec("BEGIN");
    try {
      const { changes } = this.#db.prepare(`INSERT INTO letters VALUES (?,?,?,?)
        ON CONFLICT(id) DO NOTHING`).run(letter.seq, letter.id, peer, Number(mine));
      if (link) {
        if (changes) this.#db.prepare(`UPDATE turns SET reply_id=?,
          status=CASE WHEN status='completed' THEN 'replied' ELSE status END
          WHERE publisher='agent' AND message_id=? AND peer=? AND reply_id IS NULL`)
          .run(letter.id, link, peer);
        this.#db.exec("COMMIT");
      }
      return !!changes;
    } catch (error) {
      if (link) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  received(id: string, peer: string) {
    return !!this.#db.prepare("SELECT 1 FROM letters WHERE id=? AND peer=? AND mine=0").get(id, peer);
  }

  latest(mine: boolean) {
    return this.#db.prepare("SELECT * FROM letters WHERE mine=? ORDER BY seq DESC LIMIT 1")
      .get(Number(mine)) as Ref | undefined;
  }

  // Pin the upper bound so an incoming reply cannot move a peer between pages.
  page({ cursor, limit }: Page, peer?: string, visible?: Iterable<string>) {
    const [through, before] = cursor ? cursor.split(".").map(Number) :
      [Number(this.#db.prepare("SELECT max(seq) AS last FROM letters").get()!.last), Number.MAX_SAFE_INTEGER];
    if (![through, before].every(Number.isSafeInteger)) throw new Error("invalid_cursor");
    const rows = (peer === undefined
      ? this.#db.prepare(`SELECT * FROM letters WHERE seq IN
        (SELECT max(seq) FROM letters WHERE seq<=? AND peer IN (SELECT value FROM json_each(?)) GROUP BY peer)
        AND seq<? ORDER BY seq DESC LIMIT ?`).all(through, JSON.stringify([...(visible ?? [])]), before, limit + 1)
      : this.#db.prepare(`SELECT * FROM letters WHERE peer=? AND seq<=? AND seq<?
        ORDER BY seq DESC LIMIT ?`).all(peer, through, before, limit + 1)) as Ref[];
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, next_cursor: more ? through + "." + rows.at(-1)!.seq : null };
  }

  begin(request: string, peer: string, content: string, publisher: Turn["publisher"] = "host", notice: string | null = null) {
    const id = key("user-message", this.owner, request);
    this.#db.prepare(`INSERT INTO turns(request_id,peer,fingerprint,message_id,run_id,status,publisher,notice)
      VALUES (?,?,?,?,?,'sending',?,?)`).run(request, peer, key("input", peer, content), id, key("turn", peer, id), publisher, notice);
    return this.turn(request)!;
  }
  turn(request: string) {
    return this.#db.prepare("SELECT * FROM turns WHERE request_id=?").get(request) as Turn | undefined;
  }
  forMessage(id: string) {
    return this.#db.prepare("SELECT * FROM turns WHERE message_id=?").get(id) as Turn | undefined;
  }
  body(letter: Letter) {
    if (!letter.reply_to || !letter.content.startsWith("long-answer:")) return letter.content;
    const t = this.forMessage(letter.reply_to);
    if (!t?.large_body || letter.to !== this.owner || letter.from !== t.peer ||
        (t.reply_id && letter.id !== t.reply_id)) return letter.content;
    if (letter.content !== key("long-answer", t.message_id, t.large_body)) {
      throw new Error("reply_body_missing");
    }
    return t.large_body;
  }
  unfinished() {
    return this.#db.prepare(`SELECT * FROM turns WHERE status IN
      ('sending','unconfirmed','stored','queued','running','reply_pending')`).all() as Turn[];
  }
  save(turn: Turn) {
    const { status, seq, created_at, reply_id, error, pending, request_id } = turn;
    this.#db.prepare(`UPDATE turns SET status=?,seq=?,created_at=?,reply_id=?,error=?,pending=?,large_body=?,notice=?
      WHERE request_id=?`).run(status, seq, created_at, reply_id, error, pending, turn.large_body ?? null, turn.notice, request_id);
  }
  close() { if (this.#db.isOpen) this.#db.close(); }
}
