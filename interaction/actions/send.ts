import { outgoing, receipt } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";

export const send = defineAction({
  id: "send", name: "发送", category: "表达",
  description: "Send a new message to one address. For multiple recipients call once per recipient. Stored only confirms storage.",
  output: receipt,
  input: outgoing.omit({ reply_to: true }),
  prepare({ app, session_id }, packet) {
    return { target: packet.to, execute: () => app.send(session_id, packet) };
  },
});
