import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { applicationAccess, type Communication, type HistoryReader } from "./access.ts";
import { startGateway } from "../gateway-server.ts";
import { runtimeLog } from "../runtime-log.ts";
import { acp } from "../agent/adapters/acp.ts";
import { claudeSdk, nativeToolNames } from "../agent/adapters/claude-sdk.ts";
import { startCommunication, type ToolOptions } from "../agent/communication.ts";
import { AgentRuntime, type SessionValidation } from "../agent/runtime.ts";
import { presence } from "../interaction/actions/presence.ts";
import type { Adapter, Control, Session } from "../agent/contract.ts";
import { manage, type Manager } from "./manager.ts";
import { Settings } from "./settings.ts";

const text = z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0"));
const env = z.record(text, z.string()).optional();
export const profiles = z.record(text, z.discriminatedUnion("adapter", [
  z.strictObject({ adapter: z.literal("acp"), agent: text, command: text, args: z.array(z.string()), env,
    process_mode: z.enum(["auto", "isolated"]).optional() }),
  z.strictObject({ adapter: z.literal("claude-sdk"), executable: text.optional(), model: text.optional(), env,
    native_tools: z.array(z.enum(nativeToolNames)).optional() }),
]));

function drivers(config: z.infer<typeof profiles>, chat: Awaited<ReturnType<typeof startCommunication>>) {
  const adapters = new Map<string, Adapter>();
  const joined = (s: Session) => chat.has(s.session_id);
  for (const [id, profile] of Object.entries(config)) {
    const env = { NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1", ...profile.env };
    adapters.set(id, profile.adapter === "acp" ? acp({
      ...profile, env, mcpServers: s => joined(s) ? chat.acpServers(s) : [],
    }) : claudeSdk({
      ...profile, env, nativeTools: profile.native_tools, mcpServers: s => joined(s) ? chat.claudeServers(s) : {},
      allowedTools: s => joined(s) ? chat.claudeToolsFor(s) : [],
    }));
  }
  return adapters;
}

export async function startApplication(options: {
  directory: string; instances: z.infer<typeof profiles>; logDirectory?: string; communication?: Communication;
  tools?: ToolOptions;
  historyReader?: HistoryReader;
  runTimeoutMs?: number;
  allowControl?: (session: Session, request: Control) => boolean;
  validation?: SessionValidation;
  verifyStop?: (sessionId: string, runId: string, evidence: string) => boolean;
}) {
  const { directory } = options;
  const { runTimeoutMs } = options;
  if (runTimeoutMs !== undefined && (!Number.isInteger(runTimeoutMs) || runTimeoutMs < 1 || runTimeoutMs > 2 ** 31 - 1)) {
    throw new Error("invalid_timeout");
  }
  const config = profiles.safeParse(options.instances);
  if (!config.success) throw new Error("invalid_instances");
  const access = applicationAccess(options.communication, options.historyReader);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
    throw new Error("private_directory_required");
  }
  const log = options.logDirectory ? runtimeLog(options.logDirectory) : undefined;
  const settings = new Settings(join(directory, "application.sqlite3"));
  const cleanup: Array<() => unknown> = [() => settings.close(), () => log?.close()];
  let closing: Promise<void> | undefined;
  async function shutdown() {
    const errors = [];
    for (const release of cleanup.reverse()) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "cleanup_unconfirmed");
  }
  try {
    const gateway = await startGateway({
      database: join(directory, "messages.sqlite3"), authenticate: access.authenticate, observe: log?.observe,
    });
    cleanup.push(() => gateway.close());
    const actions = options.tools?.actions ?? [];
    const chat = await startCommunication(gateway.url, access.addresses, {
      ...options.tools, actions: actions.some(a => a.id === presence.id) ? actions : [...actions, presence],
      observe: event => {
        log?.observe(event);
        return options.tools?.observe?.(event);
      },
    });
    let runtime: AgentRuntime | undefined;
    cleanup.push(() => runtime?.close(), () => chat.close());
    let manager: Manager | undefined;
    runtime = new AgentRuntime(join(directory, "runtime.sqlite3"), drivers(config.data, chat), {
      verifyStop: options.verifyStop, allowControl: options.allowControl, validation: options.validation,
      observe(event) {
        if (event.operation === "agent.disconnected") manager?.disconnected(event.sessionId);
        log?.observe(event);
      },
    });
    manager = manage(runtime, settings, chat, gateway.url, access, directory, runTimeoutMs);
    const { restore, drain, disconnected, ...api } = manager;
    cleanup.push(drain);
    await restore();
    return { ...api, requiresValidation: (id: string) => runtime!.requiresValidation(id),
      contact: chat.contact, toolNames: chat.toolNames, configureActions: chat.configureActions,
      close: () => closing ??= shutdown() };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
export type Application = Awaited<ReturnType<typeof startApplication>>;
