import { previews } from "../agent/gateway-client.ts";
import type { Application } from "../application/host.ts";
import type { Communication } from "../application/access.ts";
import type { ToolOptions } from "../agent/communication.ts";
import { reason } from "../application/manager.ts";
import { createInteraction } from "../interaction/invoke.ts";
import type { Configuration } from "../interaction/settings.ts";
import { presence } from "../interaction/actions/presence.ts";
import type { Mail } from "./mail.ts";
import { key, type Letter, type ProductStore, type Turn } from "./store.ts";

export function ids(owner: string, peer: string) {
  return { contact_id: key("contact", owner, peer), conversation_id: key("direct", owner, peer) };
}

export function receipt(owner: string, turn: Turn) {
  const { peer, request_id, message_id, seq, created_at, status, error, reply_id } = turn;
  return { ...ids(owner, peer), request_id, message_id, seq, created_at, status, error,
    reply_id: status === "replied" ? reply_id : null,
    stored: seq !== null };
}

// The agent's tools cannot publish a second answer for a managed chat.
export function allowAgentAction(owner: string, active: ReadonlySet<string>,
  { session_id, action, target }: Parameters<NonNullable<ToolOptions["authorize"]>>[0]) {
  return !(active.has(session_id) && target === owner && (action === "send" || action === "reply"));
}

type Session = Pick<ReturnType<Application["status"]>, "session_id" | "state" | "connected" | "joined" | "receiving">;
export function directChatPolicy(app: Application, options: {
  owner: string; active: ReadonlySet<string>; visible(peer: string): boolean;
  rules?: Communication["rules"]; replySessions?: ReadonlySet<string>; grants?: Configuration;
}) {
  const { owner, active, visible, rules, replySessions, grants } = options;
  const paths = rules && new Map(rules.map(r => [r.from, new Set(r.send)]));
  const canWrite = (from: string, to: string) => !paths || paths.get(from)?.has(to) === true;
  const permitted = (peer: string) => visible(peer) && canWrite(owner, peer) && canWrite(peer, owner) &&
    (replySessions === undefined || replySessions.has(peer));
  // Host-only handle. The reply action resolves the recipient from the original
  // letter. This scope never changes the tools available inside an Agent.
  const replies = createInteraction(app, { defaults: ["reply"], actions: [presence],
    authorize: ({ session_id, action, target }) =>
      action === "reply" && target === owner && permitted(session_id) });
  // Preserve existing restrictions until the owner sets a separate reply scope.
  if (replySessions === undefined && grants) replies.configure(grants);
  return {
    blocked({ session_id: peer, state, connected, joined, receiving }: Session) {
      if (state === "unknown") return "session_uncertain";
      if (active.has(peer) || state === "running" || state === "busy") return "session_busy";
      if (!joined) return "not_joined";
      if (!permitted(peer) || !replies.bind(peer).list().some(a => a.id === "reply")) return "forbidden";
      if (!connected) return "offline";
      return receiving ? null : "not_receiving";
    },
    reply(t: Turn) {
      return replies.bind(t.peer).invoke("reply", {
        reply_to: t.message_id, content: t.pending, request_id: key("answer", t.run_id),
      });
    },
  };
}

export function createChat(app: Application, store: ProductStore, mail: Mail, policy: ReturnType<typeof directChatPolicy>,
  io: {
    active: Set<string>; visible(peer: string): boolean;
    receive(item: Letter): void; changed(id: string): void; emit(event: object): void;
  }) {
  const { owner } = store;
  const inflight = new Map<string, Promise<ReturnType<typeof receipt>>>();
  const tasks = new Set<Promise<void>>();
  function save(t: Turn, status: Turn["status"], error: string | null = null) {
    t.status = status;
    t.error = error;
    store.save(t);
    const result = receipt(owner, t);
    io.emit({ type: "turn", turn: result });
    return result;
  }

  function complete(t: Turn) {
    t.pending = null;
    return save(t, "replied");
  }

  // Both facts are required, in either order: the verified reply action's
  // stored ID, and the owner's subscription having indexed that exact ID.
  async function deliver(t: Turn) {
    if (!t.pending) throw new Error("reply_missing");
    if (!t.reply_id) {
      try {
        const stored = await policy.reply(t).catch(error => {
          // A lost sender receipt permits one idempotent resubmission, never a new run.
          if (reason(error) !== "unconfirmed") throw error;
          return policy.reply(t);
        });
        t.reply_id = stored.id;
      } catch (error) { return save(t, "reply_pending", reason(error)); }
    }
    if (store.received(t.reply_id, t.peer)) return complete(t);
    store.save(t);
    return receipt(owner, t);
  }

  function observed(letter: Letter) {
    if (!letter.reply_to || letter.to !== owner) return;
    const t = store.forMessage(letter.reply_to);
    if (t?.status !== "reply_pending" || t.reply_id !== letter.id ||
        t.peer !== letter.from || t.pending !== letter.content) return;
    complete(t);
    io.changed(t.peer);
  }

  async function execute(t: Turn, content: string) {
    const preview = previews(({ mode, text }) => io.emit({ type: "preview",
      ...ids(owner, t.peer), message_id: t.message_id, mode, text }));
    save(t, "running");
    try {
      const result = await app.run(t.peer, t.run_id, content, { onEvent: preview.push }).finally(preview.flush);
      if (result.type === "duplicate") return reconcile(t);
      if (result.status !== "completed") {
        save(t, result.status === "unknown" ? "unknown" : "failed",
          "code" in result ? result.code : result.status);
      } else if (!result.text) save(t, "failed", "empty_reply");
      else {
        t.pending = result.text;
        save(t, "reply_pending");
        await deliver(t);
      }
    } catch (error) {
      let recorded = true;
      try { app.inspect(t.peer, t.run_id); } catch (cause) { recorded = reason(cause) !== "run_missing"; }
      save(t, recorded ? "unknown" : "failed", reason(error));
    }
  }

  function reconcile(t: Turn) {
    try {
      const run = app.inspect(t.peer, t.run_id);
      if (run.status === "completed") save(t, "unknown", "reply_missing");
      else save(t, run.status === "failed" || run.status === "cancelled" ? "failed" : "unknown",
        run.error_code ?? run.status);
    } catch (error) {
      if (reason(error) !== "run_missing") throw error;
      save(t, "failed", "not_started");
    }
  }

  function confirm(t: Turn, letter: Letter) {
    if (letter.from !== owner || letter.to !== t.peer || letter.id !== t.message_id ||
        t.fingerprint !== key("input", letter.to, letter.content)) throw new Error("id_conflict");
    t.seq = letter.seq;
    t.created_at = letter.created_at;
    t.status = "stored";
  }

  function release(t: Turn) {
    io.active.delete(t.peer);
    io.changed(t.peer);
  }

  async function accept(t: Turn, content: string) {
    let executing = false;
    try {
      if (t.status === "reply_pending") return await deliver(t);
      let letter;
      try { letter = await mail.send(t.message_id, t.peer, content); }
      catch (cause) {
        const code = reason(cause);
        if (["id_conflict", "invalid_request", "forbidden", "frame_too_large"].includes(code)) {
          return save(t, "failed", code);
        }
        letter = await mail.read(t.message_id).catch(() => undefined);
        if (!letter) return save(t, "unconfirmed", code);
      }
      confirm(t, letter);
      const result = save(t, "stored");
      io.receive(letter);
      // The client owns the acknowledgement only. Its lifetime never controls the task.
      const work = execute(t, content).finally(() => {
        tasks.delete(work);
        release(t);
      });
      tasks.add(work);
      void work.catch(() => {}); // recovery inspects the durable run if storage itself failed
      executing = true;
      return result;
    } finally {
      if (!executing) release(t);
    }
  }

  return {
    observed,
    send(peer: string, request: string, content: string) {
      const old = store.turn(request);
      if (old) {
        if (old.fingerprint !== key("input", peer, content)) throw new Error("id_conflict");
        const active = inflight.get(request);
        if (active) return active;
        if (io.active.has(peer) || !["unconfirmed", "reply_pending"].includes(old.status)) {
          return receipt(owner, old);
        }
      }
      if (old?.status !== "reply_pending") {
        const blocked = policy.blocked(app.status(peer));
        if (blocked) throw new Error(blocked);
      }
      const t = old ?? store.begin(request, peer, content);
      io.active.add(peer);
      io.changed(peer);
      const result = accept(t, content).finally(() => inflight.delete(request));
      inflight.set(request, result);
      return result;
    },
    async restore() {
      for (const t of store.unfinished()) {
        if (!io.visible(t.peer)) continue;
        if (t.status === "reply_pending") { await deliver(t); continue; }
        if (t.seq === null) {
          const letter = await mail.read(t.message_id);
          if (!letter) { save(t, "unconfirmed", "unconfirmed"); continue; }
          confirm(t, letter);
          io.receive(letter);
        }
        // Recovery never infers a new execution right from old mail.
        reconcile(t);
      }
    },
    async drain() {
      await Promise.allSettled(inflight.values());
      await Promise.allSettled(tasks);
    },
  };
}
