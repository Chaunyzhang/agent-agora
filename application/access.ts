import { z } from "zod";
import { allowList } from "../allow-list.ts";

const address = z.string().min(1).refine(v => v.isWellFormed() && !v.includes("\0"));
const token = z.string().regex(/^[\x21-\x7e]+$/);
const config = z.strictObject({
  clients: z.array(z.union([
    z.strictObject({ token, read: z.array(address) }),
    z.strictObject({ token, address, readOwnSent: z.boolean().optional() }),
  ])).optional(),
  rules: z.array(z.strictObject({ from: address, discover: z.array(address), send: z.array(address) })).optional(),
});
export type Communication = z.infer<typeof config>;
// Supplied by the embedding host only. Never a member or a sender.
export type HistoryReader = Readonly<{ token: string; allows(address: string): boolean }>;

// The owner supplies the scope. Only actual senders participate in membership changes.
export function applicationAccess(input: Communication = {}, reader?: HistoryReader) {
  const parsed = config.safeParse(input);
  if (!parsed.success || (reader && (!token.safeParse(reader.token).success || typeof reader.allows !== "function"))) {
    throw new Error("invalid_communication");
  }
  const { clients, rules } = parsed.data;
  const scopes = new Map(rules?.map(rule => [rule.from, rule]));
  if (rules && scopes.size !== rules.length) throw new Error("invalid_communication");
  const grants = new Map<string, { from: string; read: string[]; readSent?: string[]; write: string[] }>();
  const destinations = new Set<string>();

  function grant(from: string, key: string, readOwnSent = false) {
    if (destinations.has(from) || grants.has(key) || key === reader?.token) throw new Error("address_conflict");
    const scope = scopes.get(from);
    // No rules preserves open membership. An explicit list denies omitted senders.
    const targets = rules ? scope?.send ?? [] : undefined;
    const discover = rules ? scope?.discover ?? [] : undefined;
    destinations.add(from);
    grants.set(key, {
      from, read: [from], readSent: readOwnSent ? [from] : undefined,
      get write() { return targets ? targets.filter(to => destinations.has(to)) : [...destinations]; },
    });
    return { targets, discover };
  }

  for (const client of clients ?? []) {
    if (grants.has(client.token) || client.token === reader?.token) throw new Error("invalid_communication");
    if ("address" in client) grant(client.address, client.token, client.readOwnSent);
    else grants.set(client.token, { from: "", read: client.read, write: [] });
  }
  const addresses = new Set(destinations);
  const members = allowList(grants);
  const authenticate: ReturnType<typeof allowList> = request => {
    if (!reader || request.headers.authorization !== "Bearer " + reader.token) return members(request);
    // Recheck each address on use, including subscriptions on an existing connection.
    return { from: "", allow: (op, to) => op === "read" && reader.allows(to) === true,
      allowSent: from => reader.allows(from) === true };
  };
  return {
    addresses, authenticate,
    grant: (from: string, key: string) => grant(from, key),
    revoke(key: string) {
      const entry = grants.get(key);
      if (entry) destinations.delete(entry.from);
      grants.delete(key);
    },
  };
}
