import type { Application } from "../application/host.ts";
import type { openActivity, Attempt } from "./activity.ts";
import type { conversations } from "./conversation.ts";
import { key, type Turn } from "./store.ts";

type Observation = ReturnType<ReturnType<typeof openActivity>["read"]>;
type Sources = {
  owner: string; visible(id: string): boolean;
  reference: ReturnType<typeof conversations>["reference"];
  inspect: Application["inspect"];
};

function inspect(source: Sources, peer: string, id: string) {
  try {
    const { run_id, session_id, status, started_at, finished_at, released_at, error_code } = source.inspect(peer, id);
    if (run_id === id && session_id === peer) {
      return { run_id, session_id, status, started_at, finished_at, released_at, error_code };
    }
  } catch { /* A reservation or an expected identifier is not a run. */ }
  return null;
}

type Entry = Omit<Attempt, "run_id"> & { reply_to: string | null; run: ReturnType<typeof inspect> };

// Walk only reachable branches in creation order. Never join on time, current
// session status, a model's text, or an execution ID derived from a message alone.
export async function requestActivity(t: Turn, observation: Observation, source: Sources) {
  const { owner, visible } = source;
  const result = { request_id: t.request_id, state: observation.state,
    root_run: null as ReturnType<typeof inspect>, attempts: [] as Entry[] };
  if (!t.seq || observation.unverified) return result;
  const cache = new Map<string, ReturnType<Sources["reference"]>>();
  function reference(id: string) {
    let item = cache.get(id);
    if (!item) {
      item = source.reference(id).catch(() => undefined);
      cache.set(id, item);
    }
    return item;
  }
  const root = await reference(t.message_id);
  if (!root || root.from !== owner || root.to !== t.peer || root.seq !== t.seq ||
      root.created_at !== t.created_at || root.reply_to !== null || root.fingerprint !== t.fingerprint ||
      t.message_id !== key("user-message", owner, t.request_id) || t.run_id !== key("turn", t.peer, t.message_id)) {
    result.state = "unavailable";
    return result;
  }
  result.root_run = inspect(source, t.peer, t.run_id);
  if (!result.root_run) {
    if (result.state === "closed") result.state = "partial";
    return result;
  }

  const parents = new Map<string, string>();
  for (const item of observation.attempts) {
    const parent = item.parent_id === null ? t.peer : parents.get(item.parent_id);
    if (parent !== item.from || !visible(item.from) || (item.to !== owner && !visible(item.to))) continue;
    const { run_id, ...fields } = item;
    const entry: Entry = { ...fields, message_id: null, received: null, reply_to: null, run: null };
    result.attempts.push(entry);
    if (item.delivery === "pending" && observation.state !== "recording") entry.delivery = "unconfirmed";
    if (item.delivery !== "stored") continue;
    const msg = item.message_id && await reference(item.message_id);
    if (!msg || msg.from !== item.from || msg.to !== item.to ||
        (item.action === "reply") !== !!msg.reply_to) {
      entry.delivery = "unconfirmed";
      entry.relay = "unconfirmed";
      entry.reason = null;
      result.state = "partial";
      continue;
    }
    entry.message_id = msg.id;
    if (msg.reply_to) {
      const original = await reference(msg.reply_to);
      if (original && original.from === msg.to && original.to === msg.from && original.seq < msg.seq) {
        entry.reply_to = original.id;
      } else result.state = "partial";
    }
    // A retry can acknowledge a message that predates the user's request.
    if (msg.seq <= t.seq) {
      if (entry.relay === "scheduled") entry.relay = "unconfirmed";
      continue;
    }
    entry.received = item.received;
    if (!run_id) {
      if (item.relay === "scheduled" && observation.state === "closed") result.state = "partial";
      continue;
    }
    if (item.received && item.relay === "scheduled" && item.to !== owner && run_id === key("peer", item.to, msg.id)) {
      entry.run = inspect(source, item.to, run_id);
    }
    if (entry.run) parents.set(item.id, item.to);
    else result.state = "partial";
  }
  return result;
}
