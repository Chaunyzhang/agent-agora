import { outgoing, receipt } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";

export const reply = defineAction({
  id: "reply", name: "回复", category: "表达",
  description: "Reply to a received message by its ID. The sender is the only possible destination. Stored only confirms storage.",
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
