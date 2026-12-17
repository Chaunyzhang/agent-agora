// Test-only stdio peer. This file is never loaded by the runtime.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
const mode = process.argv[2];
let sessionId = mode === "application" ? randomUUID() : "test-session";
const changes = { models: 0, compactions: 0 };
let servers: string[] = [];
const model = { id: "model-id", name: "Model", type: "select", category: "model", currentValue: "one",
  options: [{ group: "local", name: "Local", options: ["one", "two"].map(value => ({ name: value, value })) }] };
let prompt: number;
const finish = (stopReason: string) => send({ id: prompt, result: { stopReason } });
function chunk(text: string, id = sessionId, sessionUpdate = "agent_message_chunk") {
  send({ method: "session/update", params: { sessionId: id, update: {
    sessionUpdate, content: { type: "text", text },
  } } });
}

for await (const line of lines) {
  const { id, method, params, result } = JSON.parse(line);
  if (mode === "application" && method === "session/load") sessionId = params.sessionId;
  if ((mode === "mcp" || mode === "application") && ["session/new", "session/load"].includes(method)) {
    servers = params.mcpServers.map((server: { name: string }) => server.name);
  }
  if (method === "initialize") {
    if (mode === "hang") continue;
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: mode !== "no-load",
      ...(mode === "application" ? { mcpCapabilities: { http: true } } : {}) } } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId, configOptions: [model] } });
    if (mode.startsWith("compact")) send({ method: "session/update", params: { sessionId, update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }],
    } } });
  } else if (method === "session/set_config_option") {
    if (params.sessionId !== sessionId || params.configId !== model.id) process.exit(18);
    model.currentValue = params.value;
    changes.models++;
    send({ id, result: { configOptions: [model] } });
  } else if (method === "session/load") {
    chunk("history");
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    prompt = id;
    const text = params.prompt[0].text;
    chunk("wrong session", "another");
    chunk("private", sessionId, "agent_thought_chunk");
    if (mode === "mcp" && text.startsWith("approve")) {
      if (text === "approve-known") send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "ref", title: "hubdek: send_message",
        rawInput: { server: "hubdek", tool: "send_message", arguments: { to: "B" } },
      } } });
      send({ id: "permission", method: "session/request_permission", params: { sessionId,
        toolCall: { toolCallId: "ref", kind: "execute", status: "pending" },
        options: [
          { optionId: "once", name: "Once", kind: "allow_once" },
          { optionId: "deny", name: "No", kind: "reject_once" },
        ],
      } });
    } else if (text === "permission") {
      send({ id: "permission", method: "session/request_permission", params: { sessionId,
        toolCall: { toolCallId: "call", title: "test", rawInput: { action: "inspect" } },
        options: [
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "once", name: "Once", kind: "allow_once" },
          { optionId: "deny", name: "No", kind: "reject_once" },
        ],
      } });
    } else if (mode === "mcp" || (mode === "application" && text === "servers")) { chunk(JSON.stringify(servers)); finish("end_turn"); }
    else if (text === "pid") { chunk(String(process.pid)); finish("end_turn"); }
    else if (text === "descendant") {
      const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 120000)"], { stdio: "ignore" });
      chunk(String(child.pid));
      finish("end_turn");
    } else if (text === "changes") { chunk(JSON.stringify(changes)); finish("end_turn"); }
    else if (text === "/compact") {
      changes.compactions++;
      if (mode === "compact") send({ method: "session/update", params: { sessionId,
        update: { sessionUpdate: "compaction_update", compactionId: "c", status: "completed" } } });
      chunk("private control response");
      finish("end_turn");
    } else if (text === "segments") {
      chunk("a"); chunk("b");
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "x", title: "test", rawInput: { private: "hidden" },
      } } });
      chunk("c"); chunk("d");
      finish("end_turn");
    } else if (text === "stop") chunk("partial");
    else if (text === "report-pid") chunk(String(process.pid));
    else if (text === "disconnect") { chunk("partial"); process.exit(17); }
    else if (text === "auth") send({ id, error: { code: -32000, message: "sensitive" } });
    else {
      chunk(params.prompt[1]?.uri ?? text);
      finish("end_turn");
    }
  } else if (id === "permission") {
    chunk(result.outcome.optionId);
    finish("end_turn");
  } else if (method === "session/cancel") {
    chunk("late");
    finish("cancelled");
  }
}
