import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import type { Letter, ProductStore } from "./store.ts";

type Frame = {
  type: string; requestId?: string; code?: string; message: Letter;
  messages: Letter[]; throughSeq: number; nextAfterSeq: number; hasMore: boolean;
};

type Request = (packet: object) => Promise<Frame>;
// Separate credentials and sockets, shared transport and reconnect behaviour.
export async function openChannel(url: string, token: string, inbox?: {
  receive(item: Letter): void; sync(request: Request): Promise<void>;
}) {
  let socket: WebSocket | undefined, closing = false;
  let retry: NodeJS.Timeout | undefined, delay = 100;
  const pending = new Map<string, PromiseWithResolvers<Frame>>();

  async function request(packet: object) {
    if (socket?.readyState !== WebSocket.OPEN) throw new Error("gateway_unavailable");
    const requestId = randomUUID();
    const data = JSON.stringify({ ...packet, requestId });
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error("frame_too_large");
    const deferred = Promise.withResolvers<Frame>();
    pending.set(requestId, deferred);
    const timer = setTimeout(() => deferred.reject(new Error("unconfirmed")), 10_000);
    try {
      socket.send(data);
      const frame = await deferred.promise;
      if (frame.type === "error") throw new Error(frame.code);
      return frame;
    } finally { clearTimeout(timer); pending.delete(requestId); }
  }

  function close() {
    closing = true;
    clearTimeout(retry);
    socket?.terminate();
  }

  async function connect() {
    const ws = socket = new WebSocket(url, {
      headers: { Authorization: "Bearer " + token }, handshakeTimeout: 5000, maxPayload: 5 * 1024 * 1024,
    });
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      for (const item of pending.values()) item.reject(new Error("unconfirmed"));
      if (!closing) {
        retry = setTimeout(() => void connect().catch(() => socket?.terminate()), delay);
        delay = Math.min(delay * 2, 5000);
      }
    });
    await once(ws, "open");
    ws.on("message", raw => {
      try {
        const frame: Frame = JSON.parse(raw.toString());
        if (frame.type === "message") {
          if (!inbox) throw new Error("invalid_response");
          inbox.receive(frame.message);
        } else if (frame.requestId && frame.type !== "subscribed") {
          pending.get(frame.requestId)?.resolve(frame);
        }
      } catch { ws.terminate(); }
    });
    await inbox?.sync(request);
    delay = 100;
  }

  try { await connect(); }
  catch (error) { close(); throw error; }
  return { close, request };
}

export async function openMail(url: string, token: string, store: ProductStore,
  receive: (letter: Letter) => void) {
  const owner = store.owner;
  const { close, request } = await openChannel(url, token, {
    receive(item) {
      if (item.to !== owner) throw new Error("invalid_response");
      receive(item);
    }, sync,
  });
  async function sync(request: Request) {
    // Only the subscription advances the inbox watermark. A reply receipt
    // arriving ahead of another sender must never skip that sender's letter.
    const last = store.latest(false);
    const subscribed = await request({ type: "subscribe", to: owner, afterSeq: last?.seq ?? 0,
      afterId: last?.id, sync: true });
    if (subscribed.type !== "synced") throw new Error("invalid_response");
    let afterSeq = store.latest(true)?.seq ?? 0, throughSeq: number | undefined;
    for (;;) {
      const page = await request({ type: "read", from: owner, afterSeq, throughSeq });
      for (const item of page.messages) receive(item);
      if (!page.hasMore) break;
      afterSeq = page.nextAfterSeq;
      throughSeq = page.throughSeq;
    }
  }

  return {
    close,
    async read(id: string) {
      const [letter] = (await request({ type: "read", id, limit: 1 })).messages;
      if (letter && (letter.id !== id || (letter.from !== owner && letter.to !== owner))) {
        throw new Error("invalid_response");
      }
      return letter as Letter | undefined;
    },
    async send(id: string, to: string, content: string) {
      const { message } = await request({ type: "send", from: owner, id, to, content });
      if (message?.id !== id || message.from !== owner || message.to !== to ||
          message.content !== content) throw new Error("unconfirmed");
      return message;
    },
  };
}
export type Mail = Awaited<ReturnType<typeof openMail>>;
