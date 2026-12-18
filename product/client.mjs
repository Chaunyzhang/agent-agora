// @ts-check
// Dependency-free main-process client. Do not forward raw command objects from a renderer.
import { request } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** @param {string} directory */
export function productClient(directory) {
  const socketPath = join(directory, "product.sock");
  return {
    /** @param {object} command */
    async call(command) {
      const req = request({ socketPath, method: "POST", agent: false });
      const response = once(req, "response");
      req.end(JSON.stringify(command));
      const [res] = await response;
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (res.statusCode !== 200) throw new Error(data.error);
      return data;
    },
    /** @param {{after?: string, signal?: AbortSignal, view?: "session"}} [options] */
    async *events({ after, signal, view } = {}) {
      const query = new URLSearchParams();
      if (after) query.set("after", after);
      if (view !== undefined) query.set("view", view);
      const path = query.size ? "/events?" + query : "/events";
      const req = request({ socketPath, path, agent: false, signal });
      const response = once(req, "response");
      req.end();
      const [res] = await response;
      // Keep the error handler installed when AbortSignal closes the request after headers.
      req.on("error", () => res.destroy());
      // Destroying the HTTP response can skip "end" and leave an idle next() waiting.
      const lines = createInterface({ input: res, crlfDelay: Infinity, signal });
      try {
        if (res.statusCode !== 200) throw new Error("subscription_failed");
        for await (const line of lines) yield JSON.parse(line);
      } finally { lines.close(); res.destroy(); }
    },
  };
}
