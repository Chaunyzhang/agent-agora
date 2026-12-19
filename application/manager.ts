import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Control, Hooks, Run } from "../agent/contract.ts";
import type { AgentRuntime } from "../agent/runtime.ts";
import type { startCommunication } from "../agent/communication.ts";
import type { Changes, Settings, SettingsRow } from "./settings.ts";
import type { applicationAccess } from "./access.ts";

type Chat = Awaited<ReturnType<typeof startCommunication>>;
type Member = ReturnType<Chat["join"]>;
type Inbox = Awaited<ReturnType<Member["listen"]>>;
type Change = "opened" | "settings" | "connection" | "disconnected" | "inbox_closed" |
  "execution_started" | "execution_finished" | "recovered";
type Event = { type: "changed"; session_id: string; reason: Change } |
  { type: "received"; session_id: string; id: string; seq: number; replay: boolean };

export function reason(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^[a-z][a-z_]{1,50}$/.test(message) ? message : "unavailable";
}

export function manage(runtime: AgentRuntime, settings: Settings, chat: Chat, url: string,
  access: ReturnType<typeof applicationAccess>, directory: string, runTimeoutMs?: number) {
  const members = new Map<string, { token: string; member: Member; inbox?: Inbox }>();
  const failures = new Map<string, string>();
  const pending = new Map<string, Promise<unknown>>();
  const subscriptions = new Map<string, Promise<ReturnType<typeof status>>>();
  const observers = new Set<(event: Event) => void>();
  let closing = false;

  function emit(event: Event) {
    for (const observer of observers) {
      try { void Promise.resolve(observer(Object.freeze(event))).catch(() => observers.delete(observer)); }
      catch { observers.delete(observer); }
    }
  }
  function changed(session_id: string, reason: Change) { emit({ type: "changed", session_id, reason }); }

  function describe(row: Omit<ReturnType<AgentRuntime["listStatuses"]>[number], "created_at">, preferences: SettingsRow) {
    const { session_id: id, agent, instance_id, adapter, connected, state } = row;
    const entry = members.get(id);
    const inbox = entry?.inbox;
    return { session_id: id, agent, instance_id, adapter, ...preferences, connected, state,
      joined: !!entry, receiving: inbox?.connected ?? false, cursor: inbox?.cursor, error: failures.get(id) };
  }

  function status(id: string, options?: { includeCwd?: boolean }) {
    const live = runtime.status(id);
    const session = runtime.session(id);
    const info = describe({ ...session, ...live }, settings.get(id));
    return { ...info, resume: live.resume, actions: live.actions, last_run: runtime.latest(id),
      ...(options?.includeCwd === true && { cwd: session.cwd }) };
  }

  function current(id: string) {
    const entry = members.get(id);
    if (closing) throw new Error("closing");
    if (!entry) throw new Error("not_joined");
    return entry;
  }

  async function membership(id: string, enabled: boolean) {
    const old = members.get(id);
    if (!!old === enabled) return;
    if (old) {
      members.delete(id);
      access.revoke(old.token);
      await old.member.leave();
    } else {
      const token = randomUUID();
      const scope = access.grant(id, token);
      try {
        const member = chat.join(runtime, id, { token, ...scope, getTitle: () => settings.get(id).title ?? undefined });
        members.set(id, { member, token });
      } catch (error) { access.revoke(token); throw error; }
    }
  }

  async function start(id: string) {
    runtime.describe(runtime.session(id).instance_id);
    await runtime.start(id);
    failures.delete(id);
    if (!members.has(id)) return;
    await listen(id);
    if (!runtime.status(id).connected) {
      await members.get(id)?.inbox?.close();
      throw new Error("disconnected");
    }
  }

  // The address can receive before an adapter has ever been connected.
  async function listen(id: string) {
    const entry = current(id);
    if (entry.inbox?.connected) return;
    if (entry.inbox) await entry.inbox.done;
    const name = createHash("sha256").update(id).digest("hex");
    const inbox = await entry.member.listen({
      cursorFile: join(directory, name + ".cursor"),
      // This cursor tracks delivery to the application only. Never authorize an agent turn here.
      onMessage({ id: message, seq, replay }) {
        emit({ type: "received", session_id: id, id: message, seq, replay });
      },
    });
    entry.inbox = inbox;
    void inbox.done.then(code => {
      if (entry.inbox !== inbox) return;
      entry.inbox = undefined;
      if (code !== "closed") failures.set(id, code);
      if (!pending.has(id)) changed(id, "inbox_closed");
    });
  }

  async function stop(id: string) {
    const live = runtime.status(id);
    await members.get(id)?.inbox?.close();
    if (live.connected) await runtime.release(id);
    failures.delete(id);
  }

  // Single owner per session during changes. Unrelated sessions remain independent.
  async function exclusive<T>(id: string, task: () => Promise<T>, notify?: () => Change | undefined) {
    if (closing) throw new Error("closing");
    if (pending.has(id)) throw new Error("session_busy");
    const operation = Promise.resolve().then(task);
    pending.set(id, operation);
    try { return await operation; }
    finally {
      pending.delete(id);
      const event = notify?.();
      if (event) changed(id, event);
    }
  }

  function change(id: string, task: () => Promise<void>, reasonForChange: Change = "connection") {
    let before: string | undefined;
    const snapshot = () => JSON.stringify(describe({ ...runtime.session(id), ...runtime.status(id) }, settings.get(id)));
    return exclusive(id, async () => {
      runtime.session(id);
      if (observers.size) before = snapshot();
      try { await task(); }
      catch (error) {
        const code = reason(error);
        if (code !== "invalid_settings") failures.set(id, code);
        throw error;
      }
      return status(id);
    }, () => before !== undefined && before !== snapshot() ? reasonForChange : undefined);
  }

  function execute<T>(id: string, run: string, submit: () => Promise<T>) {
    let started = false;
    return exclusive(id, async () => {
      const result = submit();
      // A watcher joining mid-execution still needs its final notification.
      const receipt = observers.size && typeof run === "string" ? runtime.inspect(run) : undefined;
      if (!observers.size || (receipt?.session_id === id && receipt.status === "running")) {
        started = true;
        changed(id, "execution_started");
      }
      return result;
    }, () => started ? "execution_finished" : undefined);
  }

  return {
    gateway: () => ({ url }),
    list() {
      const get = settings.snapshot();
      return runtime.listStatuses().map(row => ({
        created_at: row.created_at, ...describe(row, get(row.session_id)),
      }));
    },
    status,
    describe: (instance: string) => runtime.describe(instance),
    control(request: Control) {
      const op = { ...request };
      return execute(op.session_id, op.run_id, () => runtime.control(op));
    },
    watch(observer: (event: Event) => void) {
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    disconnected(id?: string) {
      if (closing) return;
      // The runtime omits very long identifiers from diagnostic events.
      for (const key of id ? [id] : members.keys()) {
        if (!runtime.status(key).connected) {
          void members.get(key)?.inbox?.close();
          if (!pending.has(key)) changed(key, "disconnected");
        }
      }
    },
    async restore() {
      const get = settings.snapshot();
      const rows = runtime.listSessions().map(({ session_id }) => ({ id: session_id, ...get(session_id) }));
      if (rows.some(row => access.addresses.has(row.id))) throw new Error("address_conflict");
      for (const row of rows) if (row.join_communication) await membership(row.id, true);
      // Keep individual startup failures visible without blocking unrelated sessions.
      await Promise.allSettled(rows.filter(row => row.auto_start).map(({ id }) => change(id, () => start(id))));
    },
    open(id: string, instance: string, cwd: string) {
      if (closing) throw new Error("closing");
      if (access.addresses.has(id)) throw new Error("address_conflict");
      runtime.open(id, instance, cwd);
      changed(id, "opened");
      return status(id);
    },
    configure(id: string, patch: Changes) {
      return change(id, async () => {
        const { connected, resume } = runtime.status(id);
        if (connected && !resume && typeof patch?.join_communication === "boolean" &&
            patch.join_communication !== members.has(id)) throw new Error("resume_unavailable");
        const next = settings.update(id, patch);
        if (next.join_communication === members.has(id)) return;
        // MCP servers are read on connection. Release only while idle.
        if (!next.join_communication) await membership(id, false);
        if (connected) await stop(id);
        if (next.join_communication) await membership(id, true);
        if (connected) await start(id);
      }, "settings");
    },
    start: (id: string) => change(id, () => start(id)),
    ensureReceiving(id: string) {
      const opening = subscriptions.get(id);
      if (opening) return opening;
      const work = change(id, () => listen(id)).finally(() => subscriptions.delete(id));
      subscriptions.set(id, work);
      return work;
    },
    stop: (id: string) => change(id, () => stop(id)),
    discover: (id: string, offset?: number) => current(id).member.list(offset),
    send: (id: string, packet: Parameters<Member["send"]>[0]) => current(id).member.send(packet),
    async read(id: string, message: string) {
      return current(id).member.read(message);
    },
    inspect(id: string, run_id: string) {
      const receipt = runtime.inspect(run_id);
      if (receipt?.session_id !== id) throw new Error("run_missing");
      return receipt;
    },
    confirmStopped(id: string, run_id: string, evidence: string) {
      return exclusive(id, async () => runtime.confirmStopped(id, run_id, evidence))
        .then(receipt => { changed(id, "recovered"); return receipt; });
    },
    // Cancellation must reach the in-flight run without waiting behind that run's exclusive operation.
    cancel(id: string, run_id: string) {
      const run = runtime.inspect(run_id);
      return { requested: run?.session_id === id && run.status === "running" && runtime.cancel(run_id) };
    },
    run(id: string, run_id: string, input: string, options: Hooks & Pick<Run, "attachments"> = {}) {
      const { attachments, timeoutMs = runTimeoutMs, ...hooks } = options;
      return execute(id, run_id, () => {
        if (!runtime.status(id).connected) throw new Error("offline");
        return runtime.run({ session_id: id, run_id, input, attachments }, { ...hooks, timeoutMs });
      });
    },
    async drain() {
      closing = true;
      await Promise.allSettled([...pending.values()]);
      observers.clear();
    },
  };
}

export type Manager = ReturnType<typeof manage>;
