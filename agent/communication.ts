import { createHash, randomUUID } from "node:crypto";
import type { Hooks, Session } from "./contract.ts";
import { connectGateway } from "./gateway-client.ts";
import { subscribe, type Letter } from "./inbox.ts";
import { outgoing, SendError, type Messages } from "./packet.ts";
import { aliases, menu, reservedTools, startTools, type Peer } from "./mcp.ts";
import { createInteraction, directActions, type Options } from "../interaction/invoke.ts";
import type { Configuration } from "../interaction/settings.ts";
import type { AgentRuntime } from "./runtime.ts";
import { slug, type McpName } from "../naming.ts";

type Member = {
  token: string; title?: string; targets?: readonly string[]; discover?: readonly string[];
  getTitle?(): string | undefined;
};
type Run = (hooks?: Hooks) => ReturnType<AgentRuntime["run"]>;
type Listener = {
  cursorFile?: string;
  onMessage(letter: Letter, run: Run): void | Promise<void>;
};
type Inbox = Awaited<ReturnType<typeof subscribe>>;
type Registered = Peer & Messages & {
  read(id: string): Promise<{ id: string; from: string; to: string; content: string }>;
};
type Entry = {
  key: string;
  describe(): ReturnType<Messages["list"]>["sessions"][number];
  stop(): Promise<void>;
};

function key(kind: string, address: string, id: string) {
  return kind + ":" + createHash("sha256").update(JSON.stringify([address, id])).digest("hex");
}

export type ToolOptions = Omit<Options, "defaults"> & { grants?: Configuration; mcpName?: McpName };

// Membership is opt-in. The runtime owns session facts, the gateway owns all messages.
export async function startCommunication(url: string, addresses: ReadonlySet<string> = new Set(),
  options?: ToolOptions) {
  // Standalone addresses receive gateway traffic without a runtime, MCP ticket or synthetic session.
  const external = new Set(addresses);
  const members = new Map<string, Entry>();
  const keys = new Map<string, Registered>();
  function get(id: string) {
    const entry = members.get(id);
    if (!entry) throw new Error("session_missing");
    return { key: entry.key, peer: keys.get(entry.key)! };
  }
  for (const action of options?.actions ?? []) {
    if (reservedTools.has(action.id)) throw new Error("duplicate_action");
    if (!action.output || !/^[\p{L}\p{N}_.-]{1,128}$/u.test(action.id)) throw new Error("invalid_action");
  }
  const control = createInteraction({
    discover: (id, offset) => get(id).peer.list(offset),
    read: (id, message) => get(id).peer.read(message),
    send: (id, packet) => get(id).peer.send(packet),
  }, { ...options, defaults: directActions.map(d => d.id) });
  let defaultScope = options?.grants === undefined && !options?.authorize;
  function configureActions(grants: Configuration) {
    control.configure(grants);
    defaultScope = false;
  }
  if (options?.grants !== undefined) configureActions(options.grants);
  const name = options?.mcpName ?? slug;
  const claudeTool = (tool: string) => `mcp__${name}__${tool}`;
  const mcp = await startTools(token => keys.get(token), name);
  let closed = false;

  function join(runtime: AgentRuntime, address: string, { token, title, targets, discover, getTitle }: Member) {
    if (closed) throw new Error("closed");
    if (external.has(address)) throw new Error("address_conflict");
    if (members.has(address)) throw new Error("already_joined");
    if (title !== undefined && (!title || !title.isWellFormed())) throw new Error("invalid_title");
    const { agent } = runtime.session(address);
    const allowed = targets && new Set(targets);
    const listed = discover ? new Set(discover) : allowed;
    const visible = (to: string) => to !== address && (!listed || listed.has(to));
    const ticket = randomUUID();
    let listener: Promise<Inbox> | undefined, inbox: Inbox | undefined;
    function active() {
      if (!keys.has(ticket)) throw new Error("left");
    }

    // A membership owns one request connection. Its subscription has independent backpressure.
    const leaving = new AbortController();
    let channel: Awaited<ReturnType<typeof connectGateway>> | undefined;
    let opening: ReturnType<typeof connectGateway> | undefined;
    let retiring: Promise<void> | undefined;
    async function connection() {
      active();
      if (channel?.connected) return channel;
      if (channel) {
        // Reconnect without delaying new work. Leave must still wait for older receipts.
        retiring = Promise.all([retiring, channel.drain()]).then(() => undefined);
        channel = undefined;
      }
      opening ??= connectGateway({ url, token }, address, leaving.signal)
        .then(client => channel = client)
        .finally(() => { opening = undefined; });
      return opening;
    }
    async function read(id: string) {
      const client = await connection();
      active();
      return client.read(address, id);
    }

    const tools: Messages = {
      list(offset = 0) {
        active();
        const ids = [...members.keys(), ...external].filter(visible);
        const page = ids.slice(offset, offset + 50);
        const sessions = page.filter(id => members.has(id)).map(id => members.get(id)!.describe());
        const addresses = page.filter(id => external.has(id));
        const next = offset + page.length;
        return { self: address, sessions, ...(addresses.length ? { addresses } : {}), next: next < ids.length ? next : null };
      },
      async send(packet) {
        active();
        const parsed = outgoing.safeParse(packet);
        if (!parsed.success) throw new Error("invalid_request");
        const { to, content, reply_to, request_id = randomUUID() } = parsed.data;
        const target = members.get(to);
        if (to === address || (allowed && !allowed.has(to)) || (!target && !external.has(to))) {
          throw new SendError("target_unavailable", request_id);
        }
        const id = key("message", address, request_id);
        let client;
        try {
          client = await connection();
          active();
          if (members.get(to) !== target) throw new Error("target_unavailable");
          await client.send({ id, to, content, reply_to });
          return { status: "stored", id, from: address, to, request_id };
        } catch (error) {
          const reason = (error as Error).message;
          const known = ["forbidden", "id_conflict", "invalid_request", "frame_too_large", "left", "target_unavailable"];
          const code = known.includes(reason) ? reason : client ? "unconfirmed" : "gateway_unavailable";
          throw new SendError(code, request_id);
        }
      },
    };

    async function listen({ cursorFile, onMessage }: Listener) {
      active();
      if (listener) throw new Error("already_listening");
      listener = subscribe(url, token, address, cursorFile, async letter => {
        active();
        // Only an explicit call from the application starts a turn. No automatic reply.
        await onMessage(letter, (hooks) => {
          active();
          const { id, from, content, reply_to } = letter;
          return runtime.run({
            session_id: address, run_id: key("inbox", address, id), source_id: id,
            input: JSON.stringify({ id, from, content, reply_to }),
          }, hooks);
        });
      });
      try { inbox = await listener; }
      catch (error) { listener = undefined; throw error; }
      void inbox.done.then(() => { inbox = undefined; listener = undefined; });
      return inbox;
    }

    async function leave() {
      if (!keys.delete(ticket)) return;
      members.delete(address);
      const receiving = inbox ? inbox.close() : listener?.then(current => current.close(), () => undefined);
      leaving.abort(new Error("left"));
      await opening?.catch(() => undefined);
      await Promise.all([receiving, retiring, channel?.drain()]);
    }
    const bound = control.bind(address, active);
    keys.set(ticket, { ...tools, read, bound, legacy: options === undefined,
      presence: offset => defaultScope ? tools.list(offset) : undefined });
    members.set(address, {
      key: ticket, stop: leave,
      describe() {
        const { connected, state } = runtime.status(address);
        return { address, agent, title: getTitle ? getTitle() : title, connected, state, receiving: inbox?.connected ?? false };
      },
    });
    return { ...tools, read, listen, leave, mcp: { url: mcp.url, token: ticket } };
  }

  function authorization(session: Session) {
    return "Bearer " + get(session.session_id).key;
  }
  const toolNames = (id: string) => menu(get(id).peer).map(t => t.name);
  return {
    join, toolNames, configureActions,
    contact: (id: string) => ({ url: mcp.url, token: get(id).key }),
    claudeToolsFor: (s: Session) => toolNames(s.session_id).map(claudeTool),
    has: (id: string) => members.has(id),
    acpServers: (session: Session) => [{
      name, type: "http" as const, url: mcp.url,
      headers: [{ name: "Authorization", value: authorization(session) }],
    }],
    claudeServers: (session: Session) => ({
      [name]: { type: "http" as const, url: mcp.url, alwaysLoad: true, headers: { Authorization: authorization(session) } },
    }),
    claudeTools: aliases.map(claudeTool),
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all([...members.values()].map(entry => entry.stop()));
      await mcp.close();
    },
  };
}
