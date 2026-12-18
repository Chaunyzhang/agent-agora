import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, unlinkSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { dataHome, setting } from "../naming.ts";
import { reason } from "../application/manager.ts";
import { startProduct } from "./service.ts";

// Only durable notifications get a resume cursor. A different server epoch
// or an evicted cursor requires reloading snapshots, never rerunning work.
function events() {
  const epoch = randomUUID();
  const streams = new Set<ServerResponse>();
  const history: { seq: number; line: string; bytes: number }[] = [];
  let seq = 0, bytes = 0;
  const cursor = () => epoch + "." + seq;
  function write(res: ServerResponse, line: string) {
    if (res.writableLength > 2 * 1024 * 1024) res.destroy();
    else if (!res.destroyed) res.write(line);
  }
  return {
    emit(event: object) {
      const live = "type" in event && event.type === "preview";
      if (!live) seq++;
      const line = JSON.stringify(live ? event : { ...event, cursor: cursor() }) + "\n";
      if (!live) {
        const size = Buffer.byteLength(line);
        history.push({ seq, line, bytes: size });
        bytes += size;
        while (history.length > 512 || bytes > 2 * 1024 * 1024) bytes -= history.shift()!.bytes;
      }
      for (const stream of streams) write(stream, line);
    },
    watch(res: ServerResponse, after: string | null) {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      const n = Number(after?.split(".")[1]);
      if (after !== epoch + "." + n || !Number.isSafeInteger(n) || n > seq ||
          n < (history[0]?.seq ?? seq + 1) - 1) {
        write(res, JSON.stringify({ type: "reset", cursor: cursor() }) + "\n");
      } else {
        for (const item of history) if (item.seq > n) write(res, item.line);
      }
      write(res, JSON.stringify({ type: "ready", cursor: cursor() }) + "\n");
      streams.add(res);
      res.once("close", () => streams.delete(res));
    },
  };
}

async function releaseStale(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("socket_path_in_use");
  const probe = createConnection(path);
  try { await once(probe, "connect"); throw new Error("socket_path_in_use"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
    const current = lstatSync(path);
    if (stat.ino !== current.ino || stat.dev !== current.dev || !current.isSocket()) throw new Error("socket_path_in_use");
    unlinkSync(path);
  } finally { probe.destroy(); }
}

export async function serveProduct(options: Parameters<typeof startProduct>[0]) {
  const path = join(options.directory, "product.sock");
  if (Buffer.byteLength(path) > 103) throw new Error("socket_path_too_long");
  const feed = events();
  const product = await startProduct(options, feed.emit);
  const active = new Set<Promise<unknown>>();
  let stopping: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    try {
      if (stopping || req.headers.origin || !req.url?.startsWith("/")) throw new Error("forbidden");
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && url.pathname === "/events") return feed.watch(res, url.searchParams.get("after"));
      if (req.method !== "POST" || req.url !== "/") throw new Error("invalid_request");
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        if ((length += chunk.length) > 1024 * 1024) throw new Error("frame_too_large");
        chunks.push(chunk);
      }
      if (stopping) throw new Error("closing");
      const result = product.dispatch(JSON.parse(Buffer.concat(chunks).toString()));
      active.add(result);
      try { res.end(JSON.stringify(await result)); }
      finally { active.delete(result); }
    } catch (error) {
      const code = error instanceof SyntaxError ? "invalid_request" : reason(error);
      res.writeHead(code === "forbidden" ? 403 : 400).end(JSON.stringify({ error: code }));
    }
  });
  try {
    await releaseStale(path);
    server.listen(path);
    await once(server, "listening");
  } catch (error) { await product.close(); throw error; }
  async function shutdown() {
    const ended = once(server, "close");
    server.close();
    server.closeAllConnections();
    await ended;
    await Promise.allSettled(active);
    await product.close();
  }
  return () => stopping ??= shutdown();
}

if (import.meta.main) {
  const env = process.env;
  try {
    const supported = new Set(["PRODUCT_ADDRESS", "PRODUCT_SESSIONS", "PRODUCT_REPLY_SESSIONS"]);
    if (Object.keys(env).some(key => key.startsWith("PRODUCT_") && !supported.has(key))) {
      throw new Error("invalid_configuration");
    }
    const grants = setting("ACTIONS");
    const budget = setting("RUN_TIMEOUT_MS");
    const close = await serveProduct({
      directory: dataHome(), instances: JSON.parse(setting("INSTANCES") ?? "{}"),
      owner: env.PRODUCT_ADDRESS,
      sessions: env.PRODUCT_SESSIONS === undefined ? undefined : JSON.parse(env.PRODUCT_SESSIONS),
      replySessions: env.PRODUCT_REPLY_SESSIONS === undefined ? undefined : JSON.parse(env.PRODUCT_REPLY_SESSIONS),
      communication: JSON.parse(setting("COMMUNICATION") ?? "{}"),
      grants: grants === undefined ? undefined : JSON.parse(grants),
      runTimeoutMs: budget ? Number(budget) : undefined,
    });
    const stop = () => void close().catch(() => { process.exitCode = 1; });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log('{"status":"ready"}');
  } catch (error) {
    process.exitCode = 1;
    console.error(JSON.stringify({ error: error instanceof SyntaxError ? "invalid_configuration" : reason(error) }));
  }
}
