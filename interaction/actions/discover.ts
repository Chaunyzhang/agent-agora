import { z } from "zod";
import { listing } from "../../agent/packet.ts";
import { defineAction } from "../catalog.ts";

export const discover = defineAction({
  id: "discover", name: "发现", category: "感知",
  description: "Find other sessions and addresses. Use next as offset for more.",
  output: listing.extend({ sessions: z.array(listing.shape.sessions.element.pick({ address: true, agent: true, title: true })) }),
  input: z.strictObject({ offset: z.number().int().nonnegative().optional() }),
  prepare({ app, session_id }, { offset }) {
    return {
      async execute() {
        const page = await app.discover(session_id, offset);
        // Presence and activity are separate capabilities.
        const sessions = page.sessions.map(({ address, agent, title }) =>
          ({ address, agent, ...(title === undefined ? {} : { title }) }));
        return { self: page.self, sessions, ...(page.addresses ? { addresses: page.addresses } : {}), next: page.next };
      },
    };
  },
});
