import { MessageIdConflict, type Filter, type Message, type MessageLog } from "./message-log.ts";
import type { Report } from "./observation.ts";

type Operation = "send" | "publish" | "read" | "live";
export type Access = {
  from: string;
  allow: (operation: Operation, to: string) => boolean;
  allowSent?: (from: string) => boolean;
};

type Store = Pick<MessageLog, "send" | "read" | "latest">;
type Packet = Record<string, unknown>;
// flushed means the local transport has drained a write. No remote receipt is involved.
type Write = (packet: Packet, flushed?: () => void) => boolean;
type Subscription = { stored: (message: Message) => boolean; live: (packet: Packet) => void };

function object(value: unknown): value is Packet {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Preserve the distinction between text, bytes and NULL in JSON.
function decodeMeta(value: unknown) {
  if (value === undefined || value === null || typeof value === "string") return value;
  if (object(value) && typeof value.base64 === "string" && Object.keys(value).length === 1) {
    const bytes = Buffer.from(value.base64, "base64");
    if (bytes.toString("base64") === value.base64) return bytes;
  }
  throw new TypeError("invalid meta");
}

function encode(message: Message) {
  return message.meta instanceof Uint8Array
    ? { ...message, meta: { base64: Buffer.from(message.meta).toString("base64") } }
    : message;
}

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Pin a finite result set. Callers keep throughSeq unchanged across pages.
function history(log: Store, filter: Filter, after: number, through: number, limit: number) {
  const throughSeq = log.latest(filter, through);
  let nextAfterSeq = after, bytes = 0;
  const messages = [];
  // Read in small groups even when the request combines a high limit and large bodies.
  pages: while (nextAfterSeq < throughSeq && messages.length < limit) {
    const rows = log.read(filter, nextAfterSeq, Math.min(8, limit - messages.length), throughSeq);
    if (!rows.length) throw new Error("missing history");
    for (const row of rows) {
      const message = encode(row);
      bytes += Buffer.byteLength(JSON.stringify(message));
      if (bytes > 4 * 1024 * 1024 && messages.length) break pages;
      messages.push(message);
      nextAfterSeq = row.seq;
    }
  }
  return { messages, throughSeq, nextAfterSeq, hasMore: nextAfterSeq < throughSeq };
}

// send -> stored + durable broadcast. publish -> live broadcast only.
// subscribe defaults to durable history from 0. Use live:true to opt into
// previews, with afterSeq:null for previews alone. unsubscribe removes both.
export function createRouter(log: Store) {
  const routes = new Map<string, Set<Subscription>>();

  return function connect(access: Access, write: Write, report: Report = () => {}) {
    const owned = new Map<string, Subscription>();
    const { from } = access;

    function allowed(op: Operation, to: string) {
      try { return access.allow(op, to) === true; }
      catch { return false; }
    }

    function maySubscribe(to: string, after: number | null, live: boolean) {
      return (after === null || allowed("read", to)) && (!live || allowed("live", to));
    }

    function readable(filter: Filter) {
      if (filter.to !== undefined && allowed("read", filter.to)) return true;
      try { return filter.from !== undefined && access.allowSent?.(filter.from) === true; }
      catch { return false; }
    }

    function remove(to: string) {
      const sub = owned.get(to);
      if (!sub) return;
      owned.delete(to);
      const route = routes.get(to)!;
      route.delete(sub);
      if (!route.size) routes.delete(to);
    }

    function subscribe(to: string, after: number | null, live: boolean, boundary?: number, requestId?: string) {
      // Connection-local only. Reconnects always use the caller's own cursor.
      let cursor = after ?? 0;
      let replaying = after !== null;
      let replayed = 0;
      function mark() {
        if (cursor !== boundary) return true;
        boundary = undefined;
        return write({ type: "synced", to, throughSeq: cursor, requestId });
      }
      function active() {
        if (owned.get(to) !== sub) return false;
        if (maySubscribe(to, after, live)) return true;
        remove(to);
        report({ operation: "subscribe", error: "forbidden", requestId });
        write({ type: "error", code: "forbidden", to, requestId });
        return false;
      }

      const sub: Subscription = {
        stored(message) {
          if (after === null || replaying || message.seq <= cursor || !active()) return false;
          if (!write({ type: "message", message: encode(message) })) return false;
          cursor = message.seq;
          return true;
        },
        live(packet) {
          if (live && active()) write(packet);
        },
      };

      // During replay new commits are already in the next SQLite page. The final
      // read and switch to live delivery are synchronous on the sole writer.
      function replay() {
        if (!active()) return;
        const limit = 8;
        try {
          const rows = log.read(to, cursor, limit);
          for (const row of rows) {
            const next = rows.length === limit && row === rows.at(-1);
            if (!write({ type: "message", message: encode(row) },
                       next ? () => setImmediate(replay) : undefined)) return;
            cursor = row.seq;
            replayed++;
            if (!mark()) return;
          }
          replaying = rows.length === limit;
          if (!replaying) report({ operation: "replay", count: replayed, seq: cursor, requestId });
        } catch {
          remove(to);
          report({ operation: "replay", error: "read_failed", requestId });
          write({ type: "error", code: "read_failed", to, requestId });
        }
      }

      remove(to);
      owned.set(to, sub);
      if (!routes.has(to)) routes.set(to, new Set());
      routes.get(to)!.add(sub);
      report({ operation: "subscribe", requestId });
      if (write({ type: "subscribed", to, requestId }) && replaying && mark()) replay();
    }

    function receive(input: unknown) {
      const start = performance.now();
      const duration = () => Math.round((performance.now() - start) * 1000) / 1000;
      const kind = object(input) ? input.type : undefined;
      const requestId = object(input) && typeof input.requestId === "string" ? input.requestId : undefined;
      function error(code: string) {
        const operation = kind === "send" || kind === "read" || kind === "subscribe" ||
          kind === "unsubscribe" || kind === "publish" ? kind : "invalid";
        const messageId = kind === "send" && object(input) && typeof input.id === "string" ? input.id : undefined;
        report({ operation, error: code, requestId, messageId, durationMs: duration() });
        return write({ type: "error", code, requestId });
      }
      if (!object(input) || (input.requestId !== undefined && !requestId)) return error("invalid_request");
      const { type, to } = input;
      if (type === "read") {
        const { from, id, afterSeq = 0, throughSeq = Number.MAX_SAFE_INTEGER, limit = 100 } = input;
        if ((to !== undefined && typeof to !== "string") || (from !== undefined && typeof from !== "string") ||
            (id !== undefined && typeof id !== "string") || (to === undefined && from === undefined && id === undefined) ||
            !sequence(afterSeq) || !sequence(throughSeq) || afterSeq > throughSeq ||
            !sequence(limit) || limit < 1 || limit > 100) return error("invalid_request");
        try {
          const filter = { to, from, id };
          let visible = readable(filter);
          if (from === undefined && to === undefined) {
            // Never reveal whether an inaccessible ID exists, including through the cursor.
            const match = log.read(filter, 0, 1)[0];
            visible = !!match && readable(match);
          } else if (!visible) return error("forbidden");
          const result = visible ? history(log, filter, afterSeq, throughSeq, limit)
            : { messages: [], throughSeq: 0, nextAfterSeq: afterSeq, hasMore: false };
          report({ operation: "read", count: result.messages.length, requestId, durationMs: duration() });
          return write({ type: "history", ...result, requestId });
        } catch { return error("read_failed"); }
      }
      if (typeof to !== "string") return error("invalid_request");
      if (type === "unsubscribe") {
        remove(to);
        report({ operation: type, requestId });
        return write({ type: "unsubscribed", to, requestId });
      }
      if (type !== "subscribe" && type !== "publish" && type !== "send") return error("invalid_request");
      if (type === "subscribe") {
        const { afterSeq = 0, afterId, live = false, sync = false } = input;
        if (typeof live !== "boolean" || typeof sync !== "boolean" || (afterSeq === null && (!live || sync))) {
          return error("invalid_request");
        }
        if (afterSeq !== null && !sequence(afterSeq)) return error("invalid_request");
        if (!maySubscribe(to, afterSeq, live)) return error("forbidden");
        if (!owned.has(to) && owned.size >= 128) return error("too_many_subscriptions");
        if (afterId !== undefined && (!afterSeq || typeof afterId !== "string")) return error("invalid_request");
        // A cursor belongs to this address. An optional ID catches sequence reuse after a restore.
        if (afterSeq) {
          try {
            const last = log.read(to, afterSeq - 1, 1)[0];
            if (last?.seq !== afterSeq || (afterId !== undefined && last.id !== afterId)) {
              return error("invalid_cursor");
            }
          } catch { return error("read_failed"); }
        }
        let boundary: number | undefined;
        try { if (sync) boundary = log.latest(to); }
        catch { return error("read_failed"); }
        return subscribe(to, afterSeq, live, boundary, requestId);
      }
      if (!allowed(type, to) || (input.from !== undefined && input.from !== from)) return error("forbidden");
      const route = routes.get(to);
      if (type === "publish") {
        if (input.data === undefined) return error("invalid_request");
        const packet = { type: "live", from, to, data: input.data };
        report({ operation: "publish" });
        if (route) for (const sub of route) sub.live(packet);
        return;
      }
      const { id, content, reply_to } = input;
      if (typeof id !== "string" || typeof content !== "string" ||
          (reply_to != null && typeof reply_to !== "string")) return error("invalid_request");
      let message: Message;
      try {
        message = log.send({ id, from, to, content, reply_to, meta: decodeMeta(input.meta) });
      } catch (cause) {
        if (cause instanceof MessageIdConflict) return error("id_conflict");
        return error(cause instanceof TypeError ? "invalid_request" : "write_failed");
      }
      const durationMs = duration();
      write({ type: "stored", message: encode(message), requestId });
      let queued = 0;
      if (route) for (const sub of route) if (sub.stored(message)) queued++;
      report({ operation: "send", messageId: message.id, seq: message.seq, requestId, queued, durationMs });
    }

    return { receive, close() { for (const to of owned.keys()) remove(to); } };
  };
}
