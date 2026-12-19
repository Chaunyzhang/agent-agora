import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Application } from "../application/host.ts";
import { createCatalog } from "../interaction/catalog.ts";
import { directActions } from "../interaction/invoke.ts";
import { presence } from "../interaction/actions/presence.ts";
import { createSettings, type Configuration } from "../interaction/settings.ts";
import type { directChatPolicy } from "./chat.ts";
import type { SessionScheduler } from "./session-scheduler.ts";
import { key, type ProductStore } from "./store.ts";

const id = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const pair = z.strictObject({ session_id:id, target_session_id:id });
const current = z.strictObject({ version:id, restricted:z.boolean() });
const change = pair.extend({ expected:current, restricted:z.boolean() });
export const permissionQuery = pair.extend({ action:z.literal("permissions") });
type Restriction = z.infer<typeof current> & z.infer<typeof pair>;
export type ManageRestrictions = (set: (input: unknown) => Restriction) => void;

export function permissions(app: Application, store: ProductStore, policy: ReturnType<typeof directChatPolicy>,
  scheduler: SessionScheduler, host: {
    visible(id: string): boolean;
    closing(): boolean;
    changed(id: string): void;
    limited: boolean;
    grants?: Configuration;
    manage?: ManageRestrictions;
  }) {
  const epoch = randomUUID();
  const management_blocked = host.limited ? "forbidden" : host.manage ? null : "trusted_host_required";
  // Unjoined sessions have no MCP endpoint yet. Use the same settings and
  // defaults as startCommunication to distinguish grants from registration.
  const grants = createSettings(createCatalog([...directActions, presence]), directActions.map(a => a.id));
  if (host.grants) grants.configure(host.grants);

  function read(session_id: string, target_session_id: string): Restriction {
    if (!host.visible(session_id) || !host.visible(target_session_id)) throw new Error("not_found");
    if (session_id === target_session_id) throw new Error("invalid_request");
    const row = store.restriction(session_id,target_session_id);
    const version = key("restriction",epoch,session_id,target_session_id,row?.revision ?? "");
    return { session_id, target_session_id, version, restricted:row?.restricted ?? false };
  }

  // Only the embedding host can receive this closure. The store holds an
  // exclusive lock and no await separates comparison, commit and readback.
  if (!host.limited) host.manage?.(input => {
    if (host.closing()) throw new Error("closing");
    const parsed = change.safeParse(input);
    if (!parsed.success) throw new Error("invalid_request");
    const { session_id, target_session_id, expected, restricted } = parsed.data;
    const before = read(session_id,target_session_id);
    if (before.version !== expected.version || before.restricted !== expected.restricted) throw new Error("version_conflict");
    if (before.restricted === restricted) return before;
    store.setRestriction(session_id,target_session_id,restricted);
    const saved = read(session_id,target_session_id);
    if (saved.restricted !== restricted || saved.version === before.version) throw new Error("unconfirmed");
    try { host.changed(session_id); } catch { /* Notification failure cannot undo a committed restriction. */ }
    return saved;
  });

  function endpoint(row: ReturnType<Application["status"]>) {
    const { session_id, joined, connected, receiving, state, adapter } = row;
    const workspace_blocked = policy.workspaceBlock(session_id);
    return { joined, connected, receiving, state, adapter, workspace_blocked,
      user_delivery_allowed: !policy.storageBlock(row), notifications_allowed: joined && policy.notificationsAllowed(session_id),
      model_tools: !joined ? "not_joined" : !connected ? "offline" : "unknown",
      execution_blocked: policy.readiness(row,workspace_blocked).execution_blocked, host_reply: policy.hostReply(session_id) };
  }

  return function inspect(from: string, to: string) {
    const restriction = read(from,to);
    const source = endpoint(app.status(from)), target = endpoint(app.status(to));
    const tools = source.joined ? app.toolNames(from) : [];
    const scope = policy.peers.direction(app,scheduler,from,to);
    type Name = typeof directActions[number]["id"];
    // Explicit approval is optional on some bridges. The invocation is still
    // checked when a client never asks, and reply still needs an original.
    function invocationBlock(name: Name, registered: boolean, path: boolean) {
      if (!source.joined) return "not_joined";
      if (!registered) return "action_disabled";
      if (source.workspace_blocked) return source.workspace_blocked;
      if (!path) return "path_denied";
      if (!target.joined) return "target_not_joined";
      if (name === "discover") return null;
      return restriction.restricted ? "direction_restricted" : scope[name];
    }
    function action(name: Name) {
      const registered = tools.includes(name);
      const granted = grants.enabled(from,name);
      const approval = source.adapter !== "acp" ? "not_applicable" :
        registered && policy.peers.eligible(name) ? "eligible" : "denied";
      const path = name === "discover" ? policy.canDiscover(from,to) : policy.canWrite(from,to);
      return { granted, registered, path, approval, blocked:invocationBlock(name,registered,path) };
    }
    return { ...restriction, management_blocked, effective:"next_authorization", publisher:policy.publisher,
      relay_on: policy.peers.rules.settings.relay_on, append_replies: policy.peers.rules.settings.append_replies,
      busy_peer_wait_ms: policy.peers.rules.settings.busy_peer_wait_ms,
      source, target, actions:{ discover:action("discover"), send:action("send"), reply:action("reply") },
      execution:scope.execution, relay:{ ...scope.relay, blocked:scope.relay.blocked ?? target.workspace_blocked } };
  };
}
