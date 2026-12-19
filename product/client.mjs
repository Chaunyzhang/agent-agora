// @ts-check
// Dependency-free main-process client. Do not forward raw command objects from a renderer.
import { request } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { productRevision } from "./revision.mjs";

/** @param {import("node:http").IncomingMessage} res */
function verify(res) {
  if (res.headers["hubdek-revision"] === productRevision && res.statusCode !== 409) return;
  res.destroy();
  throw new Error("runtime_mismatch");
}

/** @param {string} directory */
export function productClient(directory) {
  const socketPath = join(directory, "product.sock");
  return {
    /** @param {object} command */
    async call(command) {
      // The query keeps a write from matching an unversioned host’s exact POST / route.
      const req = request({ socketPath, method: "POST", path: "/?revision=" + productRevision, agent: false });
      const response = once(req, "response");
      req.end(JSON.stringify(command));
      const [res] = await response;
      verify(res);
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
      query.set("revision", productRevision);
      const path = "/events?" + query;
      const req = request({ socketPath, path, agent: false, signal });
      const response = once(req, "response");
      req.end();
      const [res] = await response;
      verify(res);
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
