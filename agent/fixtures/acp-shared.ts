// One stdio process, many native sessions. Reuse the same tool call ID across sessions.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const sessions = new Map<string, string>();
const prompts = new Map<string, number>();
const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
const model = (currentValue: string) => [{ id: "m", name: "Model", category: "model", type: "select", currentValue,
  options: ["one", "two"].map(value => ({ name: value, value })) }];
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  const sessionId = params?.sessionId ?? id;
  const update = (update: object) => send({ method: "session/update", params: { sessionId, update } });
  const text = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const finish = (stopReason = "end_turn") => {
    send({ id: prompts.get(sessionId), result: { stopReason } });
    prompts.delete(sessionId);
  };
  if (method === "initialize") {
    if (initialized) process.exit(15);
    initialized = true;
    send({ id, result: { protocolVersion: 1,
      agentInfo: { name: mode === "unknown" ? "other" : "@agentclientprotocol/codex-acp", version: "2.16.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: mode === "no-close" ? {} : { close: {} } } } });
  } else if (method === "session/new" || method === "session/load") {
    const ref = params.sessionId ?? (mode === "collision" ? "same-id" : randomUUID());
    if (sessions.has(ref) && mode !== "collision") process.exit(16);
    sessions.set(ref, params.mcpServers[0].name);
    send({ id, result: { sessionId: ref, configOptions: model("one") } });
  } else if (method === "session/close") {
    if (mode === "reject-close") { send({ id, error: { code: -32603, message: "refused" } }); continue; }
    if (!sessions.delete(sessionId)) process.exit(17);
    if (prompts.has(sessionId)) finish("cancelled");
    send({ id, result: {} });
  } else if (method === "session/set_config_option") {
    send({ id, result: { configOptions: model(params.value) } });
  } else if (method === "session/prompt") {
    if (!sessions.has(sessionId)) process.exit(18);
    prompts.set(sessionId, id);
    const input = params.prompt[0].text;
    if (input === "hold") text("partial");
    else if (input === "crash") process.exit(19);
    else if (input === "lost" || input === "exited") {
      prompts.delete(sessionId);
      send({ id, error: { code: 1001, message: "disconnected",
        data: { signal: input === "exited" ? "SIGKILL" : null, exitCode: null } } });
    }
    else if (input === "approve") {
      update({ sessionUpdate: "tool_call", toolCallId: "same", title: "send", rawInput: sessions.get(sessionId) });
      send({ method: "session/request_permission", id: sessionId, params: { sessionId,
        toolCall: { toolCallId: "same", kind: "execute", status: "pending" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" }] } });
    } else {
      text(input === "pid" ? String(process.pid) : input);
      finish();
    }
  } else if (method === "session/cancel") {
    if (mode !== "silent-cancel" && mode !== "reject-close") finish("cancelled");
  }
  else if (result?.outcome) { text(result.outcome.optionId); finish(); }
}
