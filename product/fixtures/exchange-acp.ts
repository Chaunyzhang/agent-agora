// Local ACP peer. Exercise the real permission path and the session's own MCP endpoint.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { connectTools } from "../../agent/contact.ts";

const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await input.next()).value!);
const sessionId = "peer-session";
let endpoint: { url: string; token: string };
let name: string;
let index = 0;

async function approved(title: string, rawInput: object) {
  const id = "permission-" + ++index;
  send({ id, method: "session/request_permission", params: { sessionId, toolCall: {
    toolCallId: id, title, rawInput, kind: "execute", status: "pending",
  }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" }] } });
  const response = await next();
  assert.equal(response.id, id);
  return response.result.outcome.optionId === "yes";
}

for (;;) {
  const line = await input.next();
  if (line.done) break;
  const { id, method, params } = JSON.parse(line.value);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
  } else if (method === "session/new" || method === "session/load") {
    assert.equal(params.mcpServers.length, 1);
    const [server] = params.mcpServers;
    name = server.name;
    endpoint = { url: server.url, token: server.headers[0].value.slice("Bearer ".length) };
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const letter = JSON.parse(params.prompt[0].text.split("\n").at(-1));
    const args = { reply_to: letter.id, content: "42" };
    const call = { server: name!, tool: "reply", arguments: args };
    const tool = name! + ": reply";
    const other = name! === "hubdek" ? "agora" : "hubdek";
    assert.equal(await approved(other + ": reply", { ...call, server: other }), false);
    assert.equal(await approved("Bash", call), false);
    assert.equal(await approved(tool, { ...call, server: "other" }), false);
    assert.equal(await approved(tool, { ...call, arguments: { ...args, reply_to: "old" } }), false);
    assert.equal(await approved(tool, call), true);
    assert.equal(await approved(tool, call), false);
    const mcp = await connectTools(endpoint!);
    try {
      const reply = () => mcp.callTool({ name: "reply", arguments: args });
      assert.ok(!(await reply()).isError);
      assert.equal((await reply()).isError, true);
    } finally { await mcp.close(); }
    send({ id, result: { stopReason: "end_turn" } });
  }
}
