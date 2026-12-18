import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { previews } from "../agent/gateway-client.ts";
import type { Application } from "../application/host.ts";
import type { Communication } from "../application/access.ts";
import type { ToolOptions } from "../agent/communication.ts";
import type { Hooks } from "../agent/contract.ts";
import type { collaboration } from "./collaboration.ts";
import type { SessionScheduler } from "./session-scheduler.ts";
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
    ...(turn.publisher === "agent" && { publisher: turn.publisher, notice: turn.notice }),
    reply_id: status === "replied" || turn.publisher === "agent" ? reply_id : null,
    stored: seq !== null };
}

// The agent's tools cannot publish a second answer for a managed chat.
export function allowAgentAction(owner: string, scheduler: Pick<SessionScheduler, "has">,
  { session_id, action, target }: Parameters<NonNullable<ToolOptions["authorize"]>>[0]) {
  return !(scheduler.has(session_id) && target === owner && (action === "send" || action === "reply"));
}

type Session = Pick<ReturnType<Application["status"]>, "session_id" | "state" | "connected" | "joined" | "receiving">;
export function directChatPolicy(app: Application, options: {
  publisher: Turn["publisher"];
  owner: string; peers: ReturnType<typeof collaboration>; scheduler: Pick<SessionScheduler, "has">; visible(peer: string): boolean;
  workspace(peer: string): string | undefined;
  workspaceBlock(peer: string): string | null;
  rules?: Communication["rules"]; replySessions?: ReadonlySet<string>; grants?: Configuration;
}) {
  const { owner, peers, scheduler, visible, rules, replySessions, grants } = options;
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
  const replyAllowed = (peer: string) => permitted(peer) && replies.bind(peer).list().some(a => a.id === "reply");
  const { publisher } = options;
  function sendBlock({ session_id: peer, joined }: Session) {
    if (!joined) return "not_joined";
    const allowed = publisher === "agent" ? visible(peer) && canWrite(owner, peer) : replyAllowed(peer);
    return allowed ? null : "forbidden";
  }
  return {
    publisher, sendBlock, replyAllowed: (peer: string) => publisher === "host" && replyAllowed(peer),
    canWrite, peers, workspace: options.workspace, workspaceBlock: options.workspaceBlock,
    userAddress(peer: string) {
      return app.toolNames(peer).includes("discover") && canWrite(peer, owner) &&
        (!rules || rules.some(r => r.from === peer && r.discover.includes(owner)))
        ? owner : undefined;
    },
    approve({ peer, run_id }: Turn, workspace?: string): Hooks["approve"] {
      const approve = peers.approve(app, { session_id: peer, run_id })!;
      return async (request, signal) => {
        if (!workspace || request.tool !== "Read") return approve(request, signal);
        if (options.workspace(peer) !== workspace) return false;
        const path = (request.input as { file_path?: string })?.file_path;
        if (!path || request.session_id !== peer || request.run_id !== run_id || signal.aborted) return false;
        try { return realpathSync(resolve(workspace, path)).startsWith(workspace + sep); }
        catch { return false; }
      };
    },
    blocked(row: Session, workspaceError = options.workspaceBlock(row.session_id)) {
      const { session_id: peer, state, connected, receiving } = row;
      if (state === "unknown") return "session_uncertain";
      if (scheduler.has(peer) || state === "running" || state === "busy") return "session_busy";
      const denied = sendBlock(row);
      if (denied) return denied;
      if (workspaceError) return workspaceError;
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
    scheduler: SessionScheduler; visible(peer: string): boolean;
    receive(item: Letter): void; changed(id: string): void; emit(event: object): void;
  }) {
  const { owner } = store;
  const inflight = new Map<string, Promise<ReturnType<typeof receipt>>>();
  const tasks = new Set<Promise<void>>();
  type Waiting = { turn: Turn; content: string; ready: Promise<void> };
  type Queue = { current: Turn; waiting: Waiting[]; priority?: string };
  const queues = new Map<string, Queue>();
  function save(t: Turn, status: Turn["status"], error: string | null = null) {
    if (t.publisher === "agent") {
      // The user's inbox may have indexed a reply while the model was still running.
      t.reply_id ??= store.turn(t.request_id)!.reply_id;
      if (status === "completed" && t.reply_id) status = "replied";
    }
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
    if (t.publisher !== policy.publisher || t.publisher !== "host") return receipt(owner, t);
    if (!t.pending) throw new Error("reply_missing");
    if (!t.reply_id) {
      try {
        const stored = await policy.reply(t).catch(error => {
          // A local frame rejection precedes transmission. Store the full body
          // before submitting its digest, with the same idempotency key.
          if (reason(error) === "frame_too_large" && t.pending && !t.large_body) {
            t.large_body = t.pending;
            t.pending = key("long-answer", t.message_id, t.large_body);
            store.save(t);
          } else if (reason(error) !== "unconfirmed") throw error;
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
    if (t?.publisher === "agent") {
      if (t.peer === letter.from && t.reply_id === letter.id) io.emit({ type:"turn",turn:receipt(owner,t) });
      return;
    }
    if (t?.status !== "reply_pending" || t.reply_id !== letter.id ||
        t.peer !== letter.from || t.pending !== letter.content) return;
    complete(t);
    io.changed(t.peer);
  }

  async function execute(t: Turn, content: string, workspace?: string) {
    const preview = previews(({ mode, text }) => io.emit({ type: "preview",
      ...ids(owner, t.peer), message_id: t.message_id, mode, text }));
    save(t, "running");
    io.changed(t.peer);
    try {
      const result = await policy.peers.run(app, { ...io, owner, canWrite: policy.canWrite, userAddress: policy.userAddress,
        warn: code => { t.notice ??= code; } }, { session_id: t.peer, run_id: t.run_id },
        { id:t.message_id, seq:t.seq!, from:owner, to:t.peer, created_at:t.created_at!, content, reply_to:null }, {
        onEvent: t.publisher === "agent" ? undefined : preview.push, approve: policy.approve(t, workspace),
      }).finally(preview.flush);
      if (result.type === "duplicate") return reconcile(t);
      if (result.status !== "completed") {
        save(t, result.status === "unknown" ? "unknown" : "failed",
          "code" in result ? result.code : result.status);
      } else if (t.publisher === "agent") save(t, "completed");
      else if (!result.text) save(t, "failed", "empty_reply");
      else {
        t.pending = result.text;
        save(t, "reply_pending");
        await deliver(t);
      }
    } catch (error) {
      let recorded = true;
      try { app.inspect(t.peer, t.run_id); } catch (cause) { recorded = reason(cause) !== "run_missing"; }
      if (recorded) save(t, "unknown", reason(error));
      else notStarted(t, reason(error));
    }
  }

  function notStarted(t: Turn, code = "not_started") {
    if (t.publisher === "agent" && t.seq !== null) {
      t.notice ??= code;
      return save(t, "stored_only");
    }
    return save(t, "failed", code);
  }

  function reconcile(t: Turn) {
    try {
      const run = app.inspect(t.peer, t.run_id);
      if (run.status === "completed" && t.publisher === "agent") {
        // Only the root run is known after a crash. Never infer the outcome of missing peer runs.
        t.notice ??= "delivery_unconfirmed";
        save(t, "completed");
      } else if (run.status === "completed") save(t, "unknown", "reply_missing");
      else save(t, run.status === "failed" || run.status === "cancelled" ? "failed" : "unknown",
        run.error_code ?? run.status);
    } catch (error) {
      if (reason(error) !== "run_missing") throw error;
      notStarted(t);
    }
  }

  function confirm(t: Turn, letter: Letter) {
    if (letter.from !== owner || letter.to !== t.peer || letter.id !== t.message_id ||
        t.fingerprint !== key("input", letter.to, letter.content)) throw new Error("id_conflict");
    t.seq = letter.seq;
    t.created_at = letter.created_at;
    t.status = "stored";
  }

  function canQueue(row: Session, workspaceError = policy.workspaceBlock(row.session_id)) {
    return queues.has(row.session_id) && row.connected && row.receiving &&
      row.state !== "unknown" && !policy.sendBlock(row) && !workspaceError;
  }

  async function submit(t: Turn, content: string, queue: boolean) {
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
    try { confirm(t, letter); }
    catch (cause) { return save(t, "failed", reason(cause)); }
    const result = save(t, t.notice ? "stored_only" : queue ? "queued" : "stored");
    io.receive(letter);
    return result;
  }

  async function processQueue(t: Turn, content: string, workspace: string | undefined, release: () => void) {
    const queue: Queue = { current: t, waiting: [] };
    queues.set(t.peer, queue);
    try {
      await execute(t, content, workspace);
      while (queue.waiting.length) {
        // Selection changes execution order only. Pending writes stay serialized.
        const index = queue.priority === undefined ? 0 :
          queue.waiting.findIndex(item => item.turn.request_id === queue.priority);
        const next = queue.waiting[index];
        await next.ready;
        queue.waiting.splice(index, 1);
        queue.priority = undefined;
        const row = store.turn(next.turn.request_id)!;
        if (row.status !== "queued") continue;
        const current = app.status(row.peer);
        const workspaceError = policy.workspaceBlock(row.peer);
        if (current.state !== "idle" || !canQueue(current,workspaceError)) {
          notStarted(row, current.state === "unknown" ? "session_uncertain" : workspaceError ?? "not_started");
        } else {
          queue.current = row;
          await execute(row, next.content);
        }
      }
    } finally {
      // No await between checking the last item, closing admission and releasing.
      queues.delete(t.peer);
      release();
    }
  }

  async function accept(t: Turn, content: string, wake: boolean, workspace?: string) {
    const release = io.scheduler.reserve(t.peer);
    let executing = false;
    try {
      if (t.status === "reply_pending") return await deliver(t);
      if (wake) {
        try { await app.start(t.peer); }
        catch (error) { return save(t, "failed", reason(error)); }
        if (!app.status(t.peer).receiving) return save(t, "failed", "not_receiving");
      }
      const result = await submit(t, content, false);
      if (!result.stored) return result;
      const work = processQueue(t, content, workspace, release).finally(() => tasks.delete(work));
      tasks.add(work);
      void work.catch(() => {}); // recovery inspects the durable run if storage itself failed
      executing = true;
      return result;
    } finally {
      if (!executing) release();
    }
  }

  return {
    queueStatus(row: Session, workspaceError: string | null) {
      const queue = queues.get(row.session_id);
      return {
        can_queue: canQueue(row,workspaceError),
        running_request_id: queue?.current.status === "running" ? queue.current.request_id : null,
        interrupting_for: queue?.priority ?? null,
      };
    },
    sendNow(request: string, expected: string) {
      const t = store.turn(request);
      if (!t || !io.visible(t.peer)) throw new Error("not_found");
      const queue = queues.get(t.peer);
      if (t.status !== "queued" || !queue?.waiting.some(item => item.turn.request_id === request)) {
        throw new Error("not_queued");
      }
      // A delayed click must never cancel a different request.
      const current = queue.current;
      if (current.request_id !== expected || current.status !== "running") throw new Error("request_changed");
      if (queue.priority === request) return { requested: true };
      if (queue.priority !== undefined) throw new Error("interrupt_pending");
      const session = app.status(t.peer);
      if (!canQueue(session)) throw new Error(policy.sendBlock(session) ?? "interrupt_unavailable");
      const result = policy.peers.cancel(app, current.run_id, current.peer);
      if (!result.requested) throw new Error("interrupt_unavailable");
      queue.priority = request;
      io.changed(t.peer);
      return result;
    },
    observed,
    cancel(request: string) {
      const t = store.turn(request);
      if (!t || !io.visible(t.peer)) throw new Error("not_found");
      if (t.status === "queued") {
        save(t, "failed", "cancelled");
        const queue = queues.get(t.peer);
        if (queue?.priority === request) {
          queue.priority = undefined;
          io.changed(t.peer);
        }
        return { requested: true };
      }
      return t.status === "running" ? policy.peers.cancel(app, t.run_id, t.peer) : { requested: false };
    },
    send(peer: string, request: string, content: string, options: {
      queue?: boolean; wake?: boolean; read_workspace?: boolean; delivery_only?: boolean;
    } = {}) {
      const old = store.turn(request);
      if (old) {
        if (old.fingerprint !== key("input", peer, content)) throw new Error("id_conflict");
        const active = inflight.get(request);
        if (active) return active;
        if (io.scheduler.has(peer) || !["unconfirmed", "reply_pending"].includes(old.status)) {
          return receipt(owner, old);
        }
      }
      const { publisher } = policy;
      if (options.delivery_only && (publisher !== "agent" || options.wake || options.queue || options.read_workspace)) {
        throw new Error("invalid_request");
      }
      let wake = false, workspace: string | undefined;
      if (old?.status !== "reply_pending") {
        if (old && old.publisher !== publisher) return receipt(owner, old);
        if (options.read_workspace) {
          workspace = policy.workspace(peer);
          if (!workspace || options.queue) throw new Error("forbidden");
        }
        const queue = queues.get(peer)?.waiting;
        const current = app.status(peer);
        const denied = policy.sendBlock(current);
        if (denied && (publisher === "agent" || queue)) throw new Error(denied);
        if (queue && !old && options.queue !== false && !options.delivery_only && !workspace && canQueue(current)) {
          const turn = store.begin(request, peer, content, publisher);
          // Keep admission order on disk. A rejected write must not poison later submissions.
          const submitted = Promise.resolve(queue.at(-1)?.ready).then(() => submit(turn, content, true))
            .finally(() => inflight.delete(request));
          inflight.set(request, submitted);
          const ready = submitted.then(() => {}, () => {});
          queue.push({ turn, content, ready });
          return submitted;
        }
        const blocked = policy.blocked(current);
        wake = !!options.wake && (blocked === "offline" || blocked === "not_receiving");
        const notice = old?.notice ?? (wake ? null : blocked ?? (options.delivery_only ? "delivery_only" : null));
        if (publisher === "agent" && notice) {
          const letter = old ?? store.begin(request, peer, content, publisher, notice);
          letter.notice = notice;
          const submitted = submit(letter, content, false).finally(() => inflight.delete(request));
          inflight.set(request, submitted);
          return submitted;
        }
        if (blocked && !wake) throw new Error(blocked);
      }
      const t = old ?? store.begin(request, peer, content, publisher);
      const result = accept(t, content, wake, workspace).finally(() => inflight.delete(request));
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
