import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mcpProfile } from "../naming.ts";
import { startApplication, type Application } from "../application/host.ts";
import type { Configuration } from "../interaction/settings.ts";
import { createChat, ids, receipt, directChatPolicy, allowAgentAction } from "./chat.ts";
import { createExchange } from "./exchange.ts";
import { openMail, type Mail } from "./mail.ts";
import { key, ProductStore, type Letter } from "./store.ts";

const text = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const request_id = text.max(256);
const session_id = text;
const contact_id = text;
const target = z.union([z.strictObject({ contact_id }), z.strictObject({ conversation_id: text })]);
const page = { limit: z.int().min(1).max(50).default(25), cursor: z.string().regex(/^\d{1,16}\.\d{1,16}$/).optional() };
const commands = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("contacts") }),
  z.strictObject({ action: z.literal("recent"), ...page }),
  z.strictObject({ action: z.literal("history"), target, ...page }),
  z.strictObject({ action: z.enum(["start", "stop", "join"]), session_id }),
  z.strictObject({ action: z.literal("send"), target, request_id, content: text.refine(s => !!s.trim()) }),
  z.strictObject({ action: z.literal("exchange"), from: session_id, to: session_id, request_id,
    content: text.refine(s => !!s.trim()) }),
  z.strictObject({ action: z.literal("turn"), request_id }),
  z.strictObject({ action: z.literal("star"), contact_id, starred: z.boolean() }),
  z.strictObject({ action: z.literal("create"), instance_id: text, title: text.trim().min(1).max(256), request_id }),
]);

type Options = Pick<Parameters<typeof startApplication>[0], "directory" | "instances" | "communication" | "runTimeoutMs"> & {
  owner?: string; sessions?: string[]; replySessions?: string[]; grants?: Configuration; exchangePair?: string[];
};

function sessionSet(input: unknown) {
  if (input === undefined) return;
  const result = z.array(text).safeParse(input);
  if (!result.success) throw new Error("invalid_sessions");
  return new Set(result.data);
}

export async function startProduct(options: Options, emit: (event: object) => void) {
  const { directory, instances, communication, grants } = options;
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("private_directory_required");
  }
  const scope = sessionSet(options.sessions);
  const replySessions = sessionSet(options.replySessions);
  const profile = mcpProfile(directory);
  const mcpName = profile.name;
  const exchange = createExchange(options.exchangePair, grants, mcpName, communication?.rules);
  const store = new ProductStore(join(directory, "product.sqlite3"), options.owner === undefined ? undefined : text.parse(options.owner));
  const owner = store.owner, token = randomUUID(), active = new Set<string>();
  const permitted = (id: string) => !scope || scope.has(id);
  const cleanup: Array<() => unknown> = [() => store.close()];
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
    const app = await startApplication({
      directory, instances, runTimeoutMs: options.runTimeoutMs,
      communication: { ...communication, clients: [
        ...communication?.clients ?? [], { address: owner, token, readOwnSent: true },
      ] },
      tools: { grants, mcpName, authorize: request => allowAgentAction(owner, active, request) && exchange.authorize(request) },
    });
    cleanup.push(() => app.close());
    profile.initialize?.();
    const profiles = scope ? [] : Object.keys(instances).map(instance_id =>
      ({ instance_id, agent: app.describe(instance_id).agent }));
    const stars = store.stars();
    const known = new Map<string, ReturnType<typeof ids>>();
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
    const policy = directChatPolicy(app, { owner, active, visible, rules: communication?.rules, replySessions, grants });
    type Row = ReturnType<Application["list"]>[number];
    function contact(row: Omit<Row, "created_at">) {
      const { session_id: peer, agent, title, connected, joined, state, receiving, error } = row;
      const busy = active.has(peer) || state === "running" || state === "busy";
      const blocked = policy.blocked(row);
      return { ...known.get(peer)!, session_id: peer, name: title ?? peer, agent, starred: stars.has(peer),
        connected, joined, receiving, state, error: error ?? null, can_send: !blocked, blocked,
        can_start: !busy && (!connected || (joined && !receiving)) && state !== "unknown", can_stop: !busy && connected,
        can_join: !busy && !joined && state !== "unknown" };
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
      const { id, seq, created_at, content, reply_to } = letter;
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
    const chat = createChat(app, store, mail, policy, { active, visible, receive, changed, emit });
    onIndexed = chat.observed;
    cleanup.push(app.watch(event => {
      if (event.type === "changed") {
        if (event.reason === "opened") register(event.session_id);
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
          return { contacts: app.list().filter(row => known.has(row.session_id)).map(contact), profiles };
        case "create": {
          if (!profiles.some(p => p.instance_id === op.instance_id)) throw new Error("forbidden");
          const id = key("session", owner, op.request_id);
          const cwd = join(directory, "workspaces", id);
          mkdirSync(cwd, { recursive: true, mode: 0o700 });
          const row = app.open(id, op.instance_id, cwd);
          if (row.title && row.title !== op.title) throw new Error("id_conflict");
          if (!row.title) await app.configure(id, { title: op.title });
          return describe(id);
        }
        case "star": {
          const id = resolve({ contact_id: op.contact_id });
          store.star(id, op.starred);
          if (op.starred) stars.add(id); else stars.delete(id);
          changed(id);
          return describe(id);
        }
        case "start": case "stop": case "join": {
          const id = op.session_id;
          if (!known.has(id)) throw new Error("not_found");
          if (active.has(id)) throw new Error("session_busy");
          active.add(id);
          changed(id);
          try {
            if (op.action === "join") await app.configure(id, { join_communication: true });
            else await app[op.action](id);
          } finally { active.delete(id); changed(id); }
          return describe(id);
        }
        case "send": return chat.send(resolve(op.target), op.request_id, op.content);
        case "exchange": return exchange.run(app, op, { active, visible, changed });
        case "turn": {
          const t = store.turn(op.request_id);
          if (!t || !known.has(t.peer)) throw new Error("not_found");
          return receipt(owner, t);
        }
        case "recent": case "history": {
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
