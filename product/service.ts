import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { startApplication, type Application } from "../application/host.ts";
import type { Configuration } from "../interaction/settings.ts";
import { createChat, ids, receipt, directChatPolicy, allowAgentAction } from "./chat.ts";
import { collaboration } from "./collaboration.ts";
import { openActivity } from "./activity.ts";
import { requestActivity } from "./activity-query.ts";
import { SessionScheduler } from "./session-scheduler.ts";
import { openChannel, openMail, type Mail } from "./mail.ts";
import { conversations } from "./conversation.ts";
import { key, ProductStore, type Letter } from "./store.ts";
import { localWorkspaces, workspaceId, type WorkspaceEntry } from "./workspace.ts";

const text = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const request_id = text.max(256);
const session_id = text;
const contact_id = text;
const target = z.union([z.strictObject({ contact_id }), z.strictObject({ conversation_id: text })]);
const page = { limit: z.int().min(1).max(50).default(25), cursor: z.string().regex(/^\d{1,16}\.\d{1,16}$/).optional() };
const commands = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("contacts") }),
  z.strictObject({ action: z.literal("recent"), ...page }),
  z.strictObject({ action: z.literal("history"), target, ...page, view: z.literal("session").optional(),
    cursor: z.string().max(128).optional() }).refine(op => op.view === "session" || page.cursor.safeParse(op.cursor).success),
  z.strictObject({ action: z.enum(["start", "stop", "join"]), session_id }),
  z.strictObject({ action: z.literal("send"), target, request_id, content: text.refine(s => !!s.trim()),
    queue: z.boolean().optional(), wake: z.boolean().optional(), read_workspace: z.boolean().optional(),
    delivery_only: z.boolean().optional() }),
  z.strictObject({ action: z.literal("cancel"), request_id }),
  z.strictObject({ action: z.literal("send_now"), request_id, interrupt_request_id: request_id }),
  z.strictObject({ action: z.literal("inspect"), session_id }),
  z.strictObject({ action: z.literal("control"), session_id, request_id,
    control: z.enum(["model","compact"]), value: text.optional() }),
  z.strictObject({ action: z.literal("confirm_stopped"), session_id, run_id: text,
    verified_stopped: z.literal(true), evidence: text }),
  z.strictObject({ action: z.literal("turn"), request_id }),
  z.strictObject({ action: z.literal("request_activity"), request_id, view: z.literal("session") }),
  z.strictObject({ action: z.literal("star"), contact_id, starred: z.boolean() }),
  z.strictObject({ action: z.literal("workspaces"), instance_id: text }),
  z.strictObject({ action: z.literal("create"), instance_id: text, title: text.trim().min(1).max(256),
    request_id, workspace_id: workspaceId.optional() }),
]);

type Options = Pick<Parameters<typeof startApplication>[0],
  "directory" | "instances" | "communication" | "runTimeoutMs" | "allowControl" | "verifyStop" | "logDirectory"> & {
  owner?: string; sessions?: string[]; replySessions?: string[]; grants?: Configuration;
  peerTurns?: number; acpIsolationVerified?: boolean; workspaces?: Record<string,string>;
  publisher?: string; workspaceCatalog?: WorkspaceEntry[];
};

// A misspelled restriction must not enable the default policy.
const optionKeys: Record<keyof Options, true> = {
  directory: true, instances: true, communication: true, runTimeoutMs: true,
  owner: true, sessions: true, replySessions: true, grants: true,
  allowControl: true, verifyStop: true, logDirectory: true, peerTurns: true,
  acpIsolationVerified: true, workspaces: true, workspaceCatalog: true, publisher: true,
};

function sessionSet(input: unknown) {
  if (input === undefined) return;
  const result = z.array(text).safeParse(input);
  if (!result.success) throw new Error("invalid_sessions");
  return new Set(result.data);
}

export async function startProduct(options: Options, emit: (event: object) => void) {
  if (Object.keys(options).some(k => !Object.hasOwn(optionKeys, k))) throw new Error("invalid_configuration");
  const { directory, instances, communication, grants } = options;
  // Spreading null, false or [] would silently replace a malformed policy with
  // defaults. Check only the containers we merge. The host validates their contents.
  if (communication !== undefined && (communication === null || typeof communication !== "object" ||
      Array.isArray(communication) || (communication.clients !== undefined && !Array.isArray(communication.clients)))) {
    throw new Error("invalid_communication");
  }
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("private_directory_required");
  }
  const scope = sessionSet(options.sessions);
  const replySessions = sessionSet(options.replySessions);
  const peerTurns = options.peerTurns === undefined ? 0 : options.peerTurns;
  const publisher = options.publisher === undefined ? "host" : options.publisher;
  if (publisher !== "agent" && publisher !== "host") throw new Error("invalid_publisher");
  const autonomous = publisher === "agent";
  const mode = peerTurns ? "collaboration" : "direct";
  let activity: ReturnType<typeof openActivity>;
  const peers = collaboration(peerTurns, autonomous, (messageId, runId) => {
    const turn = store.forMessage(messageId);
    if (turn?.run_id === runId) return activity.start(turn);
  });
  // ACP may run tools without asking the host. The operator verifies the external sandbox.
  if ((peerTurns || autonomous) && options.acpIsolationVerified !== true &&
      Object.values(instances).some(instance => instance.adapter === "acp")) {
    throw new Error("acp_isolation_required");
  }
  const store = new ProductStore(join(directory, "product.sqlite3"),
    options.owner === undefined ? undefined : text.parse(options.owner), "startup");
  const owner = store.owner, token = randomUUID();
  const permitted = (id: string) => !scope || scope.has(id);
  const cleanup: Array<() => unknown> = [() => store.close(), () => activity?.close()];
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    const errors = [];
    for (const release of cleanup.reverse()) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "cleanup_unconfirmed");
  }
  try {
    const known = new Map<string, ReturnType<typeof ids>>();
    const scheduler = new SessionScheduler(changed);
    const historyToken = randomUUID();
    const directoryOptions = localWorkspaces(store, options);
    let toolsReady: (id:string) => boolean = () => false;
    const host = await startApplication({
      validation: directoryOptions.validation,
      directory, instances, runTimeoutMs: options.runTimeoutMs,
      logDirectory: options.logDirectory, allowControl: options.allowControl, verifyStop: options.verifyStop,
      communication: { ...communication, clients: [
        ...communication?.clients ?? [], { address: owner, token, readOwnSent: true },
      ] },
      historyReader: { token: historyToken, allows: id => known.has(id) },
      tools: { grants, onDelivery: peers.onDelivery, observe(event) {
        // A joined but stopped recipient has no active inbox. Invalidate the view
        // without pretending the recipient saw the message or starting a turn.
        if (event.status === "completed" && (event.operation === "action.send" || event.operation === "action.reply") &&
          event.target && known.has(event.target) && known.has(event.sessionId) && !app.status(event.target).receiving) {
          emit({ type: "session_reset" });
        }
      }, authorize: request => toolsReady(request.session_id) && (autonomous || allowAgentAction(owner, scheduler, request)) &&
        peers.authorize(request) },
    });
    cleanup.push(() => host.close());
    store.commitStartup();
    activity = openActivity(directory, owner);
    const workspaces = directoryOptions.attach(host);
    await workspaces.checkRestored(permitted);
    toolsReady = id => !workspaces.blocked(id);
    const { app } = workspaces;
    const profiles = scope ? [] : Object.keys(instances).map(instance_id =>
      ({ instance_id, agent: app.describe(instance_id).agent }));
    const stars = store.stars();
    const targets = new Map<string, string>();
    function register(peer: string) {
      if (!permitted(peer) || known.has(peer)) return;
      const pair = ids(owner, peer);
      known.set(peer, pair);
      targets.set(pair.contact_id, peer);
      targets.set(pair.conversation_id, peer);
    }
    for (const row of app.list()) register(row.session_id);
    type Target = z.infer<typeof target>;
    function resolve(target: Target) {
      const contact = "contact_id" in target;
      const id = contact ? target.contact_id : target.conversation_id;
      const peer = targets.get(id);
      if (!peer || known.get(peer)?.[contact ? "contact_id" : "conversation_id"] !== id) throw new Error("not_found");
      return peer;
    }

    const visible = (id: string) => known.has(id);
    const policy = directChatPolicy(app, { owner, peers, scheduler, visible, rules: communication?.rules, replySessions, grants, publisher,
      workspaceBlock: workspaces.blocked,
      workspace(peer) {
        if (peerTurns) return;
        const row = app.status(peer, { includeCwd: true });
        const profile = instances[row.instance_id];
        if (profile?.adapter === "claude-sdk" && profile.native_tools?.includes("Read")) {
          return workspaces.readable(peer, row.instance_id, row.cwd);
        }
      } });
    type Row = ReturnType<Application["list"]>[number];
    function contact(row: Omit<Row, "created_at">) {
      const { session_id: peer, agent, title, connected, joined, state, receiving, error } = row;
      const busy = scheduler.has(peer) || state === "running" || state === "busy";
      const workspaceError = workspaces.blocked(peer);
      const execution = policy.blocked(row,workspaceError);
      const queue = chat.queueStatus(row,workspaceError);
      const blocked = autonomous || queue.can_queue ? policy.sendBlock(row) : execution;
      return { ...known.get(peer)!, session_id: peer, name: title ?? peer, agent, starred: stars.has(peer),
        connected, joined, receiving, state, error: error ?? null, can_send: !blocked, blocked,
        ...queue, ...(autonomous && { publisher }), execution_blocked: execution,
        can_start: !workspaceError && !busy && (!connected || (joined && !receiving)) && state !== "unknown", can_stop: !busy && connected,
        can_join: !workspaceError && !busy && !joined && state !== "unknown", reply_allowed: policy.replyAllowed(peer) };
    }
    function describe(peer: string) {
      if (!known.has(peer)) throw new Error("not_found");
      return contact(app.status(peer));
    }
    function changed(peer: string) {
      if (known.has(peer)) emit({ type: "contact", contact: describe(peer) });
    }
    function message(letter: Letter) {
      const mine = letter.from === owner;
      const peer = mine ? letter.to : letter.from;
      const { id, seq, created_at, reply_to } = letter;
      const content = mine ? letter.content : store.body(letter);
      const t = mine && store.forMessage(id);
      return { ...known.get(peer)!, id, seq, created_at, mine, content, reply_to,
        ...(t && { turn: receipt(owner, t) }) };
    }
    // Initial replay is indexed before chat.restore(). Live delivery and
    // reconnects also reconcile a previously acknowledged answer.
    let onIndexed: ((letter: Letter) => void) | undefined;
    function receive(item: Letter) {
      const peer = item.from === owner ? item.to : item.from;
      if (!store.index(item) || !known.has(peer)) return;
      emit({ type: "message", message: message(item) });
      onIndexed?.(item);
    }
    const mail: Mail = await openMail(app.gateway().url, token, store, receive);
    cleanup.push(mail.close);
    const reader = await openChannel(app.gateway().url, historyToken);
    cleanup.push(reader.close);
    const sessions = conversations(reader, owner, known, message, emit);
    const chat = createChat(app, store, mail, policy, { scheduler, visible, receive, changed, emit });
    onIndexed = chat.observed;
    cleanup.push(app.watch(event => {
      if (event.type === "received" && !event.replay) {
        void sessions.received(event.session_id, event.id, event.seq);
      }
      if (event.type === "changed") {
        if (event.reason === "opened") register(event.session_id);
        if (event.reason === "inbox_closed" && visible(event.session_id)) emit({ type: "session_reset" });
        changed(event.session_id);
      }
    }));
    cleanup.push(chat.drain);
    await chat.restore();

    async function dispatch(input: unknown) {
      if (closing) throw new Error("closing");
      const parsed = commands.safeParse(input);
      if (!parsed.success) throw new Error("invalid_request");
      const op = parsed.data;
      switch (op.action) {
        case "contacts":
          return { contacts: app.list().filter(row => known.has(row.session_id)).map(contact), profiles,
            ...(scope ? {} : { policy: { mode, peer_turns: peerTurns,
              reply_restricted: !!replySessions || !!grants, actions_restricted: !!grants,
              sharing_configured: [...directoryOptions.defaults.keys()] } }) };
        case "workspaces":
        case "create": {
          if (!profiles.some(p => p.instance_id === op.instance_id)) throw new Error("forbidden");
          if (op.action === "workspaces") return directoryOptions.list(op.instance_id);
          const id = key("session", owner, op.request_id);
          if (await workspaces.create(id,op,known.has(id))) changed(id);
          return describe(id);
        }
        case "star": {
          const id = resolve({ contact_id: op.contact_id });
          store.star(id, op.starred);
          if (op.starred) stars.add(id); else stars.delete(id);
          changed(id);
          return describe(id);
        }
        case "start": case "stop": case "join": case "control": case "confirm_stopped": {
          const id = op.session_id;
          if (!known.has(id)) throw new Error("not_found");
          if (op.action === "control" && !options.allowControl) {
            throw new Error(scheduler.has(id) ? "session_busy" : "forbidden");
          }
          const release = scheduler.reserve(id);
          try {
            if (op.action === "confirm_stopped") return await app.confirmStopped(id, op.run_id, op.evidence);
            if (op.action === "control") {
              return await app.control({ session_id: id, run_id: key("product-control", owner, op.request_id),
                action: op.control, value: op.value });
            }
            if (op.action === "join") await app.configure(id, { join_communication: true });
            else await app[op.action](id);
          } finally { release(); }
          return describe(id);
        }
        case "send": return chat.send(resolve(op.target), op.request_id, op.content, op);
        case "cancel": return chat.cancel(op.request_id);
        case "send_now": return chat.sendNow(op.request_id, op.interrupt_request_id);
        case "inspect": {
          const id = op.session_id;
          if (!known.has(id)) throw new Error("not_found");
          const { state, actions, last_run, joined } = app.status(id);
          return { state, actions, last_run, mode, peer_turns: peerTurns,
            workspace: workspaces.details(id,known.keys()),
            registered_tools: joined ? app.toolNames(id) : [], can_read_workspace: !!policy.workspace(id),
            control_enabled: !!options.allowControl, recovery_enabled: !!options.verifyStop };
        }
        case "request_activity":
        case "turn": {
          const t = store.turn(op.request_id);
          if (!t || !known.has(t.peer)) throw new Error("not_found");
          if (op.action === "request_activity") {
            return requestActivity(t, activity.read(t), { owner, visible, reference: sessions.reference,
              inspect: (peer, run) => app.inspect(peer, run) });
          }
          return receipt(owner, t);
        }
        case "recent": case "history": {
          if (op.action === "history" && op.view === "session") {
            return sessions.history(resolve(op.target), op);
          }
          const peer = op.action === "history" ? resolve(op.target) : undefined;
          const { rows, next_cursor } = store.page(op, peer, known.keys());
          const messages = await Promise.all(rows.filter(row => known.has(row.peer)).map(async row => {
            const value = await mail.read(row.id);
            if (!value || value.seq !== row.seq || value.from !== (row.mine ? owner : row.peer) ||
                value.to !== (row.mine ? row.peer : owner)) throw new Error("history_mismatch");
            return message(value);
          }));
          if (peer) return { ...known.get(peer)!, messages: messages.reverse(), next_cursor };
          return { conversations: messages.map(last => ({ contact_id: last.contact_id,
            conversation_id: last.conversation_id, last })), next_cursor };
        }
      }
    }
    return { dispatch, close };
  } catch (error) { await close(); throw error; }
}
