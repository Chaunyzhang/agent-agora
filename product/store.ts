import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export function key(kind: string, ...values: string[]) {
  return kind + ":" + createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
export type Letter = {
  id: string; seq: number; from: string; to: string; content: string; reply_to: string | null; created_at: string;
};
const intent = z.strictObject({
  queue: z.boolean(), wake: z.boolean(), read_workspace: z.boolean(), delivery_only: z.boolean(),
});
export type SendIntent = z.infer<typeof intent>;
const admission = intent.extend({ storage_only: z.boolean().optional() });
export type Turn = {
  request_id: string; peer: string; fingerprint: string; message_id: string; run_id: string;
  status: "sending" | "stored" | "queued" | "running" | "reply_pending" | "replied" | "failed" | "unknown" | "unconfirmed"
    | "stored_only" | "completed";
  publisher: "host" | "agent"; notice: string | null;
  seq: number | null; created_at: string | null; reply_id: string | null; error: string | null;
  pending: string | null; large_body?: string | null; intent?: string | null;
};

// The body stays in the gateway. Never infer permissions from a missing or
// mismatched record, including turns written before options were recorded.
function bindIntent(id: string, fingerprint: string, publisher: string, options: z.infer<typeof admission>) {
  return JSON.stringify([options, key("send-intent", id, fingerprint, publisher, JSON.stringify(options))]);
}

export function originalAdmission(t: Turn) {
  if (t.intent) try {
    const record = admission.parse(JSON.parse(t.intent)[0]);
    if (bindIntent(t.message_id, t.fingerprint, t.publisher, record) !== t.intent) return null;
    const { storage_only, ...options } = record;
    // A past autonomous submission could have fallen back to storage. Only
    // an explicit admission can allow a retry to execute in that case.
    if (t.publisher === "agent" && !options.delivery_only && storage_only === undefined) return null;
    return { options, storageOnly: options.delivery_only || storage_only === true };
  } catch { /* Unavailable options cannot authorize a retry. */ }
  return null;
}
export type Page = { limit: number; cursor?: string };
type Ref = { seq: number; id: string; peer: string; mine: number };
export type WorkspaceRoot = { location: string; root: string; identity: string };
export type Creation = {
  session_id: string; request_id: string; title: string; instance_id: string;
  selection: string | null; workspace_id: string; private_identity: string | null; confirmed: number;
};

// Create this table only on the first confirmed change. Older readers reject
// stores with this table instead of starting without the restrictions.
const restrictionSchema = `CREATE TABLE peer_restrictions (
  sender TEXT NOT NULL, recipient TEXT NOT NULL, restricted INTEGER NOT NULL CHECK(restricted IN (0,1)),
  revision TEXT NOT NULL, PRIMARY KEY(sender,recipient), CHECK(sender<>recipient)
) STRICT`;

// A desktop setting is either a direction (identified by its digest), or
// the single bound limit. The checksum also detects a valid-looking bit flip.
const relaySchema = `CREATE TABLE relay_policy (
  id TEXT PRIMARY KEY, value INTEGER NOT NULL, binding TEXT NOT NULL, revision TEXT NOT NULL, checksum TEXT NOT NULL,
  CHECK ((id='peer_turns' AND value BETWEEN 0 AND 32 AND length(binding)=64) OR
         (id<>'peer_turns' AND value IN (0,1) AND binding=''))
) STRICT`;
type RelaySetting = { id: string; value: number; binding: string; revision: string };
function checksum(owner: string, row: RelaySetting) {
  return key("relay-policy", owner, row.id, String(row.value), row.binding, row.revision);
}
function checkedSetting(owner: string, record: Record<string, unknown>) {
  const row = record as RelaySetting;
  const { id, value, binding } = row;
  if (!Number.isSafeInteger(value) || value < 0 || checksum(owner, row) !== record.checksum ||
      (id === "peer_turns" ? value > 32 || !/^[a-f0-9]{64}$/.test(binding) :
        value > 1 || binding !== "" || !/^execution:[a-f0-9]{64}$/.test(id))) throw new Error("invalid_relay_policy");
  return row;
}

// Ordinary bodies stay in the gateway. Only an oversized answer needs a local
// body bound to the owner's exact original message and verified reply.
export class ProductStore {
  readonly #db: DatabaseSync;
  readonly owner: string;
  #newRoots?: Map<string, WorkspaceRoot>;
  #restrictions = false;
  #relay = false;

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
        AND name NOT IN ('owner','stars','letters','turns','workspace_roots','session_creations','peer_restrictions','relay_policy')`).get()) throw new Error("wrong_database");
      const table = db.prepare("SELECT sql FROM sqlite_schema WHERE name='peer_restrictions'").get();
      if (table && table.sql !== restrictionSchema) throw new Error("unsupported_schema");
      this.#restrictions = !!table;
      const relay = db.prepare("SELECT sql FROM sqlite_schema WHERE name='relay_policy'").get();
      if (relay && (relay.sql !== relaySchema ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name='relay_policy'").get())) {
        throw new Error("unsupported_schema");
      }
      this.#relay = !!relay;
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
          large_body TEXT, publisher TEXT NOT NULL, notice TEXT, intent TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_by_peer ON turns(peer) WHERE status IN ('unconfirmed','reply_pending');
      `);
      const columns = db.prepare("SELECT name FROM pragma_table_info('turns')").all().map(c => c.name);
      if (!["large_body", "publisher", "notice", "intent"].every(c => columns.includes(c))) throw new Error("unsupported_schema");
      db.prepare("INSERT OR IGNORE INTO owner VALUES (1,?)").run(address ?? "user:" + randomUUID());
      const owner = db.prepare("SELECT address FROM owner").get()!.address as string;
      if (address !== undefined && address !== owner) throw new Error("owner_mismatch");
      if (this.#relay) for (const row of db.prepare("SELECT * FROM relay_policy").iterate()) checkedSetting(owner, row);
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

  restriction(from: string, to: string) {
    if (!this.#restrictions) return;
    const row = this.#db.prepare("SELECT restricted,revision FROM peer_restrictions WHERE sender=? AND recipient=?")
      .get(from,to);
    if (!row) return;
    if ((row.restricted !== 0 && row.restricted !== 1) || typeof row.revision !== "string") {
      throw new Error("invalid_restriction");
    }
    return { restricted: row.restricted === 1, revision: row.revision };
  }

  // Retain a new revision on removal too. A stale window must not revive an old choice.
  setRestriction(from: string, to: string, restricted: boolean) {
    this.#db.exec("BEGIN");
    try {
      if (!this.#restrictions) this.#db.exec(restrictionSchema);
      this.#db.prepare(`INSERT INTO peer_restrictions VALUES (?,?,?,?) ON CONFLICT(sender,recipient)
        DO UPDATE SET restricted=excluded.restricted, revision=excluded.revision`)
        .run(from,to,Number(restricted),randomUUID());
      this.#db.exec("COMMIT");
      this.#restrictions = true;
    } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }

  relaySetting(id: string) {
    if (!this.#relay) return;
    const row = this.#db.prepare("SELECT * FROM relay_policy WHERE id=?").get(id);
    return row && checkedSetting(this.owner, row);
  }

  setRelaySetting(id: string, value: number, binding = "") {
    const revision = randomUUID();
    this.#db.exec("BEGIN");
    try {
      if (!this.#relay) this.#db.exec(relaySchema);
      this.#db.prepare(`INSERT INTO relay_policy VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        value=excluded.value, binding=excluded.binding, revision=excluded.revision, checksum=excluded.checksum`)
        .run(id, value, binding, revision, checksum(this.owner, { id, value, binding, revision }));
      this.#db.exec("COMMIT");
      this.#relay = true;
    } catch (error) { this.#db.exec("ROLLBACK"); throw error; }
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

  begin(request: string, peer: string, content: string, publisher: Turn["publisher"] = "host",
    notice: string | null = null, options?: SendIntent, storageOnly = false) {
    const id = key("user-message", this.owner, request);
    const fingerprint = key("input", peer, content);
    this.#db.prepare(`INSERT INTO turns(request_id,peer,fingerprint,message_id,run_id,status,publisher,notice,intent)
      VALUES (?,?,?,?,?,'sending',?,?,?)`).run(request, peer, fingerprint, id, key("turn", peer, id), publisher, notice,
        options ? bindIntent(id, fingerprint, publisher, { ...intent.parse(options),
          storage_only: storageOnly || options.delivery_only }) : null);
    return this.turn(request)!;
  }
  // Persist a narrower retry before the next network write, including a second lost receipt.
  restrictToStorage(turn: Turn, options: SendIntent, notice: string) {
    const bound = bindIntent(turn.message_id,turn.fingerprint,turn.publisher,{...options,storage_only:true});
    const result = this.#db.prepare(`UPDATE turns SET intent=?,notice=? WHERE request_id=?
      AND status='unconfirmed' AND intent=?`).run(bound,notice,turn.request_id,turn.intent ?? null);
    if (!result.changes) throw new Error("recovery_conflict");
    return this.turn(turn.request_id)!;
  }
  pending(peer: string, { limit, cursor }: Page) {
    // A visible request is the boundary. Never expose global row numbers or
    // counts, and keep the cursor valid when the previous page is resolved.
    const before = cursor === undefined ? Number.MAX_SAFE_INTEGER :
      this.#db.prepare("SELECT rowid FROM turns WHERE peer=? AND message_id=?").get(peer, cursor)?.rowid;
    if (before === undefined) throw new Error("invalid_cursor");
    const rows = this.#db.prepare(`SELECT * FROM turns WHERE peer=? AND rowid<?
      AND status IN ('unconfirmed','reply_pending') ORDER BY rowid DESC LIMIT ?`).all(peer, before, limit + 1) as Turn[];
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, next_cursor: more ? rows.at(-1)!.message_id : null };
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
