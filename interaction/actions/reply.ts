import { outgoing, receipt } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";

export const reply = defineAction({
  id: "reply", name: "回复", category: "表达",
  description: "Reply by message ID to its sender only. Stored confirms storage only. Replies are asynchronous. Sleeping does not fetch them. An authorized reply may arrive in this turn if supported, or in a later turn.",
  output: receipt,
  input: outgoing.omit({ to: true }).required({ reply_to: true }),
  async prepare({ app, session_id }, packet) {
    // A reply can only go back to the sender of a verified incoming message.
    const original = await app.read(session_id, packet.reply_to);
    if (original.id !== packet.reply_to || original.to !== session_id) throw new Error("message_unavailable");
    const to = original.from;
    return { target: to, execute: () => app.send(session_id, { ...packet, to }) };
  },
});
