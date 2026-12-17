// Test harness for the actual background process and its local management socket.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { childEnvironment } from "../agent/adapters/environment.ts";
import type { Application } from "./host.ts";
import type { Communication } from "./access.ts";

export async function launchHost(directory: string, instances: object, communication?: Communication) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "api.ts")], {
    cwd: directory, env: childEnvironment({ HUBDEK_HOME: directory, HUBDEK_INSTANCES: JSON.stringify(instances),
      ...(communication ? { HUBDEK_COMMUNICATION: JSON.stringify(communication) } : {}) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let error = "";
  child.stderr.on("data", chunk => { error += chunk.toString(); });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const ready = await Promise.race([once(lines, "line"), closed]);
  if (ready[0] !== '{"status":"ready"}') {
    child.kill();
    throw new Error("host_failed " + error);
  }
  const socketPath = join(directory, "app.sock");
  async function post<K extends keyof Application>(action: K, params: object = {}) {
    const req = request({ socketPath, method: "POST", agent: false });
    const response = once(req, "response");
    req.end(JSON.stringify({ ...params, action }));
    const [res] = await response;
    let data = "";
    res.setEncoding("utf8");
    for await (const chunk of res) data += chunk;
    const body = JSON.parse(data);
    if (res.statusCode !== 200) throw new Error(body.error);
    return body as Awaited<ReturnType<Application[K]>>;
  }
  async function watch() {
    const req = request({ socketPath, path: "/events", agent: false });
    const response = once(req, "response");
    req.end();
    const [res] = await response;
    const events = createInterface({ input: res });
    const receipts: { seq: number; id: string; session_id: string; replay: boolean }[] = [];
    const listening = Promise.withResolvers<void>();
    events.on("line", line => {
      const event = JSON.parse(line);
      if (event.type === "snapshot") listening.resolve();
      if (event.type === "changed") events.emit("change:" + event.session_id);
      if (event.type === "received") {
        receipts.push(event);
        events.emit("receipt:" + event.seq, event);
      }
    });
    await listening.promise;
    return {
      receipts, close: () => res.destroy(),
      changed: (id: string) => once(events, "change:" + id),
      async received(seq: number) {
        const existing = receipts.find(item => item.seq === seq);
        if (existing) return existing;
        // 收尾兜底：等待已经发出的消息通知，不重发请求。
        const signal = AbortSignal.timeout(5000);
        // Several messages can arrive in one read before a promise continuation runs.
        const [item] = await once(events, "receipt:" + seq, { signal });
        return item as typeof receipts[number];
      },
    };
  }
  let stopping = false;
  return {
    pid: child.pid, post, watch,
    async stop() {
      if (!stopping) child.kill("SIGTERM");
      stopping = true;
      const [code] = await closed;
      if (code !== 0) throw new Error("host_exit " + error);
    },
  };
}
