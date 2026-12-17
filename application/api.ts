import { once } from "node:events";
import { lstatSync, unlinkSync } from "node:fs";
import { createServer, request, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { brand, dataHome, mcpProfile, prefix, setting, type McpName } from "../naming.ts";
import { z } from "zod";
import type { Hooks } from "../agent/contract.ts";
import { nativeToolNames } from "../agent/adapters/claude-sdk.ts";
import { previews } from "../agent/gateway-client.ts";
import { outgoing, SendError } from "../agent/packet.ts";
import { startApplication, type Application } from "./host.ts";
import { reason } from "./manager.ts";
import { changes } from "./settings.ts";

const text = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const session = { session_id: text };
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("gateway") }),
  z.strictObject({ action: z.literal("describe"), instance_id: text }),
  z.strictObject({ action: z.literal("control"), ...session, run_id: text,
    control: z.enum(["model", "compact"]), value: text.optional() }),
  z.strictObject({ action: z.literal("cancel"), ...session, run_id: text }),
  z.strictObject({ action: z.literal("confirm_stopped"), ...session, run_id: text,
    verified_stopped: z.literal(true), evidence: text }),
  z.strictObject({ action: z.literal("inspect"), ...session, run_id: text }),
  z.strictObject({ action: z.literal("open"), ...session, instance_id: text, cwd: text }),
  z.strictObject({ action: z.literal("configure"), ...session, settings: changes }),
  z.strictObject({ action: z.literal("status"), ...session, include_cwd: z.boolean().optional() }),
  ...(["start", "stop"] as const).map(action => z.strictObject({ action: z.literal(action), ...session })),
  z.strictObject({ action: z.literal("discover"), ...session, offset: z.number().int().nonnegative().optional() }),
  z.strictObject({ action: z.literal("send"), ...session, message: outgoing }),
  z.strictObject({ action: z.literal("read"), ...session, message_id: text }),
  z.strictObject({ action: z.literal("run"), ...session, run_id: text, input: z.string(),
    allow_communication: z.boolean().optional(), stream: z.boolean().optional(),
    timeout_ms: z.number().int().min(1).max(2 ** 31 - 1).optional(),
    attachments: z.array(z.strictObject({ name: text, uri: text })).optional(),
    include_activity: z.boolean().optional(),
    allow_native_tools: z.array(z.enum(nativeToolNames)).optional(),
    preview_interval_ms: z.number().int().min(0).max(1000).optional() }),
]);

function dispatch(app: Application, mcpName: McpName, op: z.infer<typeof command>, onEvent?: Hooks["onEvent"]) {
  if (op.action === "list") return app.list();
  if (op.action === "gateway") return app.gateway();
  if (op.action === "describe") return app.describe(op.instance_id);
  const id = op.session_id;
  switch (op.action) {
    case "open": return app.open(id, op.instance_id, op.cwd);
    case "configure": return app.configure(id, op.settings);
    case "status": return app.status(id, { includeCwd: op.include_cwd });
    case "start": return app.start(id);
    case "control": return app.control({ session_id: id, run_id: op.run_id, action: op.control, value: op.value });
    case "stop": return app.stop(id);
    case "cancel": return app.cancel(id, op.run_id);
    case "confirm_stopped": return app.confirmStopped(id, op.run_id, op.evidence);
    case "inspect": return app.inspect(id, op.run_id);
    case "discover": return app.discover(id, op.offset);
    case "send": return app.send(id, op.message);
    case "read": return app.read(id, op.message_id);
    case "run": return app.run(id, op.run_id, op.input, {
      onEvent, timeoutMs: op.timeout_ms, attachments: op.attachments,
      approve: async ({ tool, input }) => {
        if (op.allow_native_tools?.some(name => name === tool)) return app.status(id).adapter === "claude-sdk";
        const call = input as { server?: string; tool?: string };
        return op.allow_communication === true && call?.server === mcpName && typeof call.tool === "string" &&
          tool === mcpName + ": " + call.tool && app.toolNames(id).includes(call.tool);
      },
    });
  }
}

// The socket belongs to the local application owner. It is never an agent tool.
function socketPath(directory: string, override?: string) {
  const path = override ?? join(directory, "app.sock");
  if (override !== undefined) {
    if (!isAbsolute(path) || !path.isWellFormed() || path.includes("\0")) throw new Error("invalid_socket_path");
    const parent = lstatSync(dirname(path));
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) {
      throw new Error("private_directory_required");
    }
  }
  if (Buffer.byteLength(path) > 103) throw new Error("socket_path_too_long");
  return path;
}

// A failed connect only proves a stale socket when the kernel explicitly refuses it.
async function staleSocket(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isSocket() || Number(file.uid) !== process.getuid?.()) throw new Error("socket_path_in_use");
  const probe = createConnection(path);
  try { await once(probe, "connect", { signal: AbortSignal.timeout(1000) }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return file;
  } finally { probe.destroy(); }
  throw new Error("socket_path_in_use");
}

function endStream(res: ServerResponse, result: unknown) {
  if (res.destroyed) return;
  // Only time out an idle final write. Node can renew the interval on write progress.
  res.setTimeout(30_000, () => res.destroy());
  res.end(JSON.stringify(result) + "\n");
}

export async function serve(options: Parameters<typeof startApplication>[0] & { socketPath?: string }) {
  const path = socketPath(options.directory, options.socketPath);
  // Reject custom path conflicts before restoring any auto-started sessions.
  const custom = options.socketPath !== undefined;
  const previous = custom ? await staleSocket(path) : undefined;
  const profile = mcpProfile(options.directory);
  const mcpName = options.tools?.mcpName ?? profile.name;
  const app = await startApplication({ ...options, tools: { ...options.tools, mcpName } });
  const watchers = new Set<ServerResponse>();
  let stopping = false;
  const server = createServer(async (req, res) => {
    if (stopping) return res.writeHead(503).end();
    if (req.method === "GET" && req.url === "/events") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ type: "snapshot", sessions: app.list() }) + "\n");
      const off = app.watch(event => {
        if (!stopping && !res.write(JSON.stringify(event) + "\n")) res.destroy();
      });
      watchers.add(res);
      res.once("close", () => { off(); watchers.delete(res); });
      return;
    }
    res.setHeader("content-type", "application/json");
    try {
      if (req.method !== "POST" || req.url !== "/") throw new Error("invalid_request");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        if ((bytes += chunk.length) > 1024 * 1024) throw new Error("frame_too_large");
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { throw new Error("invalid_request"); }
      const parsed = command.safeParse(body);
      if (!parsed.success) throw new Error("invalid_request");
      const op = parsed.data;
      if (op.action === "run" && op.stream) {
        // Only the requester sees the text. A slow/disconnected observer cannot cancel the run.
        res.setHeader("content-type", "application/x-ndjson");
        let muted = false;
        const write: NonNullable<Hooks["onEvent"]> = event => {
          if (res.destroyed || muted) return;
          const line = JSON.stringify(event) + "\n";
          // After a missed delta the preview can no longer be reconstructed. Keep the full result.
          if (res.writableLength + Buffer.byteLength(line) > 1024 * 1024) {
            muted = true;
            return;
          }
          res.write(line);
        };
        const preview = previews(write, op.preview_interval_ms);
        const result = await Promise.resolve(dispatch(app, mcpName, op, event => {
          if (op.include_activity && event.type === "activity") {
            preview.flush();
            write(event);
          } else preview.push(event);
        })).finally(preview.flush);
        endStream(res, result);
      } else {
        const result = await dispatch(app, mcpName, op);
        res.end(JSON.stringify(result));
      }
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return endStream(res, { type: "error", error: reason(error) });
      res.setHeader("content-type", "application/json");
      res.writeHead(400).end(JSON.stringify({ error: reason(error),
        request_id: error instanceof SendError ? error.requestId : undefined }));
    }
  });
  try {
    if (mcpName === profile.name) profile.initialize?.();
    // Only the exclusive DB owner may remove the exact socket we probed.
    const stale = custom ? previous : await staleSocket(path);
    if (stale) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!current?.isSocket() || current.dev !== stale.dev || current.ino !== stale.ino ||
          current.ctimeNs !== stale.ctimeNs) throw new Error("socket_path_in_use");
      unlinkSync(path);
    }
    server.listen(path);
    await once(server, "listening");
  } catch (error) {
    await app.close();
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error("socket_path_in_use");
    throw error;
  }
  return async () => {
    stopping = true;
    const stopped = once(server, "close");
    server.close();
    for (const client of watchers) client.end();
    await stopped;
    await app.close();
  };
}

function completed(line: string) {
  try {
    const result = JSON.parse(line);
    return ["finished", "duplicate"].includes(result.type) && result.status === "completed";
  } catch { return false; }
}

async function client(directory: string, body?: { action: string }) {
  const req = request({ socketPath: socketPath(directory, setting("SOCKET")), agent: false,
    path: body ? "/" : "/events", method: body ? "POST" : "GET" });
  const response = once(req, "response");
  req.end(body && JSON.stringify(body));
  const [res] = await response;
  if (res.statusCode !== 200) process.exitCode = 1;
  if (body && res.headers["content-type"] === "application/x-ndjson") {
    // Forward immediately. Only LF separates frames. U+2028 and U+2029 are valid JSON text.
    let partial = "", last = "";
    for await (const chunk of res.setEncoding("utf8")) {
      if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
      const lines: string[] = chunk.split("\n");
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      if (lines.length) last = lines.at(-1)!;
    }
    if (partial || !completed(last)) process.exitCode = 1;
    return;
  }
  if (body?.action === "run" || body?.action === "control") {
    let line = "";
    for await (const chunk of res.setEncoding("utf8")) line += chunk;
    if (!completed(line)) process.exitCode = 1;
    process.stdout.write(line);
  } else {
    for await (const chunk of res) process.stdout.write(chunk);
  }
  if (body) process.stdout.write("\n");
}

if (import.meta.main) {
  const [action = "serve", raw, ...extra] = process.argv.slice(2);
  try {
    if (extra.length || (raw && ["serve", "watch"].includes(action))) throw new Error("invalid_request");
    if (["help", "--help", "-h"].includes(action)) {
      console.log(`${brand}
node application/api.ts <action> [JSON]
serve | watch | list | gateway
describe {instance_id} | open {session_id,instance_id,cwd}
status {session_id[,include_cwd]} | start | stop | discover {session_id}
configure {session_id,settings} | send {session_id,message} | read {session_id,message_id}
run {session_id,run_id,input[,stream,include_activity,timeout_ms,attachments,allow_communication,allow_native_tools]}
inspect | cancel {session_id,run_id}
control {session_id,run_id,control:"model"|"compact"[,value]}
confirm_stopped {session_id,run_id,verified_stopped:true,evidence}
${["HOME", "SOCKET", "INSTANCES", "RUN_TIMEOUT_MS", "ALLOW_CONTROL", "ALLOW_RECOVERY",
  "COMMUNICATION", "ACTIONS", "LOG_DIR"].map(key => prefix + key).join("  ")}`);
    } else if (action === "serve") {
      const directory = dataHome();
      const instances = JSON.parse(setting("INSTANCES") ?? "{}");
      const communication = JSON.parse(setting("COMMUNICATION") ?? "{}");
      const rawGrants = setting("ACTIONS");
      const grants = rawGrants === undefined ? undefined : JSON.parse(rawGrants);
      // Only the private management socket accepts explicit operator attestations.
      const verifyStop = setting("ALLOW_RECOVERY") === "1" ? () => true : undefined;
      const allowControl = setting("ALLOW_CONTROL") === "1" ? () => true : undefined;
      const budget = setting("RUN_TIMEOUT_MS");
      const ready = serve({ directory, socketPath: setting("SOCKET"), instances, communication,
        tools: { grants }, verifyStop, allowControl,
        runTimeoutMs: budget === undefined ? undefined : Number(budget), logDirectory: setting("LOG_DIR") });
      let stopping = false;
      async function stop() {
        if (stopping) return;
        stopping = true;
        try { await (await ready)(); }
        catch { console.error('{"error":"cleanup_unconfirmed"}'); process.exitCode = 1; }
      }
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      await ready;
      if (!stopping) console.log('{"status":"ready"}');
    } else if (action === "watch") await client(dataHome());
    else await client(dataHome(), { ...JSON.parse(raw ?? "{}"), action });
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof SyntaxError ? "invalid_json" : reason(error) }));
    process.exitCode = 1;
  }
}
