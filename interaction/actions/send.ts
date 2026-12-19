import { outgoing, receipt } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";

export const send = defineAction({
  id: "send", name: "发送", category: "表达",
  description: "Send to one address per call. Stored confirms storage only. Replies are asynchronous. Sleeping does not fetch them. An authorized reply may arrive in this turn if supported, or in a later turn.",
  output: receipt,
  input: outgoing.omit({ reply_to: true }),
  prepare({ app, session_id }, packet) {
    return { target: packet.to, execute: () => app.send(session_id, packet) };
  },
});
