import type { Application } from "../application/host.ts";
import type { openActivity, Attempt } from "./activity.ts";
import type { conversations } from "./conversation.ts";
import { key, type Turn } from "./store.ts";
import type { ToolRun } from "./tool-activity.ts";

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

type Entry = Omit<Attempt, "run_id"> & { reply_to: string | null; run: ReturnType<typeof inspect>; input_run_id?: string };
type ToolActivity = { state: Observation["state"]; runs: ToolRun[] };

// Walk only reachable branches in creation order. Never join on time, current
// session status, a model's text, or an execution ID derived from a message alone.
export async function requestActivity(t: Turn, observation: Observation, source: Sources) {
  const { owner, visible } = source;
  const result: { request_id:string; state:Observation["state"]; root_run:ReturnType<typeof inspect>;
    attempts:Entry[]; tool_activity?:ToolActivity } = { request_id: t.request_id, state: observation.state,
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

  const parents = new Map<string, { session: string; run: string; senderRun: string; message: string }>();
  for (const item of observation.attempts) {
    const parent = item.parent_id === null ? undefined : parents.get(item.parent_id);
    const sender = item.parent_id === null ? t.peer : parent?.session;
    if (sender !== item.from || !visible(item.from) || (item.to !== owner && !visible(item.to))) continue;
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
      if (entry.relay === "scheduled" || entry.relay === "appended") entry.relay = "unconfirmed";
      continue;
    }
    entry.received = item.received;
    // Input is attached to the verified sender of the parent message. Never
    // count it as a new execution, expose a foreign ID, or duplicate tool rows.
    if (item.relay === "appended") {
      if (item.received && parent && parent.message === entry.reply_to && run_id === parent.senderRun) {
        entry.input_run_id = run_id;
      } else {
        entry.relay = "unconfirmed";
        result.state = "partial";
      }
      continue;
    }
    if (!run_id) {
      if (item.relay === "scheduled" && observation.state === "closed") result.state = "partial";
      continue;
    }
    if (item.received && item.relay === "scheduled" && item.to !== owner && run_id === key("peer", item.to, msg.id)) {
      entry.run = inspect(source, item.to, run_id);
    }
    if (entry.run) parents.set(item.id, { session:item.to, run:entry.run.run_id,
      senderRun:parent?.run ?? result.root_run.run_id, message:msg.id });
    else result.state = "partial";
  }
  // Do not expose even an action count for an invisible branch. Only confirmed
  // runs from the checked message graph can supply details, in graph order.
  if (observation.tools !== undefined && result.attempts.length === observation.attempts.length) {
    const details: ToolActivity = { state:observation.tools ? result.state : "unavailable", runs:[] };
    result.tool_activity = details;
    if (!observation.tools) return result;
    const attempts = new Map(result.attempts.map(a=>[a.id,a]));
    for (const {run,id} of [{run:result.root_run,id:null},...result.attempts]) {
      if (!run) continue;
      const row = observation.tools.find(r=>r.run_id === run.run_id && r.session_id === run.session_id);
      if (!row || row.actions.some(a=>{
        if (!a.attempt_id) return false;
        const match = attempts.get(a.attempt_id);
        return !match || match.parent_id !== id || match.from !== row.session_id || match.action !== a.name;
      })) {
        if (details.state !== "recording") details.state = "partial";
        continue;
      }
      if (row.truncated || (!row.finished || row.actions.some(a=>a.status === "started")) && result.state !== "recording") {
        details.state = "partial";
      }
      details.runs.push(row);
    }
  }
  return result;
}
