import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { previews } from "../agent/gateway-client.ts";
import type { Application } from "../application/host.ts";
import type { Communication } from "../application/access.ts";
import type { Hooks } from "../agent/contract.ts";
import type { collaboration } from "./collaboration.ts";
import type { SessionScheduler } from "./session-scheduler.ts";
import { reason } from "../application/manager.ts";
import { createInteraction } from "../interaction/invoke.ts";
import type { Configuration } from "../interaction/settings.ts";
import { presence } from "../interaction/actions/presence.ts";
import type { Mail } from "./mail.ts";
import { key, originalAdmission, type Letter, type Page, type ProductStore, type SendIntent, type Turn } from "./store.ts";

export function ids(owner: string, peer: string) {
  return { contact_id: key("contact", owner, peer), conversation_id: key("direct", owner, peer) };
}

function matchesRequest(owner: string, t: Turn) {
  return t.message_id === key("user-message", owner, t.request_id) && t.run_id === key("turn", t.peer, t.message_id);
}

export function matchesOriginal(owner: string, t: Turn, letter: Letter) {
  return letter.from === owner && letter.to === t.peer && letter.id === t.message_id && letter.reply_to === null &&
    t.fingerprint === key("input", letter.to, letter.content) && matchesRequest(owner, t) &&
    (t.seq === null || (t.seq === letter.seq && t.created_at === letter.created_at));
}

export function receipt(owner: string, turn: Turn) {
  const { peer, request_id, message_id, seq, created_at, status, error, reply_id } = turn;
  return { ...ids(owner, peer), request_id, message_id, seq, created_at, status, error,
    ...(turn.publisher === "agent" ? { publisher: turn.publisher, notice: turn.notice } :
      turn.notice ? { notice: turn.notice } : {}),
    reply_id: status === "replied" || turn.publisher === "agent" ? reply_id : null,
    stored: seq !== null };
}

type Session = Pick<ReturnType<Application["status"]>, "session_id" | "state" | "connected" | "joined" | "receiving">;
export function directChatPolicy(app: Application, options: {
  publisher: Turn["publisher"];
  owner: string; peers: ReturnType<typeof collaboration>; scheduler: Pick<SessionScheduler, "has">; visible(peer: string): boolean;
  external: ReadonlySet<string>; workspace(peer: string): string | undefined;
  workspaceBlock(peer: string): string | null;
  rules?: Communication["rules"]; replySessions?: ReadonlySet<string>; grants?: Configuration;
}) {
  const { owner, peers, scheduler, visible, rules, replySessions, grants } = options;
  const paths = rules && new Map(rules.map(r => [r.from, { send:new Set(r.send), discover:new Set(r.discover) }]));
  const canWrite = (from: string, to: string) => !paths || paths.get(from)?.send.has(to) === true;
  const canDiscover = (from: string, to: string) => !paths || paths.get(from)?.discover.has(to) === true;
  function replyPathBlock(peer: string) {
    if (!visible(peer)) return "forbidden";
    if (!canWrite(owner, peer)) return "user_path_denied";
    if (!canWrite(peer, owner)) return "return_path_denied";
    return replySessions && !replySessions.has(peer) ? "reply_scope_denied" : null;
  }
  // Host-only handle. The reply action resolves the recipient from the original
  // letter. This scope never changes the tools available inside an Agent.
  const replies = createInteraction(app, { defaults: ["reply"], actions: [presence],
    authorize: ({ session_id, action, target }) =>
      action === "reply" && target === owner && !replyPathBlock(session_id) });
  // Preserve existing restrictions until the owner sets a separate reply scope.
  if (replySessions === undefined && grants) replies.configure(grants);
  const { publisher } = options;
  const replySource = publisher === "agent" ? "disabled" : replySessions ? "explicit" : grants ? "reply_action" : "default";
  function hostReply(peer: string) {
    const blocked = publisher === "agent" ? "host_reply_disabled" : replyPathBlock(peer) ??
      (replies.bind(peer).list().some(a => a.id === "reply") ? null : "action_disabled");
    return { source: replySource, allowed: !blocked, blocked };
  }
  function storageBlock({ session_id: peer, joined }: Session) {
    if (!joined) return "not_joined";
    return visible(peer) && canWrite(owner, peer) ? null : "forbidden";
  }
  function sendBlock(row: Session) {
    return storageBlock(row) ?? (publisher === "host" && !hostReply(row.session_id).allowed ? "forbidden" : null);
  }
  function notificationsAllowed(peer: string) {
    return visible(peer) && peers.rules.notify(peer) && canWrite(peer, owner) && app.toolNames(peer).includes("send");
  }
  function sessionBlock({ session_id, state }: Session) {
    if (state === "unknown") return "session_uncertain";
    if (scheduler.has(session_id) || state === "running" || state === "busy") return "session_busy";
    return null;
  }
  function deliveryBlock(row: Session, workspaceError = options.workspaceBlock(row.session_id)) {
    return sendBlock(row) ?? workspaceError ?? (!row.connected ? "offline" : row.receiving ? null : "not_receiving");
  }
  function readiness(row: Session, workspaceError?: string | null) {
    const condition = sessionBlock(row) ?? deliveryBlock(row,workspaceError);
    const can_wake = condition === "offline" || condition === "not_receiving";
    return { condition, can_wake, execution_blocked: can_wake ? null : condition };
  }
  return {
    publisher, storageBlock, notificationsAllowed, sendBlock, sessionBlock, deliveryBlock,
    hostReply, canWrite, canDiscover, peers, external:options.external, workspace: options.workspace, workspaceBlock: options.workspaceBlock,
    userAddress(peer: string) {
      return notificationsAllowed(peer) && app.toolNames(peer).includes("discover") && canDiscover(peer, owner)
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
    readiness,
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
  type Operation = "check" | "send" | "reply";
  type Result = ReturnType<typeof receipt>;
  type Inflight = { tail: Promise<Result> } & Partial<Record<Operation, Promise<Result>>>;
  const inflight = new Map<string, Inflight>();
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

  function publicationError(request: string, error: unknown) {
    // A live inbox event can settle the receipt during an outstanding read.
    const current = store.turn(request)!;
    return current.status === "reply_pending" ? save(current, "reply_pending", reason(error)) : receipt(owner, current);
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
      } catch (error) { return publicationError(t.request_id, error); }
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
        external:policy.external, readWorkspace:workspace !== undefined, workspaceBlock:policy.workspaceBlock,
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

  function reconcile(t: Turn, mode: "online" | "restore" = "online") {
    if (originalAdmission(t)?.storageOnly) {
      save(t, "stored_only");
      return;
    }
    let run;
    try { run = app.inspect(t.peer, t.run_id); }
    catch (error) {
      // Keep a failed online check retryable. A failed startup lookup must
      // not prevent unrelated sessions from recovering or grant a new run.
      const code = reason(error);
      if (code === "run_missing") notStarted(t);
      else if (mode === "restore") save(t, "unknown", code);
      else throw error;
      return;
    }
    if (run.status === "completed" && t.publisher === "agent") {
      // Only the root run is known after a crash. Never infer the outcome of missing peer runs.
      t.notice ??= "delivery_unconfirmed";
      save(t, "completed");
    } else if (run.status === "completed") save(t, "unknown", "reply_missing");
    else save(t, run.status === "failed" || run.status === "cancelled" ? "failed" : "unknown",
      run.error_code ?? run.status);
  }

  function confirm(t: Turn, letter: Letter) {
    if (!matchesOriginal(owner, t, letter)) throw new Error("id_conflict");
    t.seq = letter.seq;
    t.created_at = letter.created_at;
    t.status = "stored";
  }

  function canQueue(row: Session, workspaceError = policy.workspaceBlock(row.session_id)) {
    return queues.has(row.session_id) && row.connected && row.receiving &&
      row.state !== "unknown" && !policy.sendBlock(row) && !workspaceError;
  }

  async function submit(t: Turn, content: string, status: "stored" | "queued" | "stored_only") {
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
    const result = save(t, status);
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
      if (wake) {
        try { await io.scheduler.prepare(t.peer, () => app.start(t.peer)); }
        catch (error) { return save(t, "failed", reason(error)); }
        // We hold the reservation, but the workspace or inbox can change during startup.
        const denied = policy.deliveryBlock(app.status(t.peer));
        if (denied) return save(t, "failed", denied);
      }
      const result = await submit(t, content, "stored");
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

  function track(request: string, work: Promise<Result>, operation: Operation = "send") {
    const pending: Inflight = inflight.get(request) ?? { tail: work };
    const result = work.finally(() => {
      if (pending[operation] === result) delete pending[operation];
      if (pending.tail === result) inflight.delete(request);
    });
    pending[operation] = result;
    pending.tail = result;
    inflight.set(request, pending);
    return result;
  }

  function submitRequest(peer: string, request: string, content: string, intent: SendIntent, old?: Turn,
    storageOnly = intent.delivery_only) {
    const { publisher } = policy;
    if (intent.delivery_only && (intent.wake || intent.queue || intent.read_workspace)) {
      throw new Error("invalid_request");
    }
    const current = app.status(peer);
    if (storageOnly) {
      const denied = policy.storageBlock(current);
      if (denied) throw new Error(denied);
      const note = policy.sessionBlock(current) ?? "delivery_only";
      return submit(old ?? store.begin(request,peer,content,publisher,note,intent,true),content,"stored_only");
    }
    let workspace: string | undefined;
    if (intent.read_workspace) {
      workspace = policy.workspace(peer);
      if (!workspace || intent.queue) throw new Error("forbidden");
    }
    const queue = queues.get(peer)?.waiting;
    const denied = policy.sendBlock(current);
    if (denied && (publisher === "agent" || queue)) throw new Error(denied);
    if (queue && !old && intent.queue && canQueue(current)) {
      const turn = store.begin(request, peer, content, publisher, null, intent);
      // Keep admission order on disk. A rejected write must not poison later submissions.
      const submitted = Promise.resolve(queue.at(-1)?.ready).then(() => submit(turn, content, "queued"));
      const ready = submitted.then(() => {}, () => {});
      queue.push({ turn, content, ready });
      return submitted;
    }
    const { condition: blocked, can_wake } = policy.readiness(current);
    const wake = intent.wake && can_wake;
    if (publisher === "agent" && blocked && !wake) {
      const turn = old ? store.restrictToStorage(old,intent,blocked) :
        store.begin(request,peer,content,publisher,blocked,intent,true);
      return submit(turn, content, "stored_only");
    }
    if (blocked && !wake) throw new Error(blocked);
    const t = old ?? store.begin(request, peer, content, publisher, null, intent);
    t.notice = null;
    return accept(t, content, wake, workspace);
  }

  function retryBlock(t: Turn, saved: ReturnType<typeof originalAdmission>) {
    if (!matchesRequest(owner, t)) return "recovery_conflict";
    if (t.publisher !== policy.publisher) return "publisher_changed";
    if (t.status === "unconfirmed" && saved?.storageOnly) return policy.storageBlock(app.status(t.peer));
    if (io.scheduler.has(t.peer)) return "session_busy";
    const current = app.status(t.peer);
    if (t.status === "reply_pending") {
      if (t.publisher !== "host" || !t.pending) return "reply_missing";
      if (t.reply_id) return "delivery_unconfirmed";
      try {
        if (app.inspect(t.peer, t.run_id).status !== "completed") return "recovery_conflict";
      } catch (error) { return reason(error); }
      return policy.sendBlock(current);
    }
    if (!saved) return "intent_unavailable";
    const intent = saved.options;
    if (intent.read_workspace && !policy.workspace(t.peer)) return "forbidden";
    if (t.publisher === "agent") return policy.sendBlock(current);
    const ready = policy.readiness(current);
    return intent.wake ? ready.execution_blocked : ready.condition;
  }

  function recovery(t: Turn) {
    const saved = originalAdmission(t);
    const operation = t.status === "unconfirmed" ? "send" : t.status === "reply_pending" ? "reply" : null;
    const blocked = operation && (inflight.has(t.request_id) ? "session_busy" : retryBlock(t, saved));
    return { turn: receipt(owner, t), intent: saved?.options ?? null, ...(saved?.storageOnly && {storage_only:true}),
      retry: blocked ? null : operation, blocked };
  }

  // A read can settle an existing receipt. It can never supply a new run.
  // A reply lookup uses the same operation ID as the original host action.
  // Require the actual matching message AND the owner's inbox index, without
  // advancing the inbox watermark from a point read.
  async function verified(t: Turn) {
    if (!matchesRequest(owner, t)) throw new Error("recovery_conflict");
    const original = await mail.read(t.message_id);
    if (t.status === "unconfirmed") {
      if (!original) {
        if (t.seq !== null || t.created_at !== null) throw new Error("history_mismatch");
        try { app.inspect(t.peer, t.run_id); }
        catch (error) {
          if (reason(error) === "run_missing") return false;
          throw error;
        }
        throw new Error("recovery_conflict");
      }
      confirm(t, original);
      io.receive(original);
      reconcile(t);
      return true;
    }
    if (!original || !t.seq) throw new Error("history_mismatch");
    if (!matchesOriginal(owner, t, original)) throw new Error("id_conflict");
    if (t.publisher !== "host" || !t.pending ||
        (t.large_body && t.pending !== key("long-answer", t.message_id, t.large_body))) throw new Error("reply_missing");
    const id = t.reply_id ?? key("message", t.peer, key("answer", t.run_id));
    const answer = await mail.read(id);
    if (!answer) {
      if (t.reply_id) throw new Error("history_mismatch");
      return false;
    }
    if (answer.from !== t.peer || answer.to !== owner || answer.reply_to !== t.message_id ||
        answer.content !== t.pending || answer.seq <= t.seq) throw new Error("id_conflict");
    if (store.turn(t.request_id)?.status === "reply_pending") {
      t.reply_id = id;
      if (store.received(id, t.peer)) complete(t);
      else store.save(t);
    }
    return true;
  }

  async function retry(t: Turn, operation: Operation, content?: string) {
    const settled = await verified(t);
    const current = store.turn(t.request_id)!;
    if (settled || operation === "check" || current.status !== t.status) return receipt(owner, current);
    const saved = originalAdmission(current);
    const blocked = retryBlock(current, saved);
    if (blocked) throw new Error(blocked);
    if (operation === "reply") {
      const release = io.scheduler.reserve(current.peer);
      try { return await deliver(current); }
      finally { release(); }
    }
    if (!saved || !content) throw new Error("intent_unavailable");
    return submitRequest(current.peer, current.request_id, content, saved.options, current, saved.storageOnly);
  }

  function resume(t: Turn, operation: Operation, content?: string) {
    if (operation === "send" && (!content || t.fingerprint !== key("input", t.peer, content))) {
      throw new Error("id_conflict");
    }
    // A queued check must not hide an outstanding write from its duplicates.
    // Checks arriving after a write wait for that write, even if an older
    // check is still running. Re-read after either success or rejection.
    const active = inflight.get(t.request_id);
    const same = active?.[operation];
    if (same && (operation !== "check" || same === active?.tail)) return same;
    async function proceed() {
      const current = active ? store.turn(t.request_id)! : t;
      if ((current.status !== "reply_pending" && current.status !== "unconfirmed") ||
          (operation === "send" && current.status !== "unconfirmed") ||
          (operation === "reply" && current.status !== "reply_pending")) return receipt(owner, current);
      return retry(current, operation, content);
    }
    return track(t.request_id, active ? active.tail.then(proceed, proceed) : proceed(), operation);
  }

  return {
    pendingRequests(peer: string, page: Page) {
      const { rows, next_cursor } = store.pending(peer, page);
      return { requests: rows.map(recovery), next_cursor };
    },
    async recover(t: Turn, operation: Operation, content?: string) {
      await resume(t, operation, content);
      return recovery(store.turn(t.request_id)!);
    },
    queueStatus(row: Session, workspaceError: string | null) {
      const queue = queues.get(row.session_id);
      return {
        can_queue: canQueue(row,workspaceError),
        queue_by_default: policy.peers.rules.settings.queue_by_default,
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
    send(peer: string, request: string, content: string, options: Partial<SendIntent> = {}) {
      const old = store.turn(request);
      if (old) {
        if (old.peer !== peer || old.fingerprint !== key("input", peer, content)) throw new Error("id_conflict");
        const saved = originalAdmission(old);
        if (saved && !saved.storageOnly && (old.status === "unconfirmed" || old.status === "reply_pending")) {
          if ((Object.keys(saved.options) as (keyof SendIntent)[]).some(k =>
            options[k] !== undefined && options[k] !== saved.options[k])) throw new Error("id_conflict");
        }
        const operation = old.status === "reply_pending" ? "reply" : "send";
        if (!inflight.get(request)?.[operation] && ((!saved?.storageOnly && io.scheduler.has(peer)) || old.publisher !== policy.publisher)) {
          return receipt(owner, old);
        }
        return resume(old, operation, content);
      }
      const intent = { queue: options.queue ?? (policy.peers.rules.settings.queue_by_default &&
          !options.read_workspace && !options.delivery_only),
        // Resolve once for a new chat only. An unconfirmed retry must not acquire
        // permission to start a session that was already connected at admission.
        wake: options.wake ?? (!options.delivery_only && !options.read_workspace &&
          policy.readiness(app.status(peer)).can_wake),
        read_workspace: !!options.read_workspace, delivery_only: !!options.delivery_only };
      return track(request, submitRequest(peer, request, content, intent));
    },
    async restore() {
      for (const prior of store.unfinished()) {
        if (!io.visible(prior.peer)) continue;
        const t = store.turn(prior.request_id)!;
        if (t.status !== prior.status) continue;
        if (t.status === "reply_pending") {
          try { await retry(t, "reply"); }
          catch (error) { publicationError(t.request_id, error); }
          continue;
        }
        if (t.seq === null) {
          let letter;
          try {
            letter = await mail.read(t.message_id);
            if (!letter) throw new Error("unconfirmed");
            confirm(t, letter);
          } catch (error) {
            const code = reason(error);
            save(t, code === "id_conflict" ? "failed" : "unconfirmed", code);
            continue;
          }
          io.receive(letter);
        }
        // Recovery never infers a new execution right from old mail.
        reconcile(t, "restore");
      }
    },
    async drain() {
      await Promise.allSettled(Array.from(inflight.values(), item => item.tail));
      await Promise.allSettled(tasks);
    },
  };
}
