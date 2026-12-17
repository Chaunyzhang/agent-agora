import { z } from "zod";
import type { createCatalog } from "./catalog.ts";

const ids = z.array(z.string());
const configuration = z.strictObject({
  enabled: ids.optional(),
  sessions: z.array(z.strictObject({
    session_id: z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0")),
    enabled: ids,
  })),
});

export type Configuration = z.input<typeof configuration>;

// One independent configuration per product scope. A session can only narrow the scope's grants.
export function createSettings(catalog: ReturnType<typeof createCatalog>, defaults: readonly string[] = []) {
  let fallback = new Set(defaults);
  let grants = new Map<string, Set<string>>();
  function configure(input: Configuration) {
    const parsed = configuration.safeParse(input);
    if (!parsed.success) throw new Error("invalid_configuration");
    const { enabled, sessions } = parsed.data;
    const ceiling = enabled && new Set(enabled);
    for (const id of enabled ?? []) catalog.get(id);

    const next = new Map<string, Set<string>>();
    for (const row of sessions) {
      if (next.has(row.session_id)) throw new Error("duplicate_session");
      for (const id of row.enabled) catalog.get(id);
      next.set(row.session_id, new Set(row.enabled.filter(id => !ceiling || ceiling.has(id))));
    }
    grants = next;
    fallback = new Set();
  }

  return {
    configure,
    enabled: (session: string, id: string) => (grants.get(session) ?? fallback).has(id),
  };
}
