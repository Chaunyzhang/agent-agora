import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function key(kind: string, ...values: string[]) {
  return kind + ":" + createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
export type Letter = {
  id: string; seq: number; from: string; to: string; content: string; reply_to: string | null; created_at: string;
};
export type Turn = {
  request_id: string; peer: string; fingerprint: string; message_id: string; run_id: string;
  status: "sending" | "stored" | "running" | "reply_pending" | "replied" | "failed" | "unknown" | "unconfirmed";
  seq: number | null; created_at: string | null; reply_id: string | null; error: string | null;
  pending: string | null;
};
export type Page = { limit: number; cursor?: string };
type Ref = { seq: number; id: string; peer: string; mine: number };

// One owner per private data directory. Message bodies stay in the gateway.
// pending holds only an answer that still needs a storage receipt.
export class ProductStore {
  readonly #db: DatabaseSync;
  readonly owner: string;

  constructor(file: string, address?: string) {
    const db = this.#db = new DatabaseSync(file, { timeout: 0 });
    try {
      if (!db.location()) throw new Error("disk_database_required");
      db.exec("PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('owner','stars','letters','turns')`).get()) throw new Error("wrong_database");
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), address TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS stars (peer TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS letters (
          seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, peer TEXT NOT NULL, mine INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS by_peer ON letters(peer,seq);
        CREATE INDEX IF NOT EXISTS by_side ON letters(mine,seq);
        CREATE TABLE IF NOT EXISTS turns (
          request_id TEXT PRIMARY KEY, peer TEXT NOT NULL, fingerprint TEXT NOT NULL,
          message_id TEXT UNIQUE NOT NULL, run_id TEXT UNIQUE NOT NULL, status TEXT NOT NULL,
          seq INTEGER, created_at TEXT, reply_id TEXT, error TEXT, pending TEXT
        ) STRICT;
      `);
      db.prepare("INSERT OR IGNORE INTO owner VALUES (1,?)").run(address ?? "user:" + randomUUID());
      this.owner = db.prepare("SELECT address FROM owner").get()!.address as string;
      if (address !== undefined && address !== this.owner) throw new Error("owner_mismatch");
      db.exec("COMMIT");
    } catch (error) { db.close(); throw error; }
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
    const { changes } = this.#db.prepare(`INSERT INTO letters VALUES (?,?,?,?)
      ON CONFLICT(id) DO NOTHING`).run(letter.seq, letter.id, peer, Number(mine));
    return !!changes;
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

  begin(request: string, peer: string, content: string) {
    const id = key("user-message", this.owner, request);
    this.#db.prepare(`INSERT INTO turns(request_id,peer,fingerprint,message_id,run_id,status)
      VALUES (?,?,?,?,?,'sending')`).run(request, peer, key("input", peer, content), id, key("turn", peer, id));
    return this.turn(request)!;
  }
  turn(request: string) {
    return this.#db.prepare("SELECT * FROM turns WHERE request_id=?").get(request) as Turn | undefined;
  }
  forMessage(id: string) {
    return this.#db.prepare("SELECT * FROM turns WHERE message_id=?").get(id) as Turn | undefined;
  }
  unfinished() {
    return this.#db.prepare(`SELECT * FROM turns WHERE status IN
      ('sending','unconfirmed','stored','running','reply_pending')`).all() as Turn[];
  }
  save(turn: Turn) {
    const { status, seq, created_at, reply_id, error, pending, request_id } = turn;
    this.#db.prepare(`UPDATE turns SET status=?,seq=?,created_at=?,reply_id=?,error=?,pending=?
      WHERE request_id=?`).run(status, seq, created_at, reply_id, error, pending, request_id);
  }
  close() { this.#db.close(); }
}
