import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, unlinkSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { dataHome, prefix, setting } from "../naming.ts";
import { reason } from "../application/manager.ts";
import { productRevision } from "./revision.mjs";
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
      let line = JSON.stringify(live ? event : { ...event, cursor: cursor() }) + "\n";
      // A very large preview must not disconnect subscribers. An oversized
      // durable notification invalidates the snapshot without losing its cursor.
      if (Buffer.byteLength(line) > 1024 * 1024) {
        if (live) return;
        line = JSON.stringify({ type: "reset", cursor: cursor() }) + "\n";
      }
      if (!live) {
        const size = Buffer.byteLength(line);
        history.push({ seq, line, bytes: size });
        bytes += size;
        while (history.length > 512 || bytes > 2 * 1024 * 1024) bytes -= history.shift()!.bytes;
      }
      for (const stream of streams) {
        if (!live || stream.writableLength < 256 * 1024) write(stream, line);
      }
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
  const deadline = AbortSignal.timeout(1000);
  try {
    await once(probe, "connect", { signal: deadline });
  } catch (error) {
    // A timeout gives no evidence that the owner has stopped.
    if (deadline.aborted) throw new Error("socket_path_in_use");
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
    const current = lstatSync(path);
    if (stat.ino !== current.ino || stat.dev !== current.dev || !current.isSocket()) throw new Error("socket_path_in_use");
    return unlinkSync(path);
  } finally { probe.destroy(); }
  throw new Error("socket_path_in_use");
}

export async function serveProduct(options: Parameters<typeof startProduct>[0], enrollments?: Record<string, string>) {
  const path = join(options.directory, "product.sock");
  if (Buffer.byteLength(path) > 103) throw new Error("socket_path_too_long");
  // Different replay buffers keep private traffic out of personal streams and their cursors.
  const feed = events(), sessions = events();
  const product = await startProduct(options, event => {
    if ("type" in event && event.type === "session_reset") return sessions.emit({ type: "reset" });
    if (!("type" in event) || event.type !== "peer_message") feed.emit(event);
    sessions.emit(event);
  }, enrollments);
  const active = new Set<Promise<unknown>>();
  let stopping: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader("hubdek-revision", productRevision);
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    try {
      if (stopping || req.headers.origin || !req.url?.startsWith("/")) throw new Error("forbidden");
      const url = new URL(req.url, "http://localhost");
      if (url.searchParams.get("revision") !== productRevision || url.searchParams.getAll("revision").length !== 1) {
        res.writeHead(409).end(JSON.stringify({ error: "runtime_mismatch" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/events") {
        const view = url.searchParams.get("view");
        if (view !== null && view !== "session") throw new Error("invalid_request");
        return (view ? sessions : feed).watch(res, url.searchParams.get("after"));
      }
      if (req.method !== "POST" || req.url !== "/?revision=" + productRevision) throw new Error("invalid_request");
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
  return Object.assign(() => stopping ??= shutdown(), { addWorkspace: product.addWorkspace });
}

if (import.meta.main) {
  const env = process.env;
  let invalidKey: string | undefined;
  try {
    const supported = new Set(["PRODUCT_ADDRESS", "PRODUCT_SESSIONS", "PRODUCT_REPLY_SESSIONS",
      "PRODUCT_PUBLISHER", "PRODUCT_INTERACTION_RULES", "PRODUCT_PEER_TURNS", "PRODUCT_PEER_EXECUTION", "PRODUCT_ACP_ISOLATION_VERIFIED", "PRODUCT_WORKSPACES",
      "PRODUCT_WORKSPACE_CATALOG", "PRODUCT_ORGANIZATION", ...[
        "HOME", "INSTANCES", "COMMUNICATION", "ACTIONS", "LOG_DIR", "RUN_TIMEOUT_MS", "ALLOW_CONTROL", "ALLOW_RECOVERY",
        // Other Hubdek entry points can share the environment. These grant nothing here.
        "ACCESS", "DB", "PORT", "SOCKET", "URL", "TOKEN", "MCP_URL", "MCP_TOKEN",
      ].map(key => prefix + key)]);
    invalidKey = Object.keys(env).find(key => {
      const upper = key.toUpperCase();
      return (upper.startsWith("PRODUCT_") || upper.startsWith(prefix)) && !supported.has(key);
    });
    if (invalidKey) throw new Error("invalid_configuration");
    const grants = setting("ACTIONS");
    const budget = setting("RUN_TIMEOUT_MS");
    if (env.PRODUCT_PEER_TURNS !== undefined && !/^(0|[1-9]\d*)$/.test(env.PRODUCT_PEER_TURNS)) {
      throw new Error("invalid_peer_turns");
    }
    const close = await serveProduct({
      directory: dataHome(), instances: JSON.parse(setting("INSTANCES") ?? "{}"),
      publisher: env.PRODUCT_PUBLISHER,
      interactionRules: env.PRODUCT_INTERACTION_RULES === undefined ? undefined : JSON.parse(env.PRODUCT_INTERACTION_RULES),
      owner: env.PRODUCT_ADDRESS,
      sessions: env.PRODUCT_SESSIONS === undefined ? undefined : JSON.parse(env.PRODUCT_SESSIONS),
      replySessions: env.PRODUCT_REPLY_SESSIONS === undefined ? undefined : JSON.parse(env.PRODUCT_REPLY_SESSIONS),
      peerExecution: env.PRODUCT_PEER_EXECUTION === undefined ? undefined : JSON.parse(env.PRODUCT_PEER_EXECUTION),
      peerTurns: env.PRODUCT_PEER_TURNS === undefined ? undefined : Number(env.PRODUCT_PEER_TURNS),
      organization: env.PRODUCT_ORGANIZATION === undefined ? undefined : JSON.parse(env.PRODUCT_ORGANIZATION),
      acpIsolationVerified: env.PRODUCT_ACP_ISOLATION_VERIFIED === "1",
      workspaces: env.PRODUCT_WORKSPACES === undefined ? undefined : JSON.parse(env.PRODUCT_WORKSPACES),
      workspaceCatalog: env.PRODUCT_WORKSPACE_CATALOG === undefined ? undefined : JSON.parse(env.PRODUCT_WORKSPACE_CATALOG),
      logDirectory: setting("LOG_DIR"),
      allowControl: setting("ALLOW_CONTROL") === "1" ? () => true : undefined,
      verifyStop: setting("ALLOW_RECOVERY") === "1" ? () => true : undefined,
      communication: JSON.parse(setting("COMMUNICATION") ?? "{}"),
      grants: grants === undefined ? undefined : JSON.parse(grants),
      runTimeoutMs: budget === undefined ? undefined : Number(budget),
    });
    const stop = () => void close().catch(() => { process.exitCode = 1; });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log('{"status":"ready"}');
  } catch (error) {
    process.exitCode = 1;
    const key = invalidKey && /^[A-Za-z0-9_]{1,64}$/.test(invalidKey) ? invalidKey : undefined;
    console.error(JSON.stringify({ error: error instanceof SyntaxError ? "invalid_configuration" : reason(error), key }));
  }
}
