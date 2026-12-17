import type { z } from "zod";
import type { Messages } from "../agent/packet.ts";

type MaybePromise<T> = T | Promise<T>;

// The same three calls work with the in-process application and a client of its local socket.
export type CommunicationAPI = {
  discover(id: string, offset?: number): MaybePromise<ReturnType<Messages["list"]>>;
  read(id: string, messageId: string): MaybePromise<{ id: string; from: string; to: string; content: string }>;
  send(id: string, packet: Parameters<Messages["send"]>[0]): MaybePromise<Awaited<ReturnType<Messages["send"]>>>;
};

type Descriptor<Id extends string = string> = Readonly<{ id: Id; name: string; category: string }>;
type Context = Readonly<{ app: CommunicationAPI; session_id: string }>;
type Operation<Result> = Readonly<{ target?: string; execute(): MaybePromise<Result> }>;

export type Definition<Id extends string = string> = Descriptor<Id> & Readonly<{
  description: string;
  input: z.ZodType;
  output?: z.ZodType;
}>;

export interface Action<Id extends string = string, Result = unknown> extends Definition<Id> {
  // Preparation may resolve a target from trusted data. Defer all changes until execute.
  prepare(context: Context, input: unknown): MaybePromise<Operation<Result>>;
}

export function defineAction<Id extends string, Input, Result>(definition: Descriptor<Id> & {
  description?: string;
  input: z.ZodType<Input>;
  output?: z.ZodType;
  prepare(context: Context, input: Input): MaybePromise<Operation<Result>>;
}): Action<Id, Result> {
  const { id, name, category, input, output, description = name, prepare } = definition;
  return Object.freeze({
    id, name, category, description, input, output,
    prepare(context: Context, raw: unknown) {
      const parsed = input.safeParse(raw);
      if (!parsed.success) throw new Error("invalid_request");
      return prepare(context, parsed.data);
    },
  });
}

export function createCatalog(actions: readonly Action[]) {
  const entries = new Map<string, Action>();
  for (const action of actions) {
    const { id, name, category, description, input, output, prepare } = action;
    if (![id, name, category, description].every(s => typeof s === "string" && s.trim() && s.isWellFormed()) ||
        typeof prepare !== "function" || !input) throw new Error("invalid_action");
    if (entries.has(id)) throw new Error("duplicate_action");
    entries.set(id, { id, name, category, description, input, output, prepare });
  }
  return {
    list(): Descriptor[] {
      return Array.from(entries.values(), ({ id, name, category }) => ({ id, name, category }));
    },
    definitions(enabled: (id: string) => boolean): Definition[] {
      return Array.from(entries.values()).filter(d => enabled(d.id)).map(({ prepare, ...d }) => d);
    },
    get(id: string) {
      const action = entries.get(id);
      if (!action) throw new Error("unknown_action");
      return action;
    },
  };
}
