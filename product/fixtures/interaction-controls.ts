// A test-only ACP receiver. A cancellation reaches it before it confirms a stop.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

const gate = process.argv[2];
const sessionId = crypto.randomUUID();
const reply = (id: number, result: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
let active: number | undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
  } else if (method === "session/new") {
    reply(id, { sessionId });
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    assert.equal(active, undefined);
    active = id;
  } else if (method === "session/cancel") {
    assert.equal(params.sessionId, sessionId);
    assert.ok(active !== undefined);
    writeFileSync(gate + ".requested", "cancel", { flag: "wx" });
    const signal = AbortSignal.timeout(8000);
    while (!existsSync(gate)) await setTimeout(10, undefined, { signal });
    reply(active, { stopReason: "cancelled" });
    active = undefined;
  } else assert.fail(method);
}
