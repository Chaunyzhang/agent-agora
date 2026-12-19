// One stdio process, many native sessions. Reuse the same tool call ID across sessions.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const sessions = new Map<string, string>();
const prompts = new Map<string, number>();
const approvals = new Map<string, {
  prompt: number; source: string; receipt: ReturnType<typeof Promise.withResolvers<string>>;
}>();
const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
const model = (currentValue: string) => [{ id: "m", name: "Model", category: "model", type: "select", currentValue,
  options: ["one", "two"].map(value => ({ name: value, value })) }];
let initialized = false;
let notices = false;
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
    if (initialized || params.clientCapabilities?._meta?.jetbrains?.air) process.exit(15);
    initialized = true;
    notices = !!params.clientCapabilities?.session?.notices;
    send({ id, result: { protocolVersion: 1,
      agentInfo: { name: mode === "unknown" ? "other" : "@agentclientprotocol/codex-acp",
        version: mode === "old" ? "2.15.0" : "2.16.0" },
      ...(["steering", "old", "unknown", "disabled"].includes(mode) && { _meta: { steering: { supported: mode !== "disabled" } } }),
      agentCapabilities: { loadSession: true, sessionCapabilities: mode === "no-close" ? {} : { close: {} } } } });
  } else if (method === "session/new" || method === "session/load") {
    const ref = params.sessionId ?? (mode === "collision" ? "same-id" : randomUUID());
    if (sessions.has(ref) && mode !== "collision") process.exit(16);
    sessions.set(ref, params.mcpServers[0].name);
    const configOptions = model("one");
    if (mode === "profile") configOptions.push({ id:"mode", name:"Mode", category:"mode", type:"select",
      currentValue:method === "session/new" ? "permission-profile:test" : "workspace-write",
      options:[{ name:"Test", value:"permission-profile:test" }, { name:"Workspace", value:"workspace-write" }] });
    send({ id, result: { sessionId: ref, configOptions } });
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
    if (input === "profile-changed") {
      update({ sessionUpdate:"current_mode_update",currentModeId:"workspace-write" });
      text("unsafe");
      finish();
    } else if (input === "permission-receipt") {
      void approvals.get(sessionId)!.receipt.promise.then(wire => { text(wire); finish(); });
    } else if (input.startsWith("permission:")) {
      const { source, options } = JSON.parse(input.slice(11));
      approvals.set(sessionId, { prompt: id, source, receipt: Promise.withResolvers<string>() });
      const toolCall = { toolCallId: "native-secret", title: "private-title", kind: "execute", status: "pending",
        rawInput: { args: "private-args" } };
      update({ sessionUpdate: "tool_call", ...toolCall });
      send({ method: "session/request_permission", id: sessionId, params: { sessionId, toolCall, options,
        ...(source === "mcp" && { _meta: { is_mcp_tool_approval: true } }) } });
      if (source === "expired") finish();
      if (source === "withdrawn") {
        send({ method: "$/cancel_request", params: { requestId: sessionId } });
        text("withdrawn");
      }
    } else if (input === "warning") {
      update({ sessionUpdate:"agent_message_chunk",messageId:"pre",content:{type:"text",text:"查找中"} });
      if (notices) update({ sessionUpdate:"notice",severity:"warning",title:"configuration warning" });
      else text("Warning: configuration warning\n\n");
      update({ sessionUpdate:"agent_message_chunk",messageId:"result",content:{type:"text",text:"页间小集"} });
      finish();
    } else if (input.startsWith("chunks:")) {
      const { chunks, stop } = JSON.parse(input.slice(7));
      for (const [messageId, text, phase] of chunks) update({
        sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text },
        ...(phase && { _meta: { jetbrains: { air: { phase } } } }),
      });
      finish(stop);
    }
    else if (input === "hold") text("partial");
    else if (input === "crash") process.exit(19);
    else if (input === "lost" || input === "exited") {
      prompts.delete(sessionId);
      send({ id, error: { code: 1001, message: "disconnected",
        data: { signal: input === "exited" ? "SIGKILL" : null, exitCode: null } } });
    }
    else if (input === "approve") {
      approvals.delete(sessionId);
      update({ sessionUpdate: "tool_call", toolCallId: "same", title: "send", rawInput: sessions.get(sessionId) });
      send({ method: "session/request_permission", id: sessionId, params: { sessionId,
        toolCall: { toolCallId: "same", kind: "execute", status: "pending" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" }] } });
    } else {
      text(input === "pid" ? String(process.pid) : input);
      finish();
    }
  } else if (method === "_session/steering") {
    if (!prompts.has(sessionId)) process.exit(20);
    const input = params.prompt[0].text;
    text(JSON.stringify(params));
    if (input === "lost") process.exit(21);
    if (input === "pending") continue;
    if (input === "silent") { finish(); continue; }
    if (input === "delay") {
      finish();
      setTimeout(() => send({ id, result: { outcome: "injected" } }), 80);
      continue;
    }
    if (input === "error") send({ id, error: { code: -32603, message: "private" } });
    else if (input === "idle") send({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
    else send({ id, result: { outcome: ["failed", "startedNewTurn", "other"].includes(input) ? input : "injected" } });
    if (input === "finish" || input === "idle") finish();
  } else if (method === "session/cancel") {
    if (mode !== "silent-cancel" && mode !== "reject-close") finish("cancelled");
  }
  else if (result?.outcome) {
    const request = approvals.get(sessionId);
    if (!request) { text(result.outcome.optionId); finish(); continue; }
    const wire = JSON.stringify(result.outcome);
    request.receipt.resolve(wire);
    if (prompts.get(sessionId) !== request.prompt) continue;
    text(wire);
    // Identical options can lead to different upstream turn results.
    finish(request.source === "command" && result.outcome.optionId === "cancel" ? "cancelled" : "end_turn");
  }
}
