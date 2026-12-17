import { z } from "zod";

export const text = z.string().min(1).refine(value => value.isWellFormed());
export const listing = z.strictObject({
  self: text,
  sessions: z.array(z.strictObject({
    address: text, agent: text, title: text.optional(), connected: z.boolean(), state: text, receiving: z.boolean(),
  })),
  addresses: z.array(text).optional(),
  next: z.number().int().nonnegative().nullable(),
});
export const outgoing = z.strictObject({
  to: text, content: text, reply_to: text.optional(),
  request_id: text.optional().describe("Unique per send. Reuse only for an identical retry."),
});
export const receipt = z.strictObject({ status: z.literal("stored"), id: text, from: text, to: text, request_id: text });
export type Messages = {
  list(offset?: number): z.infer<typeof listing>;
  send(input: z.infer<typeof outgoing>): Promise<z.infer<typeof receipt>>;
};

export class SendError extends Error {
  readonly requestId: string;
  constructor(code: string, requestId: string) {
    super(code);
    this.requestId = requestId;
  }
}
