import { allowList, parseAllowList } from "./allow-list.ts";
import { startGateway, type Authenticate } from "./gateway-server.ts";

export { allowList, startGateway, type Authenticate };

if (import.meta.main) {
  const authenticate = parseAllowList(process.env.AGORA_ACCESS);
  const directory = process.env.AGORA_LOG_DIR;
  const plugin = directory ? (await import("./runtime-log.ts")).runtimeLog(directory) : undefined;
  const gateway = await startGateway({
    database: process.env.AGORA_DB ?? "messages.sqlite3",
    port: Number(process.env.AGORA_PORT ?? 0),
    authenticate,
    observe: plugin?.observe,
  });
  console.log(JSON.stringify({ url: gateway.url }));
  async function stop() {
    await gateway.close();
    await plugin?.close();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
