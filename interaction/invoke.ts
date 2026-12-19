import { randomUUID } from "node:crypto";
import { createCatalog, type Action, type CommunicationAPI } from "./catalog.ts";
import { createSettings } from "./settings.ts";
import { discover } from "./actions/discover.ts";
import { send } from "./actions/send.ts";
import { reply } from "./actions/reply.ts";

type Request = Readonly<{ session_id: string; action: string; target?: string; invocation_id?: string }>;
type Delivery = Readonly<{ status: "stored"; id: string } | { status: "unconfirmed" }>;
type ResultOf<A> = A extends Action<string, infer R> ? Awaited<R> : never;
export const directActions = [discover, send, reply] as const;
export type ActionEvent = Readonly<{
  at: string; operation: string; sessionId: string; target?: string; requestId?: string;
  status: "completed" | "rejected" | "failed"; durationMs: number; error?: string;
}>;
export type InvocationEvent = Readonly<{
  invocation_id: string; session_id: string; action: string; target?: string;
  stage: "start" | "check" | "prepare" | "authorize" | "recheck" | "execute" | "result";
  status: "started" | ActionEvent["status"]; error?: string;
}>;
export type Options<Extra extends Action = Action> = {
  defaults?: readonly string[];
  observe?(event: ActionEvent): void | Promise<void>;
  // Synchronous start and terminal snapshots. Resolved targets are for host-side filtering only.
  onInvocation?(event: InvocationEvent): void | Promise<void>;
  actions?: readonly Extra[];
  authorize?(request: Request): boolean | Promise<boolean>;
  // Same object as authorize, even for overlapping calls to the same address.
  onDelivery?(request: Request, result: Delivery): void | Promise<void>;
};

// Only codes public at the session tools boundary may enter diagnostics.
const publicErrors = new Set(["invalid_request", "action_disabled", "action_denied", "unknown_action",
  "message_unavailable", "invalid_result", "forbidden", "left", "unavailable", "target_unavailable",
  "id_conflict", "frame_too_large", "gateway_unavailable", "unconfirmed"]);

function publicError(reason: unknown): string {
  try {
    const code = reason instanceof Error && Object.getOwnPropertyDescriptor(reason, "message")?.value;
    if (typeof code === "string" && publicErrors.has(code)) return code;
  } catch { /* A malformed exception must still propagate unchanged. */ }
  return "unavailable";
}

// The host owns configuration and binds an authenticated session. Only give the caller its handle.
export function createInteraction<Extra extends Action = never>(app: CommunicationAPI, options: Options<Extra> = {}) {
  const { actions = [], authorize, onInvocation } = options;
  const entries = [...directActions, ...actions];
  type Entry = typeof entries[number];
  const catalog = createCatalog(entries);
  const settings = createSettings(catalog, options.defaults);

  function report(event: InvocationEvent) {
    try { void Promise.resolve(onInvocation?.(Object.freeze(event))).catch(() => {}); }
    catch { /* Observation cannot veto an action or change its result. */ }
  }

  function bind(session_id: string, active?: () => void) {
    function check(id: string) {
      active?.();
      if (!settings.enabled(session_id, id)) throw new Error("action_disabled");
    }

    // Known actions keep their result types. A dynamic name still needs runtime validation.
    function invoke<K extends Entry["id"]>(id: K, input?: unknown): Promise<ResultOf<Extract<Entry, { id: K }>>>;
    function invoke(id: string, input?: unknown): Promise<unknown>;
    async function invoke(id: string, input: unknown = {}) {
      const action = catalog.get(id);
      const start = performance.now();
      let invocation_id: string | undefined;
      if (onInvocation) {
        try { invocation_id = randomUUID(); } catch { /* Skip correlation, never the action. */ }
      }
      if (invocation_id) report({ invocation_id, session_id, action: id, stage: "start", status: "started" });
      let stage: InvocationEvent["stage"] = "check", error: string | undefined;
      let target: string | undefined, status: ActionEvent["status"] = "rejected";
      let attempt: Request | undefined, delivery: Delivery = { status: "unconfirmed" };
      try {
        check(id);
        stage = "prepare";
        const operation = await action.prepare({ app, session_id }, input);
        target = operation.target;
        stage = "authorize";
        const request = Object.freeze({ session_id, action: id, target, ...(invocation_id && { invocation_id }) });
        if (authorize && await authorize(request) !== true) throw new Error("action_denied");
        // An asynchronous lookup or authorization can overlap revocation or a rejoin.
        stage = "recheck";
        check(id);
        status = "failed";
        stage = "execute";
        if (id === "send" || id === "reply") attempt = request;
        const value = await operation.execute();
        stage = "result";
        const parsed = action.output?.safeParse(value);
        if (parsed && !parsed.success) throw new Error("invalid_result");
        if (attempt) {
          // Both built-ins have the same validated receipt schema.
          const receipt = parsed?.data as ResultOf<typeof send>;
          if (receipt.from !== session_id || receipt.to !== target) throw new Error("invalid_result");
          delivery = { status: "stored", id: receipt.id };
        }
        status = "completed";
        return parsed ? parsed.data : value;
      } catch (reason) {
        if (onInvocation || options.observe) error = publicError(reason);
        throw reason;
      } finally {
        if (attempt && options.onDelivery) {
          try { void Promise.resolve(options.onDelivery(attempt, delivery)).catch(() => {}); }
          catch { /* A failed listener must never turn a committed write into a retry. */ }
        }
        if (invocation_id) report({ invocation_id, session_id, action: id, stage, status,
          ...(typeof target === "string" && { target }), ...(error && { error }) });
        const observe = options.observe;
        if (observe) {
          const event = { at: new Date().toISOString(), operation: "action." + id, sessionId: session_id,
            target, status, durationMs: Math.round(performance.now() - start), ...(error && { error }),
            ...(invocation_id && { requestId: invocation_id }) };
          void Promise.resolve().then(() => observe(event)).catch(() => {});
        }
      }
    }
    const enabled = (id: string) => settings.enabled(session_id, id);
    return {
      list: () => catalog.list().filter(action => enabled(action.id)),
      definitions: () => catalog.definitions(enabled),
      invoke,
    };
  }

  return { list: catalog.list, configure: settings.configure, bind };
}
