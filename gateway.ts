import { allowList, parseAllowList } from "./allow-list.ts";
import { setting } from "./naming.ts";
import { startGateway, type Authenticate } from "./gateway-server.ts";

export { allowList, startGateway, type Authenticate };

if (import.meta.main) {
  const authenticate = parseAllowList(setting("ACCESS"));
  const directory = setting("LOG_DIR");
  const plugin = directory ? (await import("./runtime-log.ts")).runtimeLog(directory) : undefined;
  const gateway = await startGateway({
    database: setting("DB") ?? "messages.sqlite3",
    port: Number(setting("PORT") ?? 0),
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
