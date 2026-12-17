import { listing } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";
import { discover } from "./discover.ts";

export const presence = defineAction({
  id: "presence", name: "在线状态", category: "感知",
  description: "List visible sessions with connection, execution and inbox status. Use next as offset.",
  input: discover.input, output: listing,
  prepare({ app, session_id }, input) {
    const { offset } = input as { offset?: number };
    return { execute: () => app.discover(session_id, offset) };
  },
});
