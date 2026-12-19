import { realpathSync } from "node:fs";
import type { Adapter, AgentObservation, Connection, Context, Control, Finished, Hooks, InputResult, Outcome, Run, Session, SubmitInput } from "./contract.ts";
import { SessionStore } from "./session-store.ts";

function valid(value: string) {
  return typeof value === "string" && value.length > 0 && value.isWellFormed() && !value.includes("\0");
}

async function dispatchInput(closed: AbortSignal, submit: SubmitInput, text: string): Promise<InputResult> {
  if (closed.aborted) return "unavailable";
  // Once dispatched, losing the execution before its receipt does not prove non-delivery.
  const interrupted = Promise.withResolvers<InputResult>();
  const abort = () => interrupted.resolve("unknown");
  closed.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([submit(text), interrupted.promise]);
    return result === "accepted" || result === "unavailable" ? result : "unknown";
  } catch { return "unknown"; }
  finally { closed.removeEventListener("abort", abort); }
}

export type SessionValidation = {
  requiredOnOpen: (id: string) => boolean;
  validate: (binding: Pick<Session, "session_id" | "instance_id" | "cwd">, required: boolean) => boolean;
};

function decision(read: () => boolean) {
  try {
    const result = read();
    if (typeof result === "boolean") return result;
    // Never treat a promise as approval or as permission to omit the marker.
    void Promise.resolve(result).catch(() => {});
  } catch { /* A failed policy is not a decision. */ }
  return undefined;
}

type Options = {
  timeoutMs?: number;
  stopMs?: number;
  observe?: (event: AgentObservation) => void | Promise<void>;
  verifyStop?: (sessionId: string, runId: string, evidence: string) => boolean;
  allowControl?: (session: Session, request: Control) => boolean;
  validation?: SessionValidation;
};

export class AgentRuntime {
  readonly #store: SessionStore;
  readonly #instances: ReadonlyMap<string, Adapter>;
  readonly #active = new Map<string, () => boolean>();
  readonly #connections = new Map<string, Connection>();
  readonly #changing = new Set<string>();
  readonly #timeout: number;
  readonly #grace: number;
  readonly #observe: Options["observe"];
  readonly #verifyStop: Options["verifyStop"];
  readonly #allow: Options["allowControl"];
  readonly #validation?: SessionValidation;
  #closing?: Promise<void>;

  constructor(path: string, instances: ReadonlyMap<string, Adapter>, { timeoutMs = 120_000, stopMs = 5000, allowControl, verifyStop, observe, validation }: Options = {}) {
    if (![timeoutMs, stopMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2 ** 31 - 1)) {
      throw new Error("invalid_timeout");
    }
    this.#store = new SessionStore(path);
    this.#instances = new Map(instances);
    this.#timeout = timeoutMs;
    this.#grace = stopMs;
    this.#allow = allowControl;
    this.#validation = validation;
    this.#verifyStop = verifyStop;
    this.#observe = observe;
  }

  #report(operation: AgentObservation["operation"], id: string, runId?: string, result?: Outcome | { status: "unknown" }) {
    const observe = this.#observe;
    if (!observe) return;
    const event: AgentObservation = {
      at: new Date().toISOString(), operation, sessionId: id.length <= 128 ? id : undefined,
      runId: runId && runId.length <= 128 ? runId : undefined,
      status: result?.status ?? (runId ? "running" : undefined),
      error: result && "code" in result ? result.code : undefined,
    };
    void Promise.resolve().then(() => observe(event)).catch(() => {});
  }

  describe(instance_id: string) {
    const instance = this.#instances.get(instance_id);
    if (!instance) throw new Error("instance_missing");
    const { agent, adapter, capabilities } = instance;
    return { agent, adapter, capabilities: { ...capabilities, resident: !!instance.connect } };
  }

  open(session_id: string, instance_id: string, cwd: string) {
    if (this.#closing) throw new Error("runtime_closed");
    const { agent, adapter } = this.describe(instance_id);
    if (![session_id, instance_id, agent, adapter].every(valid)) throw new Error("invalid_binding");
    const policy = this.#validation;
    const required = policy === undefined ? false : decision(() => policy.requiredOnOpen(session_id));
    if (required === undefined) throw new Error("permission_denied");
    return this.#store.open({ session_id, instance_id, agent, adapter, cwd: realpathSync(cwd) }, required);
  }

  requiresValidation(id: string) { return this.#store.requiresValidation(id); }

  #allowed({ session_id, instance_id, cwd }: Session) {
    const required = this.requiresValidation(session_id);
    const policy = this.#validation;
    if (policy === undefined) return !required;
    return decision(() => policy.validate(Object.freeze({session_id, instance_id, cwd}),required)) === true;
  }

  #check(session: Session) {
    if (!this.#allowed(session)) throw new Error("permission_denied");
  }

  listSessions() {
    if (this.#closing) throw new Error("runtime_closed");
    return this.#store.listSessions();
  }

  listStatuses() {
    const rows = this.listSessions();
    const occupied = this.#store.occupied();
    return rows.map(row => ({ ...row, ...this.#availability(row.session_id, occupied.get(row.session_id)) }));
  }

  session(id: string) {
    if (this.#closing) throw new Error("runtime_closed");
    return this.#store.session(id);
  }
  latest(id: string) { return this.#store.latest(id); }
  inspect(id: string) { return this.#store.inspect(id); }
  confirmStopped(id: string, runId: string, evidence: string) {
    if (this.#closing) throw new Error("runtime_closed");
    if (!valid(id) || !valid(runId) || typeof evidence !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(evidence)) throw new Error("invalid_request");
    if (this.#active.has(runId) || this.#changing.has(id)) throw new Error("session_busy");
    const run = this.inspect(runId);
    if (run?.session_id !== id || run.status !== "unknown" || run.released_at !== null) throw new Error("recovery_conflict");
    let approved = false;
    try { approved = this.#verifyStop?.(id, runId, evidence) === true; }
    catch { /* Missing or failed verification keeps the session occupied. */ }
    if (!approved) throw new Error("forbidden");
    const receipt = this.#store.confirmStopped(id, runId, evidence);
    // Only the occupancy was released. Keep the evidence in the store and the original result unknown.
    this.#report("agent.recovery_confirmed", id, runId, { status: "unknown" });
    return receipt;
  }

  cancel(id: string) { return this.#active.get(id)?.() ?? false; }

  #availability(id: string, blocking: ReturnType<SessionStore["blocking"]>) {
    const current = this.#connections.get(id);
    const connected = !!current && !current.ended.aborted;
    return { connected, state: blocking ?? (this.#changing.has(id) ? "busy" : connected ? "idle" : "offline") };
  }

  status(id: string) {
    this.session(id);
    const live = this.#availability(id, this.#store.blocking(id));
    const current = live.connected ? this.#connections.get(id) : undefined;
    return {
      ...live, resume: current?.resume,
      actions: current ? structuredClone(current.actions) : [],
    };
  }

  #driver(session: Session) {
    if (this.#changing.has(session.session_id)) throw new Error("session_busy");
    const driver = this.#instances.get(session.instance_id);
    if (!driver || driver.agent !== session.agent || driver.adapter !== session.adapter) {
      throw new Error("instance_mismatch");
    }
    return driver;
  }

  async #connect(session: Session, driver: Adapter, signal: AbortSignal) {
    const id = session.session_id;
    const old = this.#connections.get(id);
    if (old && !old.ended.aborted) {
      this.#check(session);
      return old;
    }
    if (!driver.connect) throw new Error("unsupported");
    if (old) await this.#release(id);
    if (signal.aborted) throw new Error("cancelled");
    this.#check(session);
    const link = driver.connect(session);
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(new Error("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      const ref = await Promise.race([link.start(), cancelled.promise]);
      if (signal.aborted || link.ended.aborted) throw new Error("unavailable");
      this.#check(session);
      if (ref !== null) this.#store.bind(id, ref);
      this.#connections.set(id, link);
      this.#report("agent.connected", id);
      link.ended.addEventListener("abort", () => this.#report("agent.disconnected", id), { once: true });
      return link;
    } catch (error) {
      await link.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async #release(id: string) {
    const link = this.#connections.get(id);
    const receipt = await link?.close();
    this.#connections.delete(id);
    return receipt === "stopped";
  }

  // Explicit warmup, without sending a prompt. Reading status never starts a process.
  async start(id: string) {
    const session = this.session(id);
    const driver = this.#driver(session);
    this.#store.assertIdle(id);
    this.#changing.add(id);
    // 收尾兜底：预热握手超时只释放未就绪的连接。
    const timeout = AbortSignal.timeout(this.#timeout);
    try { await this.#connect(session, driver, timeout); }
    catch (error) {
      const code = timeout.aborted ? "timeout" : connectionError(error);
      this.#report("agent.connect_failed", id, undefined, { status: "failed", code });
      throw new Error(code);
    }
    finally { this.#changing.delete(id); }
    return this.status(id);
  }

  async release(id: string) {
    this.#driver(this.session(id));
    if (this.#store.blocking(id) === "running") throw new Error("session_busy");
    this.#changing.add(id);
    try { await this.#release(id); }
    finally { this.#changing.delete(id); }
  }

  async run(request: Run, hooks: Hooks = {}) {
    const run = structuredClone(request);
    if ("action" in run || typeof run.input !== "string" || !run.input.isWellFormed() ||
        (run.source_id !== undefined && !valid(run.source_id)) ||
        run.attachments?.some(ref => !valid(ref.name) || !valid(ref.uri))) throw new Error("invalid_run");
    return this.#perform(run, hooks);
  }

  async control(request: Control) {
    const op = Object.freeze(structuredClone(request));
    if (!valid(op.action) || (op.value !== undefined && !valid(op.value)) ||
        Object.keys(op).some(k => !["run_id", "session_id", "action", "value"].includes(k))) {
      throw new Error("invalid_control");
    }
    return this.#perform(op, {});
  }

  async #perform(run: Run | Control, hooks: Hooks) {
    const { run_id, session_id } = run;
    if (!valid(run_id) || !valid(session_id)) throw new Error("invalid_run");
    const session = this.session(session_id);
    const driver = this.#driver(session);
    if ("action" in run) {
      let allowed = false;
      try { allowed = this.#allow?.(Object.freeze(session), run) === true; }
      catch { /* An unavailable policy cannot authorize a change. */ }
      if (!allowed) throw new Error("forbidden");
    } else if (run.attachments?.length && !driver.capabilities.attachments) throw new Error("unsupported_attachments");
    const budget = hooks.timeoutMs ?? this.#timeout;
    if (!Number.isInteger(budget) || budget <= 0 || budget > 2 ** 31 - 1) throw new Error("invalid_timeout");
    // Preserve duplicate receipts and conflicts. Only a new execution needs approval.
    const prior = this.#store.start(run, () => this.#check(session));
    if (prior) return { type: "duplicate" as const, ...prior };

    const operation = "action" in run ? "agent.control" : "agent.run";
    this.#report(operation, session_id, run_id);
    const cancel = new AbortController();
    const dispose = new AbortController();
    const ids = { run_id, session_id };
    const signal = AbortSignal.any([cancel.signal, dispose.signal]);
    let text = "";
    const notify = (send: () => void) => {
      try { Promise.resolve(send()).catch(() => {}); }
      catch { /* Observers cannot change execution results. */ }
    };
    let connecting: Promise<Connection> | undefined;
    const execute = async (): Promise<Outcome> => {
      if ("action" in run) {
        const link = this.#connections.get(session_id);
        if (!link || link.ended.aborted) return { status: "failed", code: "unavailable" };
        const action = link.actions.find(item => item.name === run.action);
        if (!link.control || !action || (action.values ? !action.values.includes(run.value!) : run.value !== undefined)) {
          return { status: "failed", code: "unsupported" };
        }
        return link.control(run);
      }
      let target: Pick<Connection, "execute"> & { ended?: AbortSignal };
      if (driver.connect) {
        connecting = this.#connect(session, driver, signal);
        try { target = await connecting; }
        catch (error) {
          const code = connectionError(error);
          if (!signal.aborted) this.#report("agent.connect_failed", session_id, run_id, { status: "failed", code });
          if (code === "cleanup_unconfirmed") return { status: "unknown", code };
          if (cancel.signal.aborted) return { status: "cancelled" };
          return { status: "failed", code };
        }
      } else target = driver;
      if (signal.aborted) return { status: "cancelled" };
      if (!this.#allowed(session)) return { status:"failed", code:"permission_denied" };
      const context: Context = {
        run, session, cancel: cancel.signal, dispose: dispose.signal,
        bind: ref => {
          if (signal.aborted) throw new Error("run_closed");
          this.#store.bind(session_id, ref);
        },
        emit: update => {
          if (signal.aborted) return;
          if (update.type === "output") text = update.mode === "append" ? text + update.text : update.text;
          notify(() => hooks.onEvent?.({ ...update, ...ids }));
        },
        approve: async request => {
          if (signal.aborted || !driver.capabilities.permission) return false;
          context.emit({ type: "activity", activity: "permission" });
          try {
            const answer = !signal.aborted && await hooks.approve?.({ ...request, ...ids }, signal);
            return !signal.aborted && answer === true;
          } catch { return false; }
        },
      };
      if (hooks.onInputReady) {
        const closed = target.ended ? AbortSignal.any([signal, target.ended]) : signal;
        context.offerInput = submit => {
          if (closed.aborted) return;
          const send: SubmitInput = async text => {
            if (closed.aborted || !valid(text) || !this.#allowed(session)) return "unavailable";
            return dispatchInput(closed, submit, text);
          };
          notify(() => hooks.onInputReady?.({ ...ids }, send));
        };
      }
      return target.execute(context);
    };

    const expired = Promise.withResolvers<Outcome>();
    let timedOut = false, stopped = false;
    let stop: NodeJS.Timeout | undefined;
    const requestStop = () => {
      if (signal.aborted || !driver.capabilities.cancel || "action" in run) return false;
      clearTimeout(deadline);
      // 收尾兜底：超时与主动取消都只请求一次停止，限时等原任务回执。
      stop = setTimeout(() => expired.resolve({ status: "unknown", code: "cancel_unconfirmed" }), this.#grace);
      cancel.abort();
      return true;
    };
    // 收尾兜底：超过时限仍保留超时结果，停止回执只解除本轮占用。
    const deadline = setTimeout(() => {
      timedOut = true;
      if (!requestStop()) expired.resolve({ status: "unknown", code: "timeout" });
    }, budget);
    this.#active.set(run_id, requestStop);

    let result: Outcome;
    try {
      result = await Promise.race([execute(), expired.promise]);
      stopped = result.status !== "unknown";
      if (cancel.signal.aborted && result.status === "completed") {
        result = { status: "unknown", code: "cancel_unconfirmed" };
      }
    } catch {
      result = { status: "unknown", code: cancel.signal.aborted ? "cancel_unconfirmed" : "disconnected" };
    } finally {
      clearTimeout(deadline);
      clearTimeout(stop);
      dispose.abort();
    }
    if (timedOut && !("code" in result && result.code === "cleanup_unconfirmed")) {
      result = { status: "unknown", code: "timeout" };
    }
    if (!stopped) {
      // A handshake can still own an unpublished connection. Never infer a stop from losing it.
      await connecting?.catch(() => {});
      try { stopped = await this.#release(session_id); }
      catch { result = { status: "unknown", code: "cleanup_unconfirmed" }; }
    }
    this.#active.delete(run_id);
    this.#store.finish(run_id, result, stopped);
    this.#report(operation, session_id, run_id, result);
    const event: Finished = { type: "finished", ...ids, ...result, text };
    notify(() => hooks.onEvent?.({ ...event }));
    return event;
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (this.#active.size || this.#changing.size) throw new Error("runtime_busy");
    const pending = Array.from(this.#connections.keys(), id => this.#release(id));
    if (!pending.length) {
      this.#store.close();
      return this.#closing = Promise.resolve();
    }
    return this.#closing = Promise.allSettled(pending).then(results => {
      this.#store.close();
      if (results.some(r => r.status === "rejected")) throw new Error("cleanup_unconfirmed");
    });
  }
}

function connectionError(error: unknown) {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT": return "command_not_found";
    case "EACCES": case "EPERM": return "permission_denied";
  }
  switch (error instanceof Error && error.message) {
    case "permission_denied": return "permission_denied";
    case "sdk_missing": return "sdk_missing";
    case "protocol_mismatch": return "protocol_mismatch";
    case "process_exited": return "process_exited";
    case "authentication_required": return "authentication_required";
    case "resume_unavailable": return "resume_unavailable";
    case "cleanup_unconfirmed": return "cleanup_unconfirmed";
    case "unsupported": return "unsupported";
    default: return "unavailable";
  }
}
