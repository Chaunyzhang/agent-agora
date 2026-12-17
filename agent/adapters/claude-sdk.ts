import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import type { HookCallback, McpServerConfig, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Action, Adapter, Connection, Context, Outcome, Session } from "../contract.ts";
import { launch } from "./child.ts";
import { childEnvironment } from "./environment.ts";

export const nativeToolNames = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"] as const;
type Servers = Record<string, McpServerConfig>;
type Options = {
  executable?: string;
  model?: string;
  env?: Record<string, string>;
  mcpServers?: Servers | ((session: Session) => Servers);
  nativeTools?: readonly (typeof nativeToolNames)[number][];
  allowedTools?: string[] | ((session: Session) => string[]);
};

export function claudeSdk(options: Options = {}): Adapter {
  const native = [...new Set(options.nativeTools)];
  if (native.some(name => !nativeToolNames.includes(name))) throw new Error("invalid_native_tool");
  return {
    agent: "claude", adapter: "claude-sdk",
    capabilities: { preview: true, resume: true, cancel: true, ...(native.length ? { permission: true } : {}) },
    connect: session => connect(options, session, native),
  };
}

function connect(options: Options, session: Session, native: string[]): Connection {
  const id = session.external_ref ?? randomUUID();
  let owner: ReturnType<typeof launch> | undefined;
  let stream: Query;
  let active: Context | undefined;
  // PreToolUse also covers read tools that the CLI might otherwise allow without prompting.
  const authorize: HookCallback = async (request, _, { signal }) => {
    if (request.hook_event_name !== "PreToolUse" || request.tool_name.startsWith("mcp__")) return {};
    const ctx = active;
    const allowed = ctx && request.session_id === id && native.includes(request.tool_name) &&
      !signal.aborted && await ctx.approve({ tool: request.tool_name, input: request.tool_input });
    return { hookSpecificOutput: { hookEventName: "PreToolUse",
      permissionDecision: allowed && ctx === active && !signal.aborted ? "allow" : "deny" } };
  };
  let inbox = Promise.withResolvers<SDKUserMessage | null>();
  const ended = new AbortController();
  let initialized = false, compact = false, literalPrompts = false;
  let models: string[] = [], current: string | undefined;
  // Exactly one outstanding input. Keep the stream open across result boundaries.
  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (!ended.signal.aborted) {
      const item = await inbox.promise;
      if (!item) return;
      inbox = Promise.withResolvers<SDKUserMessage | null>();
      yield item;
    }
  }
  async function close() {
    ended.abort();
    inbox.resolve(null);
    try { stream?.close(); }
    finally { await owner?.close(); }
    if (owner && (owner.child.exitCode !== null || owner.child.signalCode !== null)) return "stopped" as const;
  }
  async function send(text: string, ctx?: Context): Promise<Outcome> {
    let preview = "", authError = false, compacted = false;
    const interrupt = () => { void stream.interrupt().catch(close).catch(() => {}); };
    ctx?.cancel.addEventListener("abort", interrupt, { once: true });
    const userMessage: SDKUserMessage = {
      type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: randomUUID(),
    };
    // Limit this flag to slash-prefixed chat. It also disables @file expansion and turn-start context.
    if (ctx && literalPrompts && text.trimStart().startsWith("/")) userMessage.client_composed = true;
    active = ctx;
    inbox.resolve(userMessage);
    try {
      // A for-await early return would close the SDK iterator on every turn.
      while (true) {
        const next = await stream.next();
        if (next.done) break;
        const message = next.value;
        if ("parent_tool_use_id" in message && message.parent_tool_use_id) continue;
        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== id) return { status: "unknown", code: "session_mismatch" };
          if (!ctx?.cancel.aborted && !ctx?.session.external_ref) ctx?.bind(id);
          current = message.model;
          initialized = true;
        } else if (message.type === "system" && message.subtype === "compact_boundary" && message.session_id === id) {
          compacted = true;
        } else if (message.type === "assistant" && message.error) {
          authError ||= message.error === "authentication_failed" || message.error === "cloud_credential_error";
        } else if (message.type === "stream_event" && initialized && message.session_id === id) {
          const { event } = message;
          if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
            ctx?.emit({ type: "activity", activity: "tool" });
          }
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            preview += event.delta.text;
            ctx?.emit({ type: "output", mode: "append", text: event.delta.text });
          }
        } else if (message.type === "tool_progress") {
          ctx?.emit({ type: "activity", activity: "tool" });
        } else if (message.type === "result") {
          const reason = message.terminal_reason;
          const stopped = reason === "aborted_streaming" || reason === "aborted_tools";
          if ((initialized || stopped) && message.session_id !== id) return { status: "unknown", code: "session_mismatch" };
          if (stopped) return { status: "cancelled" };
          if (authError || (message.subtype === "success" && message.api_error_status === 401) ||
              (message.subtype !== "success" && message.startup_failure_reason === "gateway_signin_required")) {
            return { status: "failed", code: "authentication_required" };
          }
          if (message.subtype !== "success" || message.is_error) {
            if (session.external_ref && !initialized) return { status: "failed", code: "resume_unavailable" };
            return { status: "failed", code: message.subtype === "error_max_turns" ? "limit" : "provider_error" };
          }
          if (!initialized) return { status: "unknown", code: "session_mismatch" };
          if (!ctx && !compacted) return { status: "unknown", code: "control_unconfirmed" };
          if (message.stop_reason === "max_tokens") return { status: "failed", code: "limit" };
          if (message.stop_reason === "refusal") return { status: "failed", code: "refused" };
          ctx?.emit({ type: "activity", activity: "usage" });
          if (message.result !== preview) ctx?.emit({ type: "output", mode: "replace", text: message.result });
          return { status: "completed" };
        }
      }
    } catch {
      // Transport closure alone is not a confirmed cancellation.
    } finally {
      active = undefined;
      ctx?.cancel.removeEventListener("abort", interrupt);
    }
    if (authError) return { status: "failed", code: "authentication_required" };
    return { status: "unknown", code: ctx?.cancel.aborted ? "cancel_unconfirmed" : "disconnected" };
  }
  return {
    ended: ended.signal,
    resume: true,
    get actions() {
      const actions: Action[] = [];
      if (models.length) actions.push({ name: "model", current, values: models });
      if (initialized && compact) actions.push({ name: "compact" });
      return actions;
    },
    async start() {
      if (options.executable) accessSync(options.executable, constants.X_OK);
      const { query } = await import("@anthropic-ai/claude-agent-sdk").catch(error => {
        if (error?.code === "ERR_MODULE_NOT_FOUND") throw new Error("sdk_missing");
        throw error;
      });
      if (ended.signal.aborted) throw new Error("unavailable");
      const { mcpServers, allowedTools } = options;
      stream = query({
        prompt: input(),
        options: {
          cwd: session.cwd, model: options.model, pathToClaudeCodeExecutable: options.executable,
          env: childEnvironment({ ...options.env, CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "0" }),
          spawnClaudeCodeProcess({ command, args, cwd, env }) {
            owner = launch(command, args, cwd, env);
            owner.child.once("exit", () => { ended.abort(); inbox.resolve(null); });
            return owner.child;
          },
          ...(session.external_ref ? { resume: id } : { sessionId: id }),
          includePartialMessages: true, settingSources: [], strictMcpConfig: true,
          mcpServers: typeof mcpServers === "function" ? mcpServers(session) : mcpServers,
          allowedTools: typeof allowedTools === "function" ? allowedTools(session) : allowedTools,
          tools: [...native], permissionMode: "dontAsk",
          hooks: native.length ? { PreToolUse: [{ onFailure: "block", hooks: [authorize] }] } : undefined,
        },
      });
      const init = await stream.initializationResult().catch(error => {
        if (owner && (owner.child.exitCode !== null || owner.child.signalCode !== null)) throw new Error("process_exited");
        throw error;
      });
      // Claude Code before 2.1.248 silently ignores client_composed. A custom CLI may be older.
      const [major, minor, patch] = (init.claude_code_version ?? "").split(".").map(Number);
      literalPrompts = major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 248)));
      models = init.models.map(m => m.value);
      compact = init.commands.some(c => c.name === "compact");
      return null; // Persist only the id confirmed by the SDK's session init.
    },
    async execute(ctx) {
      if (!literalPrompts && /^\s*\/[^\s/]+(?:\s|$)/u.test(ctx.run.input)) {
        return { status: "failed", code: "command_as_text" };
      }
      return send(ctx.run.input, ctx);
    },
    async control({ action, value }) {
      if (action === "compact" && initialized && compact) return send("/compact");
      if (action !== "model" || !value || !models.includes(value)) return { status: "failed", code: "unsupported" };
      try {
        await stream.setModel(value);
        current = value;
        return { status: "completed" };
      } catch {
        return ended.signal.aborted ? { status: "unknown", code: "disconnected" } : { status: "failed", code: "provider_error" };
      }
    },
    close,
  };
}
