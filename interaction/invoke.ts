import { createCatalog, type Action, type CommunicationAPI } from "./catalog.ts";
import { createSettings } from "./settings.ts";
import { discover } from "./actions/discover.ts";
import { send } from "./actions/send.ts";
import { reply } from "./actions/reply.ts";

type Request = Readonly<{ session_id: string; action: string; target?: string }>;
type Delivery = Readonly<{ status: "stored"; id: string } | { status: "unconfirmed" }>;
type ResultOf<A> = A extends Action<string, infer R> ? Awaited<R> : never;
export const directActions = [discover, send, reply] as const;
export type ActionEvent = Readonly<{
  at: string; operation: string; sessionId: string; target?: string;
  status: "completed" | "rejected" | "failed"; durationMs: number;
}>;
export type Options<Extra extends Action = Action> = {
  defaults?: readonly string[];
  observe?(event: ActionEvent): void | Promise<void>;
  actions?: readonly Extra[];
  authorize?(request: Request): boolean | Promise<boolean>;
  // Same object as authorize, even for overlapping calls to the same address.
  onDelivery?(request: Request, result: Delivery): void | Promise<void>;
};

// The host owns configuration and binds an authenticated session. Only give the caller its handle.
export function createInteraction<Extra extends Action = never>(app: CommunicationAPI, options: Options<Extra> = {}) {
  const { actions = [], authorize } = options;
  const entries = [...directActions, ...actions];
  type Entry = typeof entries[number];
  const catalog = createCatalog(entries);
  const settings = createSettings(catalog, options.defaults);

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
      let target: string | undefined, status: ActionEvent["status"] = "rejected";
      let attempt: Request | undefined, delivery: Delivery = { status: "unconfirmed" };
      try {
        check(id);
        const operation = await action.prepare({ app, session_id }, input);
        target = operation.target;
        const request = Object.freeze({ session_id, action: id, target });
        if (authorize && await authorize(request) !== true) throw new Error("action_denied");
        // An asynchronous lookup or authorization can overlap revocation or a rejoin.
        check(id);
        status = "failed";
        if (id === "send" || id === "reply") attempt = request;
        const value = await operation.execute();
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
      } finally {
        if (attempt && options.onDelivery) {
          try { void Promise.resolve(options.onDelivery(attempt, delivery)).catch(() => {}); }
          catch { /* A failed listener must never turn a committed write into a retry. */ }
        }
        const observe = options.observe;
        if (observe) {
          const event = { at: new Date().toISOString(), operation: "action." + id, sessionId: session_id,
            target, status, durationMs: Math.round(performance.now() - start) };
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
