import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { WebSocket } from "ws";

export type Letter = Readonly<{
  seq: number; id: string; from: string; to: string; content: string;
  reply_to: string | null; created_at: string; replay: boolean;
}>;
type Cursor = { to: string; seq: number; id: string };

function readCursor(file: string | undefined, to: string): Cursor | undefined {
  if (!file) return;
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c.to === to && Number.isSafeInteger(c.seq) && c.seq > 0 && typeof c.id === "string") return c;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  throw new Error("invalid_cursor");
}

async function saveCursor(file: string, cursor: Cursor) {
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(cursor), { flag: "wx", mode: 0o600, flush: true });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

// A separate connection keeps a slow receiver from holding up send receipts.
export async function subscribe(
  url: string, token: string, to: string, file: string | undefined,
  receive: (letter: Letter) => Promise<void>,
) {
  let cursor = readCursor(file, to);
  const ws = new WebSocket(url, {
    headers: { Authorization: "Bearer " + token }, handshakeTimeout: 5000, maxPayload: 5 * 1024 * 1024,
  });
  const ready = Promise.withResolvers<void>();
  let stopping = false, subscribed = false, replay = true;
  ws.on("error", () => ws.terminate());
  ws.once("open", () => ws.send(JSON.stringify({
    type: "subscribe", to, afterSeq: cursor?.seq ?? 0, afterId: cursor?.id, sync: true,
  })));
  // 收尾兜底：已握手但未返回订阅结果时关闭本次连接。
  const deadline = setTimeout(() => ws.terminate(), 10_000);
  async function consume() {
    try {
      // Pause the socket while the caller is busy. No polling or unbounded application queue.
      const frames = on(ws, "message", { close: ["close"], highWaterMark: 8, lowWaterMark: 2 });
      for await (const [raw] of frames) {
        if (stopping) break;
        const frame = JSON.parse(raw.toString());
        if (frame.type === "error") return String(frame.code);
        if (frame.type === "subscribed" && frame.to === to) {
          subscribed = true;
          ready.resolve();
          continue;
        }
        if (!subscribed) return "invalid_response";
        if (frame.type === "synced" && frame.to === to) { replay = false; continue; }
        if (frame.type !== "message") return "invalid_response";
        const { seq, id, from, content, reply_to, created_at, to: target } = frame.message;
        if (target !== to || !Number.isSafeInteger(seq) || seq <= (cursor?.seq ?? 0) ||
            ![id, from, content].every(v => typeof v === "string")) return "invalid_response";
        try { await receive(Object.freeze({ seq, id, from, to, content, reply_to, created_at, replay })); }
        catch (error) {
          const code = (error as Error)?.message;
          return ["session_busy", "session_uncertain", "run_conflict"].includes(code) ? code : "receive_failed";
        }
        // Do not expose progress or deliver the next letter until this checkpoint is durable.
        const next = { seq, id, to };
        try { if (file) await saveCursor(file, next); }
        catch { return "cursor_failed"; }
        cursor = next;
      }
    } catch { return stopping ? "closed" : "gateway_closed"; }
    finally { ws.terminate(); }
    return stopping ? "closed" : "gateway_closed";
  }
  const done = consume();
  void done.then(reason => ready.reject(new Error(reason)));
  try { await ready.promise; }
  finally { clearTimeout(deadline); }
  return {
    get connected() { return !stopping && ws.readyState === WebSocket.OPEN; },
    get cursor() { return cursor && { ...cursor }; },
    done,
    close() { stopping = true; ws.terminate(); return done; },
  };
}
