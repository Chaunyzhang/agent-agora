import type { openChannel } from "./mail.ts";
import { key, type Letter, type Page } from "./store.ts";

type Identity = { conversation_id: string; contact_id: string };
type Reader = Awaited<ReturnType<typeof openChannel>>;

// A view over the gateway log. No inbox cursor, turn, execution or second copy of the body.
export function conversations(reader: Reader, owner: string, known: ReadonlyMap<string, Identity>,
  direct: (letter: Letter) => object, emit: (event: object) => void) {
  function project(id: string, letter: Letter) {
    const { from, to, seq, content, created_at, reply_to } = letter;
    if (from !== id && to !== id) throw new Error("history_mismatch");
    if (from === owner || to === owner) return direct(letter);
    if (!known.has(from) || !known.has(to)) return;
    return { ...known.get(id)!, id: letter.id, seq, created_at, reply_to, content, mine: false,
      peer: { from, to, direction: from === id ? "outgoing" : "incoming" } };
  }

  // Gateway pages are ascending. Read a bounded range backwards, using the gateway's
  // per-address upper bound to skip unrelated traffic. Large bodies can split a range.
  async function range(filter: { from: string } | { to: string }, after: number, through: number,
    rows: Map<number, Letter>) {
    let afterSeq = after;
    for (;;) {
      const page = await reader.request({ type: "read", ...filter, afterSeq, throughSeq: through });
      if (page.type !== "history" || page.throughSeq > through) throw new Error("history_mismatch");
      for (const row of page.messages) {
        if (row.seq <= afterSeq || row.seq > through ||
            ("from" in filter ? row.from !== filter.from : row.to !== filter.to)) throw new Error("history_mismatch");
        rows.set(row.seq, row);
      }
      if (!page.hasMore) return Math.min(after, page.throughSeq);
      if (page.nextAfterSeq <= afterSeq) throw new Error("history_mismatch");
      afterSeq = page.nextAfterSeq;
    }
  }

  async function history(id: string, { cursor, limit }: Page) {
    const identity = known.get(id);
    if (!identity) throw new Error("not_found");
    const encode = (before: number) => before + "." + key("session-page", identity.conversation_id, String(before));
    const before = cursor ? Number(cursor.split(".")[0]) : 0;
    if (cursor !== undefined && (!Number.isSafeInteger(before) || before <= 0 || cursor !== encode(before))) {
      throw new Error("invalid_cursor");
    }
    let through = cursor ? before - 1 : Number.MAX_SAFE_INTEGER;
    let oldest = 0;
    const messages: object[] = [];
    while (through > 0) {
      const rows = new Map<number, Letter>();
      const after = Math.max(0, through - Math.max(16, limit + 1));
      const ends = await Promise.all([range({ from: id }, after, through, rows), range({ to: id }, after, through, rows)]);
      for (const seq of [...rows.keys()].sort((a,b) => b-a)) {
        const value = project(id, rows.get(seq)!);
        if (!value) continue;
        if (messages.length === limit) {
          return { ...identity, messages: messages.reverse(), next_cursor: encode(oldest) };
        }
        messages.push(value);
        oldest = seq;
      }
      through = Math.max(...ends);
    }
    return { ...identity, messages: messages.reverse(), next_cursor: null };
  }

  async function byId(id: string, to?: string) {
    const page = await reader.request({ type: "read", to, id, limit: 1 });
    const [letter] = page.messages;
    if (page.type !== "history" || letter?.id !== id || (to !== undefined && letter.to !== to)) {
      throw new Error("history_mismatch");
    }
    return letter;
  }

  // An address may give the reader transport access to a message with a hidden peer.
  async function reference(id: string) {
    const { from, to, reply_to, seq, created_at, content } = await byId(id);
    if ((from !== owner && !known.has(from)) || (to !== owner && !known.has(to))) return;
    return { id, from, to, reply_to, seq, created_at,
      fingerprint: from === owner ? key("input", to, content) : undefined };
  }

  async function received(to: string, id: string, seq: number) {
    if (!known.has(to)) return;
    try {
      const letter = await byId(id, to);
      if (letter.seq !== seq) throw new Error("history_mismatch");
      if (!known.has(letter.from)) return;
      for (const side of new Set([letter.from, to])) {
        const message = project(side, letter);
        if (message) emit({ type: "peer_message", message });
      }
    } catch { emit({ type: "session_reset" }); }
  }

  return { history, received, reference };
}
