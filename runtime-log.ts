import { randomUUID } from "node:crypto";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { slug } from "./naming.ts";

// Keep the writer independent of event producers. Only these operational fields go to disk.
const fields = ["connection", "requestId", "messageId", "seq", "count", "queued", "durationMs",
  "sessionId", "runId", "status", "error"] as const;
type LogRecord = Readonly<{ at: string; operation: string } &
  Partial<Record<typeof fields[number], string | number>>>;
const columns = ["at", "operation", ...fields, "dropped"];

// One writer per plugin. Use new files even after a restart, never truncate an existing log.
export function runtimeLog(directory: string, maxBytes = 8 * 1024 * 1024) {
  const prefix = `${slug}-${Date.now()}-${randomUUID()}`;
  let part = 0;
  let file: FileHandle | undefined;
  let bytes = 0, pending = 0, dropped = 0;
  let closed = false, failed = false;
  let tail = Promise.resolve();

  function disable() {
    if (!failed) process.stderr.write('{"error":"runtime_log_unavailable"}\n');
    failed = true;
  }

  const observe = (event: LogRecord) => {
    if (closed || failed) return;
    if (pending >= 2048) { dropped++; return; }
    pending++;
    tail = tail.then(async () => {
      if (failed) return;
      const line = JSON.stringify(dropped ? { ...event, dropped } : event, columns) + "\n";
      dropped = 0;
      const size = Buffer.byteLength(line);
      if (!file || bytes + size > maxBytes) {
        await file?.close();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const name = prefix + "-" + String(++part).padStart(6, "0") + ".jsonl";
        file = await open(join(directory, name), "wx", 0o600);
        bytes = 0;
      }
      await file.writeFile(line);
      bytes += size;
    }).catch(disable).finally(() => { pending--; });
  };

  return {
    observe,
    async close() {
      closed = true;
      await tail;
      await file?.close().catch(disable);
    },
  };
}
