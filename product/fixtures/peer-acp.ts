// Local ACP peer. Exercise the real permission path and the session's own MCP endpoint.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { connectTools } from "../../agent/contact.ts";
import { existsSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await input.next()).value!);
function waitForFile(path: string) {
  return new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(path), check);
    const timeout = setTimeout(() => {
      watcher.close();
      reject(new Error("timed out waiting for " + path));
    }, 8000);
    function check() {
      if (!existsSync(path)) return;
      clearTimeout(timeout);
      watcher.close();
      resolve();
    }
    check();
  });
}
let sessionId: string;
let endpoint: { url: string; token: string };
let cached: Awaited<ReturnType<typeof connectTools>> | undefined;
let name: string;
let index = 0;
const steer = process.argv[2] === "steer";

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
  if (process.argv[2] === "pool") {
    const model = (currentValue: string) => [{ id: "m", name: "Model", category: "model", type: "select", currentValue,
      options: ["one", "two"].map(value => ({ name: value, value })) }];
    if (method === "initialize") send({ id, result: { protocolVersion: 1,
      agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.0" },
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } } });
    else if (method === "session/new") send({ id, result: { sessionId: crypto.randomUUID(), configOptions: model("one") } });
    else if (method === "session/set_config_option") send({ id, result: { configOptions: model(params.value) } });
    else if (method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(process.pid) },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
    } else send({ id, result: {} });
    continue;
  }
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      ...(steer ? { agentInfo:{ name:"@agentclientprotocol/codex-acp", version:"2.16.0" },
        _meta:{ steering:{ supported:true } } } : {}) } });
  } else if (method === "session/new" || method === "session/load") {
    sessionId = params.sessionId ?? crypto.randomUUID();
    assert.equal(params.mcpServers.length, 1);
    const [server] = params.mcpServers;
    name = server.name;
    assert.equal(name, "hubdek");
    endpoint = { url: server.url, token: server.headers[0].value.slice("Bearer ".length) };
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const inputText = params.prompt[0].text as string;
    const acknowledgeCancel = async (gate?:string) => {
      const cancel = await next();
      assert.equal(cancel.method,"session/cancel");
      assert.equal(cancel.params.sessionId,sessionId);
      if (process.argv[2] === "drop-on-cancel") process.exit(17);
      if (gate) {
        writeFileSync(gate+".requested","cancel");
        await waitForFile(gate);
      }
      send({ id, result: { stopReason:"cancelled" } });
    };
    if (["gated-cancel","drop-on-cancel"].includes(process.argv[2]) &&
        (inputText === "hold" || inputText.includes('"content":"hold"'))) {
      await acknowledgeCancel(process.argv[3]);
      continue;
    }
    const holdRelay = process.argv[2] === "hold-relay";
    if (holdRelay && inputText.includes('"content":"calculate"')) {
      await acknowledgeCancel();
      continue;
    }
    // Scripted protocol double, never used as evidence of model reasoning.
    const mcp = cached ?? await connectTools(endpoint!);
    if (process.argv[2] === "permissions") cached = mcp;
    const tool = async (action: string, args: Record<string, unknown>) => {
      const raw = { server: name, tool: action, arguments: args };
      assert.equal(await approved("Bash", raw), false);
      assert.equal(await approved(name + ": " + action, { ...raw, server: "other" }), false);
      if (!await approved(name + ": " + action, raw)) return;
      const answer = await mcp.callTool({ name: action, arguments: args });
      return answer.isError ? undefined : answer.structuredContent;
    };
    let text = inputText;
    try {
      if (cached && inputText.startsWith("{")) {
        // Same MCP client, with or without an explicit ACP permission request.
        const { action, args, ask, pause, cli } = JSON.parse(inputText.split("\n")[0]);
        if (pause) {
          const gate = process.argv[3];
          writeFileSync(gate + ".ready", "ready");
          await waitForFile(gate);
        }
        if (ask && !await approved(name + ": " + action, { server: name, tool: action, arguments: args })) {
          text = "approval_denied";
        } else if (cli) {
          const result = spawnSync(process.execPath,
            [join(import.meta.dirname, "../../agent/contact.ts"), action, JSON.stringify(args)],
            { encoding:"utf8", env:{ HUBDEK_MCP_URL:endpoint!.url, HUBDEK_MCP_TOKEN:endpoint!.token } });
          text = result.status === 0 ? result.stdout : JSON.parse(result.stdout).code;
        } else {
          const result = await mcp.callTool({ name: action, arguments: args });
          const first = result.content[0];
          assert.equal(first.type, "text");
          text = result.isError ? JSON.parse(first.text).code : first.text;
        }
      } else if (inputText.startsWith("这是正式来信")) {
        const letter = JSON.parse(inputText.split("\n").at(-1)!);
        const content = letter.content as string;
        const reply = (body: string) => tool("reply", { reply_to: letter.id, content: body });
        if (content.startsWith("forward ")) {
          const list = await tool("discover", {});
          const peer = (list?.sessions as {title:string;address:string}[]).find(p => p.title === content.slice(8));
          if (peer) await tool("send", { to: peer.address, content:"question",
            ...(process.argv[2] === "repeat-send" && { request_id: "same-tool-request" }) });
        } else if (content === "question") {
          if (letter.user_address) await tool("send", {to:letter.user_address, content:"greeting"});
          if (process.argv[2] === "pause-after-greeting") {
            process.stdin.once("end", () => process.exit(0));
            writeFileSync(process.argv[3] + ".sent", "ready");
            await waitForFile(process.argv[3]);
          }
          await reply("answer");
        } else if (content === "answer") {
          await tool("reply", { reply_to:letter.user_message_id, content:"heard" });
        } else if (content === "two") {
          await tool("send", { to:letter.from, content:"one" });
          await tool("send", { to:letter.from, content:"two" });
        } else if (content === "echo") await reply("echo");
        else if (content.startsWith("answer-old ")) await tool("reply", { reply_to: content.slice(11), content: "from old" });
        else if (content === "slow") await new Promise(resolve => setTimeout(resolve,500));
        text = content === "silent" ? "" : "local only";
      } else if (inputText.startsWith("ask ")) {
        const list = await tool("discover", {});
        const peer = (list?.sessions as {title:string;address:string}[])?.find(p => p.title === inputText.slice(4).split("\n")[0]);
        const mutual = process.argv[2] === "mutual";
        if (mutual) {
          writeFileSync(process.argv[3],"ready");
          await waitForFile(process.argv[4]);
        }
        text = peer && await tool("send", { to: peer.address, content: "calculate" }) ? "sent" : "unavailable";
        if (holdRelay && text === "sent") {
          await acknowledgeCancel();
          continue;
        }
        // Independent witness. Only this fake sender waits, the driver never runs a receiver.
        if (steer && text === "sent") {
          const input = await next();
          assert.equal(input.method,"_session/steering");
          assert.equal(input.params.sessionId,sessionId);
          assert.equal(input.params._meta.steering.idleBehavior,"promptRequired");
          const letter = JSON.parse(input.params.prompt[0].text.split("\n").at(-1));
          assert.ok(letter.reply_to);
          const outcome = process.argv[3];
          send({ id:input.id, result: { outcome, reason:"noRunningTurn" } });
          text = outcome === "injected" ? "used " + letter.content : "no result";
          send({ method:"session/update", params:{ sessionId,update:{
            sessionUpdate:"agent_message_chunk",messageId:"progress",content:{type:"text",text},
          } } });
        } else if (mutual) {
          writeFileSync(process.argv[3]+".done",text);
          await waitForFile(process.argv[4]+".done");
        } else if (process.argv[3] && text === "sent") await waitForFile(process.argv[3]);
      } else if (inputText.includes('"from":')) {
        const letter = JSON.parse(inputText.split("\n").at(-1)!);
        if (process.argv[2] === "notify" && letter.user_address) {
          await tool("send", { to:letter.user_address, content:"separate notice" });
        }
        if (letter.reply_to) text = "heard " + letter.content;
        else {
          if (process.argv[4]) await waitForFile(process.argv[4]);
          text = await tool("reply", { reply_to: letter.id, content: "42" }) ? "answered" : "denied";
          if (process.argv[3]) writeFileSync(process.argv[3], text);
        }
      } else if (inputText === "large") text = ('文"\\').repeat(360000);
    } finally { if (!cached) await mcp.close(); }
    send({ method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", ...(steer ? {messageId:"final"} : {}), content: { type: "text", text },
    } } });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
