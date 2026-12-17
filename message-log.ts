import { DatabaseSync } from "node:sqlite";

export type NewMessage = {
  id: string;
  from: string;
  to: string;
  content: string;
  reply_to?: string | null;
  meta?: string | Uint8Array | null;
};

export type Message = Required<NewMessage> & { seq: number; created_at: string };
export type Filter = { to?: string; from?: string; id?: string };

export class MessageIdConflict extends Error {
  name = "MessageIdConflict";
}

const schema = `
CREATE TABLE IF NOT EXISTS messages (
    seq         INTEGER PRIMARY KEY,
    id          TEXT NOT NULL UNIQUE,
    "from"      TEXT NOT NULL,
    "to"        TEXT NOT NULL,
    content     TEXT NOT NULL,
    reply_to    TEXT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    meta        BLOB
);
CREATE INDEX IF NOT EXISTS messages_to_seq ON messages ("to", seq);
CREATE INDEX IF NOT EXISTS messages_from_seq ON messages ("from", seq);
COMMIT;
`;

// Reject a wrong path before creating any database objects. Check under the writer lock.
function checkDatabase(db: DatabaseSync) {
  if (db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
      AND name NOT GLOB 'sqlite_*' AND name<>'messages'`).get()) throw new Error("wrong_database");
  const columns = db.prepare("PRAGMA table_xinfo(messages)").all();
  if (!columns.length) return;
  // Compare the stored columns, not the formatting of the original CREATE statement.
  const layout = columns.map(c => c.name + " " + c.type + (c.pk ? " PK" : c.notnull ? " NOT NULL" : ""));
  const uniqueId = db.prepare(`SELECT 1 FROM pragma_index_list('messages') AS i
    JOIN pragma_index_xinfo(i.name) AS c ON c.key
    WHERE i."unique" AND NOT i.partial
    GROUP BY i.name HAVING count(*)=1 AND c.name='id' AND c.coll='BINARY'`).get();
  const expected = [
    "seq INTEGER PK", "id TEXT NOT NULL", "from TEXT NOT NULL", "to TEXT NOT NULL",
    "content TEXT NOT NULL", "reply_to TEXT", "created_at TEXT NOT NULL", "meta BLOB",
  ];
  const timestamp = columns.find(c => c.name === "created_at");
  if (!uniqueId || !timestamp?.dflt_value || columns.some(c => c.hidden) ||
      layout.length !== expected.length || layout.some((column, i) => column !== expected[i])) {
    throw new Error("wrong_database");
  }
}

// SQLite stores UTF-8. Refuse lone surrogates before they can alias U+FFFD.
function text(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}

// Only column names from this list enter SQL. Empty strings are valid addresses.
function selection(filter: Filter | string, after: number, through: number) {
  const fields = typeof filter === "string" ? { to: filter } : filter;
  const keys = (["to", "from", "id"] as const).filter(key => fields[key] !== undefined);
  const values = keys.map(key => fields[key]!);
  if (!keys.length || !values.every(text)) throw new TypeError("invalid filter");
  if (![after, through].every(n => Number.isSafeInteger(n) && n >= 0)) throw new RangeError("invalid sequence");
  const match = keys.map(key => '"' + key + '" COLLATE BINARY = ?').join(" AND ");
  return { where: match + " AND seq > ? AND seq <= ?", params: [...values, after, through] };
}

function sameMeta(a: Message["meta"], b: Message["meta"]): boolean {
  return a === b || (a instanceof Uint8Array && b instanceof Uint8Array && Buffer.compare(a, b) === 0);
}

export class MessageLog {
  readonly #db: DatabaseSync;

  constructor(path: string, options: { exclusive?: boolean } = {}) {
    this.#db = new DatabaseSync(path, { timeout: options.exclusive ? 0 : 5000 });
    try {
      if (options.exclusive) {
        if (!this.#db.location()) throw new TypeError("Exclusive access requires a disk file");
        // Claim the file even when the schema already exists. Close releases the lock.
        this.#db.exec("PRAGMA locking_mode=EXCLUSIVE;");
      }
      this.#db.exec("PRAGMA synchronous=FULL;");
      this.#db.exec(options.exclusive ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
      checkDatabase(this.#db);
      this.#db.exec(schema);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }

  send({ id, from, to, content, reply_to = null, meta = null }: NewMessage): Message {
    if (![id, from, to, content].every(text)) {
      throw new TypeError("id, from, to and content must be well-formed strings");
    }
    if (reply_to !== null && !text(reply_to)) {
      throw new TypeError("reply_to must be a string or null");
    }
    if (meta !== null && !text(meta) && !(meta instanceof Uint8Array)) {
      throw new TypeError("meta must be text, bytes or null");
    }

    // Take the writer lock before looking up the ID, including across processes.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.#db.prepare("SELECT * FROM messages WHERE id COLLATE BINARY = ?").get(id) as Message | undefined;
      if (old && (old.from !== from || old.to !== to || old.content !== content ||
                  old.reply_to !== reply_to || !sameMeta(old.meta, meta))) {
        throw new MessageIdConflict("message ID already used with a different payload");
      }
      const row = old ?? this.#db.prepare(`
        INSERT INTO messages (id, "from", "to", content, reply_to, meta)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *
      `).get(id, from, to, content, reply_to, meta) as Message;
      this.#db.exec("COMMIT");
      return { ...row };
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  latest(filter: Filter | string, throughSeq = Number.MAX_SAFE_INTEGER): number {
    const { where, params } = selection(filter, 0, throughSeq);
    const row = this.#db.prepare("SELECT seq FROM messages WHERE " + where + " ORDER BY seq DESC LIMIT 1")
      .get(...params);
    return row ? Number(row.seq) : 0;
  }

  read(filter: Filter | string, afterSeq = 0, limit = 100, throughSeq = Number.MAX_SAFE_INTEGER): Message[] {
    const { where, params } = selection(filter, afterSeq, throughSeq);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("limit must be a positive safe integer");
    }
    return this.#db.prepare("SELECT * FROM messages WHERE " + where + " ORDER BY seq LIMIT ?")
      .all(...params, limit).map(row => ({ ...row } as Message));
  }
}
