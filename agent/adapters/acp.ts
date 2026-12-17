import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError, type NewSessionRequest,
  type PromptRequest, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionUpdate, type SessionConfigOption } from "@agentclientprotocol/sdk";
import type { Action, Adapter, Connection, Context, Outcome, Session } from "../contract.ts";
import { launch } from "./child.ts";
import { childEnvironment } from "./environment.ts";

type Servers = NewSessionRequest["mcpServers"];
type Options = {
  agent: string; command: string; args: string[]; env?: Record<string, string>;
  process_mode?: "auto" | "isolated";
  mcpServers?: Servers | ((session: Session) => Servers);
};

type Route = {
  update(update: SessionUpdate): void;
  permission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
};
type Peer = ReturnType<typeof launchPeer>;
const codexBridge = "@agentclientprotocol/codex-acp";
const codexProcessExited = 1001; // The bridge can stay connected after losing its child.

export function acp(options: Options): Adapter {
  // Scope sharing to this adapter, instance and real working directory. Never pool by brand globally.
  const pool = new Map<string, Peer>();
  return {
    agent: options.agent, adapter: "acp",
    capabilities: { preview: true, resume: "negotiated", cancel: true, permission: true, attachments: true },
    connect(session) {
      const key = JSON.stringify([session.instance_id, session.cwd]);
      const prior = pool.get(key);
      if (prior && !prior.signal.aborted) {
        prior.users++;
        return connect(options, session, prior);
      }
      const peer = launchPeer(options, session);
      if (options.process_mode !== "isolated" && options.agent === "codex") {
        pool.set(key, peer); // Concurrent starts share the handshake, never an unverified session.
        peer.retire = () => { if (pool.get(key) === peer) pool.delete(key); };
        peer.signal.addEventListener("abort", peer.retire, { once: true });
      }
      return connect(options, session, peer);
    },
  };
}

function launchPeer(options: Options, session: Session) {
  const owner = launch(options.command, options.args, session.cwd, childEnvironment(options.env));
  const { child } = owner;
  const spawned = once(child, "spawn");
  const routes = new Map<string, Route>();
  const app = client()
    .onNotification("session/update", ({ params }) => routes.get(params.sessionId)?.update(params.update))
    .onRequest("session/request_permission", ({ params, signal }) =>
      routes.get(params.sessionId)?.permission(params, signal) ?? { outcome: { outcome: "cancelled" } });
  const transport = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const { agent, signal } = transport;
  void transport.closed.then(owner.close).catch(() => {});
  child.once("exit", () => transport.close());
  const ready = spawned.then(() => agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION, clientCapabilities: { session: { compaction: {} } },
  }));
  const peer = {
    agent, signal, routes, ready, users: 1, retire() {},
    async exited() {
      // EOF can reach the transport before Node publishes the child's exit status.
      if (signal.aborted) await owner.close();
      return child.exitCode !== null || child.signalCode !== null;
    },
    async detach(sessionId: string) {
      try {
        await agent.request("session/close", { sessionId }, {
          // 收尾兜底：关闭回执超时则停止复用，不能强杀其他会话。
          cancellationSignal: AbortSignal.timeout(2500), stopWaitingOnCancel: true,
        });
        return true;
      } catch {
        if (!signal.aborted) { peer.retire(); throw new Error("cleanup_unconfirmed"); }
      }
    },
    async release() {
      if (--peer.users === 0) {
        peer.retire();
        transport.close();
        await owner.close();
      }
    },
  };
  return peer;
}

// A logical connection owns only one conversation, its current turn and its approvals.
function connect(options: Options, session: Session, peer: Peer): Connection {
  const joined = peer.users > 1;
  const ended = new AbortController();
  const disconnect = () => ended.abort();
  let closing: ReturnType<typeof close> | undefined;
  let codex = false, exited = false, canDetach = false;
  let sessionId = session.external_ref;
  let active: Context | undefined;
  // ACP permission updates may carry just the ID of an earlier tool_call in this turn.
  const calls = new Map<string, { tool: string; input: unknown }>();
  let resume = false, compact = false;
  let compaction: string | undefined;
  let model: (SessionConfigOption & { type: "select" }) | undefined;
  function config(list?: SessionConfigOption[] | null) {
    const item = list?.find(option => option.category === "model");
    model = item?.type === "select" ? item : undefined;
  }

  const route: Route = {
    update(update) {
      if (ended.signal.aborted) return;
      if (update.sessionUpdate === "compaction_update") { compaction = update.status; return; }
      if (update.sessionUpdate === "config_option_update") return config(update.configOptions);
      if (update.sessionUpdate === "available_commands_update") {
        compact = update.availableCommands.some(command => command.name === "compact");
        return;
      }
      // Loading a session can replay earlier messages. Control output isn't chat either.
      if (!active) return;
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          if (update.content.type === "text") active.emit({ type: "output", mode: "append", text: update.content.text });
          break;
        case "tool_call": case "tool_call_update": {
          const id = update.toolCallId;
          if (update.status === "completed" || update.status === "failed") calls.delete(id);
          else if (options.mcpServers) {
            const prior = update.sessionUpdate === "tool_call_update" ? calls.get(id) : undefined;
            calls.set(id, {
              tool: update.name ?? update.title ?? prior?.tool ?? id,
              input: update.rawInput === undefined ? prior?.input : update.rawInput,
            });
          }
          active.emit({ type: "activity", activity: "tool" });
          break;
        }
        case "usage_update": active.emit({ type: "activity", activity: "usage" }); break;
      }
    },
    async permission(params, signal) {
      const ctx = active;
      if (ended.signal.aborted || !ctx) return { outcome: { outcome: "cancelled" } };
      const { toolCall, options } = params;
      const allow = options.find(o => o.kind === "allow_once");
      const deny = options.find(o => o.kind === "reject_once");
      const prior = calls.get(toolCall.toolCallId);
      const granted = allow && await ctx.approve({
        tool: toolCall.name ?? toolCall.title ?? prior?.tool ?? toolCall.toolCallId,
        input: toolCall.rawInput === undefined ? prior?.input : toolCall.rawInput,
      });
      const selected = granted ? allow : deny;
      if (!selected || ended.signal.aborted || signal.aborted || active !== ctx || ctx.cancel.aborted) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: selected.optionId } };
    },
  };

  function attach(id: string) {
    if (!id || peer.routes.has(id)) throw new Error("session_mismatch");
    peer.routes.set(id, route);
  }

  async function close(): Promise<void | "stopped"> {
    const pending = !!active;
    ended.abort();
    active = undefined;
    peer.signal.removeEventListener("abort", disconnect);
    try {
      if (sessionId && peer.routes.get(sessionId) === route) {
        peer.routes.delete(sessionId);
        if (!peer.signal.aborted && (peer.users > 1 || (pending && canDetach))) {
          // Closing an already absent session is idempotent. Only count a live turn's own receipt.
          const detached = await peer.detach(sessionId);
          if (pending && detached) return "stopped";
        }
      }
    } finally { await peer.release(); }
    if (exited) return "stopped";
  }

  async function prompt(request: PromptRequest, ctx?: Context): Promise<Outcome> {
    const interrupt = () => {
      // The runtime handles a missing cancellation receipt on this turn only.
      peer.agent.notify("session/cancel", { sessionId: request.sessionId }).catch(() => {});
    };
    active = ctx;
    ctx?.cancel.addEventListener("abort", interrupt, { once: true });
    try {
      const { stopReason } = await peer.agent.request("session/prompt", request);
      if (stopReason === "cancelled") return { status: "cancelled" };
      if (stopReason === "end_turn") return { status: "completed" };
      return { status: "failed", code: stopReason === "refusal" ? "refused" : "limit" };
    } catch (error) {
      const outcome = failure(error);
      return ctx?.cancel.aborted ? { status: "unknown", code: "cancel_unconfirmed" } : outcome;
    } finally {
      calls.clear();
      active = undefined;
      ctx?.cancel.removeEventListener("abort", interrupt);
    }
  }

  function failure(error: unknown): Outcome {
    if (codex && error instanceof RequestError && error.code === codexProcessExited) {
      // The bridge also uses 1001 for lost connections with no observed process exit.
      const data = error.data as { exitCode?: unknown; signal?: unknown } | undefined;
      exited = Number.isInteger(data?.exitCode) || (typeof data?.signal === "string" && /^SIG[A-Z0-9]+$/.test(data.signal));
      return { status: "unknown", code: "disconnected" };
    }
    if (!(error instanceof RequestError) || peer.signal.aborted) return { status: "unknown", code: "disconnected" };
    return { status: "failed", code: error.code === -32000 ? "authentication_required" : "provider_error" };
  }

  return {
    ended: ended.signal,
    get resume() { return resume; },
    get actions() {
      const actions: Action[] = [];
      if (model) actions.push({ name: "model", current: model.currentValue,
        values: model.options.flatMap(o => "options" in o ? o.options.map(v => v.value) : [o.value]) });
      if (compact) actions.push({ name: "compact" });
      return actions;
    },
    async start() {
      try {
        let init = await peer.ready;
        if (ended.signal.aborted) throw new Error("unavailable");
        const verified = init.agentInfo?.name === codexBridge && init.agentCapabilities?.sessionCapabilities?.close;
        if (!verified) {
          peer.retire();
          if (joined) {
            const prior = peer;
            peer = launchPeer(options, session);
            await prior.release();
            init = await peer.ready;
          }
        }
        if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error("protocol_mismatch");
        if (ended.signal.aborted || peer.signal.aborted) throw new Error("unavailable");
        codex = init.agentInfo?.name === codexBridge;
        peer.signal.addEventListener("abort", disconnect, { once: true });
        const { agent } = peer;
        const caps = init.agentCapabilities;
        canDetach = !!caps?.sessionCapabilities?.close;
        resume = !!(caps?.sessionCapabilities?.resume || caps?.loadSession);
        const servers = options.mcpServers;
        const mcpServers = typeof servers === "function" ? servers(session) : servers ?? [];
        for (const server of mcpServers) {
          if ("type" in server && !caps?.mcpCapabilities?.[server.type]) throw new Error("unsupported");
        }
        const base: NewSessionRequest = { cwd: session.cwd, mcpServers };
        if (!sessionId) {
          const created = await agent.request("session/new", base, { cancellationSignal: ended.signal });
          if (ended.signal.aborted) {
            if (!peer.signal.aborted && !peer.routes.has(created.sessionId)) await peer.detach(created.sessionId);
            throw new Error("unavailable");
          }
          attach(created.sessionId);
          sessionId = created.sessionId;
          config(created.configOptions);
        } else if (resume) {
          attach(sessionId);
          const method = caps?.sessionCapabilities?.resume ? "session/resume" : "session/load";
          config((await agent.request(method, { ...base, sessionId })).configOptions);
        } else throw new Error("resume_unavailable");
        return sessionId;
      } catch (error) {
        if (error instanceof Error && ["unsupported", "protocol_mismatch"].includes(error.message)) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM") throw error;
        if (error instanceof RequestError && error.code === -32000) throw new Error("authentication_required");
        if (await peer.exited()) throw new Error("process_exited");
        throw new Error(session.external_ref ? "resume_unavailable" : "unavailable");
      }
    },
    async execute(ctx) {
      const { input, attachments } = ctx.run;
      if (/^\s*\/[^\s/]+(?:\s|$)/u.test(input)) return { status: "failed", code: "command_as_text" };
      const request: PromptRequest = { sessionId: sessionId!, prompt: [{ type: "text", text: input }] };
      for (const { name, uri } of attachments ?? []) request.prompt.push({ type: "resource_link", name, uri });
      return prompt(request, ctx);
    },
    async control({ action, value }) {
      if (action === "compact" && compact) {
        compaction = undefined;
        const result = await prompt({ sessionId: sessionId!, prompt: [{ type: "text", text: "/compact" }] });
        if (result.status !== "completed" || compaction === "completed") return result;
        if (compaction === "failed") return { status: "failed", code: "provider_error" };
        if (compaction === "cancelled") return { status: "cancelled" };
        return { status: "unknown", code: "control_unconfirmed" };
      }
      if (action !== "model" || !model || !value) return { status: "failed", code: "unsupported" };
      try {
        const result = await peer.agent.request("session/set_config_option", { sessionId: sessionId!, configId: model.id, value });
        config(result.configOptions);
        return model?.currentValue === value ? { status: "completed" } : { status: "failed", code: "provider_error" };
      } catch (error) { return failure(error); }
    },
    close() { return closing ??= close(); },
  };
}
