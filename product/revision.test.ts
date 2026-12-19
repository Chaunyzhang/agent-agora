import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "hd-rev-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, socketPath: join(directory,"product.sock") };
}

test("未声明或不匹配的客户端不能读取事件，也不能创建会话", async t => {
  const { directory, socketPath } = temp(t);
  const close = await serveProduct({ directory, instances: {} });
  t.after(close);
  for (const path of ["/", "/?revision=other", "/events?revision=other", "/events?view=session"]) {
    const method = path.startsWith("/events") ? "GET" : "POST";
    const req = request({ socketPath, path, method, agent:false });
    const response = once(req,"response");
    req.end(method === "POST" ? JSON.stringify({action:"create",title:"X",request_id:"x",instance_id:"none"}) : undefined);
    const [res] = await response;
    try {
      assert.equal(res.statusCode,409);
      let text = "";
      for await (const chunk of res) text += chunk;
      assert.deepEqual(JSON.parse(text),{error:"runtime_mismatch"});
    } finally { res.destroy(); }
  }
  assert.deepEqual((await productClient(directory).call({action:"contacts"})).contacts,[]);
});

test("连接未核验版本的宿主时，客户端的写入不能命中原命令入口，事件不能误报在线", async t => {
  const { directory, socketPath } = temp(t);
  let writes = 0;
  const server = createServer((req,res) => {
    if(req.method === "GET") return res.end('{"type":"ready","cursor":"a.0"}\n');
    if(req.url !== "/") return res.writeHead(400).end('{"error":"invalid_request"}');
    writes++;
    res.end('{"ok":true}');
  });
  server.listen(socketPath);
  await once(server,"listening");
  t.after(() => {server.closeAllConnections();server.close();});
  const client = productClient(directory);
  await assert.rejects(client.call({action:"send"}), /runtime_mismatch/);
  assert.equal(writes,0);
  await assert.rejects(client.events({view:"session"}).next(), /runtime_mismatch/);
});
