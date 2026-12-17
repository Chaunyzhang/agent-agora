import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import type { Hooks, RunEvent } from "./contract.ts";
import type { AgentRuntime } from "./runtime.ts";

type Access = { url: string; token: string };
type Outgoing = { id: string; to: string; content: string; reply_to?: string | null; meta?: string | null };
type Message = { id: string; from: string; to: string; content: string };
type Request = { type: "read"; to: string; id: string; limit: 1 } | (Outgoing & { type: "send"; from?: string });
class Rejected extends Error {}
const maxFrame = 1024 * 1024;

// Only the gateway authenticates the sender. An optional assertion guards against using the wrong token.
export async function connectGateway({ url, token }: Access, expectedFrom?: string, handshake?: AbortSignal) {
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 5000, maxPayload: 5 * maxFrame,
  });
  ws.on("error", () => ws.terminate());
  try { await once(ws, "open", { signal: handshake }); }
  catch (error) {
    ws.terminate();
    handshake?.throwIfAborted();
    throw error;
  }
  const channel = requests(ws);
  return {
    get connected() { return channel.connected; },
    drain: channel.drain,
    read(to: string, id: string) {
      return channel.request({ type: "read", to, id, limit: 1 });
    },
    publish(to: string, data: unknown) {
      if (!channel.connected) return false;
      const frame = JSON.stringify({ type: "publish", from: expectedFrom, to, data });
      if (ws.bufferedAmount + Buffer.byteLength(frame) > maxFrame) return false;
      ws.send(frame);
      return true; // Queued locally. Live frames have no receipt.
    },
    send({ id, to, content, reply_to, meta }: Outgoing) {
      return channel.request({ type: "send", from: expectedFrom, id, to, content, reply_to, meta });
    },
    close() { ws.close(); },
  };
}

// Parse each reply once, even when several reads and writes are in flight.
function requests(ws: WebSocket) {
  type Response = { requestId: string; type: string; code?: string; message?: Message; messages?: Message[] };
  const pending = new Map<string, PromiseWithResolvers<Response>>();
  let draining: Promise<void> | undefined;
  // Retire immediately for new work. Every outstanding receipt already has its own deadline.
  function drain() {
    return draining ??= Promise.allSettled(Array.from(pending.values(), entry => entry.promise))
      .then(() => ws.terminate());
  }
  ws.once("close", () => {
    for (const entry of pending.values()) entry.reject(new Error("gateway_closed"));
  });
  ws.on("message", raw => {
    try {
      const frame: Response = JSON.parse(raw.toString());
      pending.get(frame.requestId)?.resolve(frame);
    } catch {
      for (const entry of pending.values()) entry.reject(new Error("invalid_response"));
      ws.terminate();
    }
  });
  function request(packet: Request) {
    const requestId = randomUUID();
    const data = JSON.stringify({ ...packet, requestId });
    if (Buffer.byteLength(data) > maxFrame) throw new Rejected("frame_too_large");
    if (draining || ws.readyState !== WebSocket.OPEN) throw new Error("gateway_closed");
    const entry = Promise.withResolvers<Response>();
    pending.set(requestId, entry);
    const timer = setTimeout(() => {
      void drain();
      entry.reject(new Error("gateway_timeout"));
    }, 10_000);
    try { ws.send(data, error => { if (error) entry.reject(new Error("gateway_closed")); }); }
    catch { entry.reject(new Error("gateway_closed")); }
    return entry.promise.then(response => {
      if (response.type === "error") {
        const code = response.code ?? "invalid_response";
        if (["forbidden", "id_conflict", "invalid_request"].includes(code)) throw new Rejected(code);
        throw new Error(code);
      }
      const expected = packet.type === "read" ? "history" : "stored";
      if (response.type !== expected) throw new Error("invalid_response");
      const item = expected === "stored" ? response.message : response.messages?.[0];
      if (!item) throw new Error("message_unavailable");
      if (item.id !== packet.id || item.to !== packet.to ||
          typeof item.from !== "string" || typeof item.content !== "string") throw new Error("invalid_response");
      return item;
    }).finally(() => { clearTimeout(timer); pending.delete(requestId); });
  }
  return { request, drain, get connected() { return !draining && ws.readyState === WebSocket.OPEN; } };
}

// One buffer per run. Only previews are coalesced, never the runtime's text or raw hooks.
type Output = Extract<RunEvent, { type: "output" }>;
export function previews(emit: (event: Output) => void, intervalMs = 50) {
  if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 1000) throw new Error("invalid_interval");
  let first = true, pending: Output | undefined, timer: NodeJS.Timeout | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const event = pending;
    pending = undefined;
    if (event) emit(event);
  }
  function push(event: RunEvent) {
    if (event.type !== "output") return;
    if (first || intervalMs === 0) {
      first = false;
      emit(event);
      return;
    }
    // A replacement supersedes buffered deltas. Limit accumulation even on synchronous bursts.
    if (pending && event.mode === "append" && pending.text.length + event.text.length > 65536) flush();
    if (pending && event.mode === "append") pending.text += event.text;
    else pending = { ...event };
    timer ??= setTimeout(flush, intervalMs);
  }
  return { push, flush };
}

// Point-to-point policy lives below. The transport above never starts an agent.
type Target = Access & {
  address: string; message_id: string; session_id: string; run_id: string; previewIntervalMs?: number;
};
type Reply = {
  type: "send"; from: string; to: string; id: string; content: string; reply_to: string; meta: string;
};

export async function storeReply(access: Access, reply: Reply) {
  const gateway = await connectGateway(access, reply.from);
  try { await gateway.send(reply); }
  finally { gateway.close(); }
}

// Only an explicit call authorizes one run. Reading history or subscribing cannot start it.
export async function replyOnce(runtime: AgentRuntime, target: Target, hooks: Hooks = {}) {
  const { address, message_id, session_id, run_id } = target;
  const gateway = await connectGateway(target, address);
  try {
    const { from: to, content: input } = await gateway.read(address, message_id);
    const preview = previews(({ mode, text }) => {
      gateway.publish(to, { run_id, reply_to: message_id, mode, text });
    }, target.previewIntervalMs);
    const result = await runtime.run({ session_id, run_id, input, source_id: message_id }, {
      approve: hooks.approve,
      onEvent(event) {
        preview.push(event);
        return hooks.onEvent?.(event);
      },
    }).finally(preview.flush);
    if (result.type === "duplicate" || !result.text ||
        (result.status !== "completed" && result.status !== "cancelled")) {
      return { result, delivery: "none" as const };
    }
    const reply: Reply = {
      type: "send", from: address, to, id: `reply:${run_id}`, content: result.text, reply_to: message_id,
      meta: JSON.stringify({ session_id, run_id, status: result.status }),
    };
    try {
      await gateway.send(reply);
      return { result, delivery: "stored" as const, reply };
    } catch (error) {
      const delivery = error instanceof Rejected ? "rejected" as const : "unconfirmed" as const;
      return { result, delivery, reply, error: (error as Error).message };
    }
  } finally { gateway.close(); }
}
