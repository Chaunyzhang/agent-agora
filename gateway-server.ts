import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { createRouter, type Access } from "./gateway-router.ts";
import { MessageLog } from "./message-log.ts";
import { reporter, type Observer, type Report } from "./observation.ts";

export type Authenticate = (request: IncomingMessage) => Access | null | Promise<Access | null>;

const maxPayload = 1024 * 1024;
const maxBuffered = 12 * maxPayload;

// An unmatched surrogate would turn into a different address or ID in UTF-8.
function decodePacket(text: string): unknown {
  let valid = true;
  const packet = JSON.parse(text, (key, value: unknown) => {
    if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed()) ||
        (typeof value === "number" && !Number.isFinite(value))) valid = false;
    return value;
  });
  if (valid) return packet;
  // Keep only a usable correlation ID. Without a method the router rejects the frame.
  const id = packet?.requestId;
  return typeof id === "string" && id.length && id.isWellFormed() ? { requestId: id } : null;
}

export async function startGateway(options: {
  database: string;
  authenticate: Authenticate;
  port?: number;
  observe?: Observer;
}) {
  const log = new MessageLog(options.database, { exclusive: true });
  const connect = createRouter(log);
  const wsServer = new WebSocketServer({ noServer: true, maxPayload, clientTracking: false });
  const sockets = new Set<Socket>();
  const reportFor = reporter(options.observe);
  let connection = 0;
  let closing = false;

  function attach(ws: WebSocket, access: Access, report: Report) {
    const session = connect(access, (packet, flushed) => {
      if (closing || ws.readyState !== WebSocket.OPEN) return false;
      const text = JSON.stringify(packet);
      if (ws.bufferedAmount + Buffer.byteLength(text) > maxBuffered) {
        report({ operation: "backpressure", error: "slow_connection" });
        ws.close(1013, "Resume from your last saved sequence");
        return false;
      }
      ws.send(text, error => {
        if (error) ws.terminate();
        else flushed?.();
      });
      return true;
    }, report);
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      session.close();
      report({ operation: "close" });
    });
    ws.on("message", (data, binary) => {
      if (closing || ws.readyState !== WebSocket.OPEN) return;
      if (binary) return ws.close(1003, "JSON text required");
      let input: unknown;
      try { input = decodePacket(data.toString()); }
      catch { input = null; }
      session.receive(input);
    });
  }

  const server = createServer((_request, response) => response.writeHead(426).end());
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", async (request, socket, head) => {
    const report = reportFor(++connection);
    const start = performance.now();
    const abort = () => { socket.destroy(); };
    const reject = (status: string) => {
      if (!socket.destroyed && !socket.writableEnded) {
        report({ operation: "handshake", error: status, durationMs: performance.now() - start });
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, abort);
      }
    };
    socket.on("error", abort);
    // 收尾兜底：鉴权未返回时结束本次握手，不重试。
    const deadline = setTimeout(() => reject("504 Gateway Timeout"), 5000);
    socket.once("close", () => clearTimeout(deadline));
    let access: Access | null;
    try { access = await options.authenticate(request); }
    catch { return reject("503 Service Unavailable"); }
    if (closing || socket.destroyed || socket.writableEnded) return;
    if (!access || typeof access.from !== "string" || !access.from.isWellFormed() || typeof access.allow !== "function") {
      return reject("401 Unauthorized");
    }
    clearTimeout(deadline);
    socket.off("error", abort);
    wsServer.handleUpgrade(request, socket, head, ws => {
      report({ operation: "handshake", durationMs: performance.now() - start });
      attach(ws, access, report);
    });
  });

  try {
    server.listen(options.port ?? 0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    log.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    async close() {
      if (closing) return;
      closing = true;
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      wsServer.close();
      await closed;
      log.close();
    },
  };
}
