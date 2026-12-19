import { z } from "zod";

// Product choices can narrow an operation. They never grant a tool, path or execution.
const options = z.strictObject({
  notify_sessions: z.array(z.string().min(1).refine(id => id.isWellFormed() && !id.includes("\0"))).optional(),
  host_output: z.enum(["initial", "last_nonempty"]).default("last_nonempty"),
  relay_on: z.array(z.enum(["send","reply"])).max(2).refine(a=>new Set(a).size===a.length).default(["send","reply"]),
  append_replies: z.boolean().default(true),
  queue_by_default: z.boolean().default(true),
  busy_peer_wait_ms: z.int().min(0).max(30_000).default(0),
  cancel_scope: z.enum(["request","origin"]).default("request"),
});

export function interactionRules(input: unknown, autonomous: boolean) {
  const parsed = options.safeParse(input === undefined ? {} : input);
  if (!parsed.success) throw new Error("invalid_interaction_rules");
  const { notify_sessions, ...settings } = parsed.data;
  Object.freeze(settings.relay_on);
  Object.freeze(settings);
  const notifications = notify_sessions && new Set(notify_sessions);
  return {
    notify: (id: string) => notifications ? notifications.has(id) : autonomous,
    publishFollowup: settings.host_output === "last_nonempty",
    settings,
  };
}
