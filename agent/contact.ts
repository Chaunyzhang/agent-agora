import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

// Optional CLI. A caller supplies only its session's MCP credential, never the gateway token.
export async function connectTools({ url, token }: { url: string; token: string }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url) || !token) throw new Error("invalid_access");
  const client = new Client({ name: "agora-contact", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
  });
  try { await client.connect(transport); }
  catch { await client.close(); throw new Error("connection_failed"); }
  return client;
}

if (import.meta.main) {
  try {
    const [name, json = "{}", ...extra] = process.argv.slice(2);
    if (!["list_sessions", "send_message"].includes(name) || extra.length) throw new Error("invalid_request");
    const args = JSON.parse(json);
    const client = await connectTools({ url: process.env.AGORA_MCP_URL ?? "", token: process.env.AGORA_MCP_TOKEN ?? "" });
    try {
      const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args })
        .catch(() => { throw new Error(name === "send_message" ? "unconfirmed" : "unavailable"); }));
      if (response.isError) {
        process.exitCode = 1;
        const first = response.content[0];
        if (first?.type !== "text" || !first.text.startsWith("{")) throw new Error("invalid_request");
        console.log(first.text);
      } else console.log(JSON.stringify(response.structuredContent));
    } finally { await client.close(); }
  } catch (error) {
    process.exitCode = 1;
    const code = (error as Error).message;
    const known = ["invalid_access", "connection_failed", "unconfirmed", "unavailable"];
    console.log(JSON.stringify({ code: known.includes(code) ? code : "invalid_request" }));
  }
}
