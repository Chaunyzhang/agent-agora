import { randomUUID } from "node:crypto";
import { z } from "zod";
import { key, type ProductStore } from "./store.ts";

const id = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const turns = z.int().min(0).max(32);
const execution = z.union([z.literal("all"), z.array(z.strictObject({ from: id, to: id }).refine(p => p.from !== p.to))]);
const edit = z.union([
  z.strictObject({ session_id: id, target_session_id: id, allowed: z.boolean(),
    expected: z.strictObject({ version: id, allowed: z.boolean() }) }),
  z.strictObject({ peer_turns: turns, expected: z.strictObject({ version: id, peer_turns: turns }) }),
]);

type Direction = { session_id: string; target_session_id: string; version: string; allowed: boolean };
type Budget = { version: string; peer_turns: number };
export type RelayManagement = {
  binding: string; checkBinding?(): boolean;
  manage(set: (input: unknown, isolationConfirmed?: true) => Direction | Budget): void;
};
type Options = { peerTurns?: number; peerExecution?: unknown; relayManagement?: RelayManagement };
const management = z.strictObject({ binding: z.string().regex(/^[0-9a-f]{64}$/),
  checkBinding: z.custom<() => boolean>(value => typeof value === "function").optional(),
  manage: z.custom<RelayManagement["manage"]>(value => typeof value === "function") });

export function validateRelayOptions(options: Options, limited: boolean) {
  const { peerTurns = 0, peerExecution = [], relayManagement } = options;
  if (relayManagement !== undefined && (limited || options.peerTurns !== undefined || options.peerExecution !== undefined ||
      !management.safeParse(relayManagement).success)) throw new Error("invalid_configuration");
  if (!turns.safeParse(peerTurns).success) throw new Error("invalid_peer_turns");
  const parsed = execution.safeParse(peerExecution);
  if (!parsed.success) throw new Error("invalid_peer_execution");
  return { peerTurns, peerExecution: parsed.data, relayManagement };
}

export function createRelayPolicy(store: ProductStore, options: Options, host: {
  visible(id: string): boolean; closing(): boolean; changed(id?: string): void; limited: boolean; requireIsolation?: boolean;
}) {
  const { peerTurns, peerExecution, relayManagement } = validateRelayOptions(options, host.limited);
  const epoch = randomUUID(), limit = "peer_turns", binding = relayManagement?.binding;
  const pair = (from: string, to: string) => key("execution", from, to);
  const grants = peerExecution === "all" ? "all" : new Set(peerExecution.map(({ from, to }) => pair(from, to)));

  let retired = false;
  function bindingMatches() {
    try { return !relayManagement?.checkBinding || relayManagement.checkBinding() === true; }
    catch { return false; }
  }
  // Only an execution or an explicit edit can retire a live approval. A
  // permission query masks stale limits without writing to the product DB.
  function verify() {
    if (retired) return false;
    if (bindingMatches()) return true;
    retired = true;
    if (binding && store.relaySetting(limit)?.value) {
      store.setRelaySetting(limit, 0, binding);
      try { host.changed(); } catch { /* Revocation already committed. */ }
    }
    return false;
  }

  function read(setting: string) {
    const row = relayManagement && store.relaySetting(setting);
    if (setting === limit && row?.value && row.binding !== binding) throw new Error("invalid_relay_policy");
    const version = key("relay", epoch, setting, row?.revision ?? "");
    const value = row?.value ?? (setting === limit ? peerTurns : Number(grants === "all" || grants.has(setting)));
    return { version, value };
  }

  function direction(from: string, to: string) {
    const { version, value } = read(pair(from, to));
    return { version, allowed: value === 1 && from !== to && host.visible(from) && host.visible(to) };
  }
  function budget(): Budget {
    const { version, value } = read(limit);
    return { version, peer_turns: value && !bindingMatches() ? 0 : value };
  }

  if (relayManagement) {
    const prior = store.relaySetting(limit);
    // Retire a mismatched positive limit during startup. Merely hiding it on
    // read would restore the old approval when switching back to that host.
    if (prior?.value && prior.binding !== binding) store.setRelaySetting(limit, 0, binding);

    // Exclusive store, synchronous compare/commit/readback. No public setter.
    relayManagement.manage((input, isolationConfirmed) => {
      if (host.closing()) throw new Error("closing");
      const parsed = edit.safeParse(input);
      if (!parsed.success) throw new Error("invalid_request");
      const op = parsed.data, { expected } = op;
      const directed = "session_id" in op;
      if (directed) {
        if (!host.visible(op.session_id) || !host.visible(op.target_session_id)) throw new Error("not_found");
        if (op.session_id === op.target_session_id) throw new Error("invalid_request");
      }
      if (!directed && op.peer_turns > 0) {
        if (host.requireIsolation && isolationConfirmed !== true) throw new Error("acp_isolation_required");
        if (!verify()) throw new Error("installation_changed");
      }
      const setting = directed ? pair(op.session_id, op.target_session_id) : limit;
      const before = read(setting);
      if (before.version !== expected.version ||
        before.value !== ("allowed" in expected ? Number(expected.allowed) : expected.peer_turns)) throw new Error("version_conflict");
      const value = directed ? Number(op.allowed) : op.peer_turns;
      let { version } = before;
      if (before.value !== value) {
        store.setRelaySetting(setting, value, directed ? "" : binding);
        const saved = read(setting);
        if (saved.value !== value || saved.version === before.version) throw new Error("unconfirmed");
        version = saved.version;
        try { host.changed(directed ? op.session_id : undefined); } catch { /* Already committed. */ }
      }
      return directed ? { session_id: op.session_id, target_session_id: op.target_session_id,
        version, allowed: op.allowed } : { version, peer_turns: op.peer_turns };
    });
  }
  // Restoring the executable can permit an ordinary start, never the old approval.
  function validateLaunch() { return retired ? bindingMatches() : verify(); }
  return { direction, budget, verify, validateLaunch };
}
