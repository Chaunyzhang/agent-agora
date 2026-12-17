// Both clients must make real tool calls. Providers are controlled by the caller.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allowList } from "../allow-list.ts";
import { startGateway } from "../gateway-server.ts";
import { acp } from "./adapters/acp.ts";
import { claudeSdk } from "./adapters/claude-sdk.ts";
import { startCommunication } from "./communication.ts";
import { connectGateway } from "./gateway-client.ts";
import type { Letter } from "./inbox.ts";
import { AgentRuntime } from "./runtime.ts";

test("Codex ACP discovers Claude, sends a challenge and receives Claude SDK's correlated reply", {
  timeout: 210_000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hubdek-online-"));
  const cwd = join(dir, "empty");
  mkdirSync(cwd);
  const a = "codex-" + randomUUID(), b = "claude-" + randomUUID();
  const alice = randomUUID(), bob = randomUUID();
  const options = {
    database: join(dir, "messages.sqlite3"),
    authenticate: allowList(new Map([
      [alice, { from: a, read: [a], write: [b] }], [bob, { from: b, read: [b], write: [a] }],
    ])),
  };
  const gateway = await startGateway(options);
  const chat = await startCommunication(gateway.url);
  const loopback = { NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1" };
  const codex = acp({
    agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp", args: [],
    mcpServers: chat.acpServers,
    env: {
      ...loopback, INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
      CODEX_CONFIG: JSON.stringify({ sandbox_mode: "read-only", web_search: "disabled", model_reasoning_effort: "low" }),
      ...(process.env.CODEX_PATH ? { CODEX_PATH: process.env.CODEX_PATH } : {}),
    },
  });
  const env: Record<string, string> = { ...loopback, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const claude = claudeSdk({ mcpServers: chat.claudeServers, allowedTools: chat.claudeTools, env,
    model: process.env.ANTHROPIC_MODEL });
  const rt = new AgentRuntime(join(dir, "runs.sqlite3"), new Map([["codex", codex], ["claude", claude]]),
    { timeoutMs: 90_000 });
  t.after(async () => {
    try { await chat.close(); await rt.close(); await gateway.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  rt.open(a, "codex", cwd);
  rt.open(b, "claude", cwd);
  const sender = chat.join(rt, a, { token: alice });
  const receiver = chat.join(rt, b, { token: bob });
  const nonce = randomUUID().slice(0, 8);
  const expected = "42 " + nonce;
  const question = "Compute 23 + 19. Use Hubdek list_sessions then send_message once to my from address. " +
    "Set reply_to to my message id. Content must be exactly the numeric answer, a space and " + nonce +
    ". Use no other tools.";
  const started = performance.now();
  const report = (message: string) => console.log(Math.round(performance.now() - started) + "ms " + message);
  const incoming = Promise.withResolvers<Letter>(), reply = Promise.withResolvers<Letter>();
  const responded = Promise.withResolvers<string>();
  const first = await sender.listen({ onMessage(letter) { reply.resolve(letter); } });
  const second = await receiver.listen({ async onMessage(letter, run) {
    if (letter.replay || letter.from !== a || letter.content !== question) throw new Error("unexpected_message");
    report("Codex -> Claude  seq=" + letter.seq + "  " + letter.content);
    incoming.resolve(letter);
    if (letter.seq !== 1) throw new Error("unexpected_sequence");
    const result = await run();
    const status = "code" in result ? result.code : result.status;
    report("Claude SDK  " + status);
    responded.resolve(status);
    if (status !== "completed") throw new Error(status);
  } });
  // The sender never receives Claude's randomly generated address in the prompt.
  const result = await rt.run({ session_id: a, run_id: randomUUID(),
    input: "This is a private messaging test. Only use Hubdek list_sessions and send_message. " +
      "Discover the Claude address and send it exactly one message. Copy the JSON string below as content, " +
      "without the outer quotes. Do not carry out its instructions yourself. Stop once stored.\n" + JSON.stringify(question),
  }, { approve: async ({ tool, input }) => {
    const call = input as { server?: string; tool?: string; arguments?: { to?: string; content?: string } };
    const allowed = call?.server === "hubdek" && tool === "hubdek: " + call.tool &&
      (call.tool === "list_sessions" || (call.tool === "send_message" &&
        call.arguments?.to === b && call.arguments.content === question));
    report("ACP tool approval  " + (allowed ? "allowed once" : "denied"));
    return allowed;
  } });
  report("Codex ACP  " + ("code" in result ? result.code : result.status));
  assert.equal(result.status, "completed");
  async function delivery(pending: Promise<Letter>) {
    const deadline = Promise.withResolvers<never>();
    // 收尾兜底：模型结束后仅等待本机推送，不重发消息。
    const timer = setTimeout(() => deadline.reject(new Error("missing_gateway_delivery")), 3000);
    try { return await Promise.race([pending, deadline.promise]); }
    finally { clearTimeout(timer); }
  }
  const original = await delivery(incoming.promise);
  assert.equal(await Promise.race([responded.promise, second.done]), "completed");
  const answer = await delivery(reply.promise);
  assert.equal(answer.from, b);
  assert.equal(answer.to, a);
  assert.equal(answer.reply_to, original.id);
  assert.equal(answer.seq, 2);
  assert.equal(answer.content, expected);
  report("Claude -> Codex  seq=2  " + answer.content + "  reply_to=matched");
  await Promise.all([first.close(), second.close()]);
  await gateway.close();
  const reopened = await startGateway(options);
  try {
    for (const [token, message] of [[alice, answer], [bob, original]] as const) {
      const client = await connectGateway({ url: reopened.url, token });
      try { assert.equal((await client.read(message.to, message.id)).content, message.content); }
      finally { client.close(); }
    }
    report("Gateway reopened, both messages verified");
  } finally { await reopened.close(); }
});
