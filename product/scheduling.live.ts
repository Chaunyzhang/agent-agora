// Explicit opt-in. Uses real Claude and Codex accounts in a fresh private product.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { productClient } from "./client.mjs";
import { serveProduct } from "./server.ts";

test("真实会话调度 · 混合并发、排队、打断和重开", { timeout: 600_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(),"hd-schedule-"));
  const options = {
    directory, peerExecution:"all", peerTurns: 6, acpIsolationVerified: true, runTimeoutMs: 120_000,
    instances: {
      claude: { adapter: "claude-sdk" as const },
      codex: { adapter: "acp" as const, agent: "codex", command: process.env.CODEX_ACP ?? "codex-acp",
        args: [], env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1",
          CODEX_CONFIG: JSON.stringify({sandbox_mode:"read-only",web_search:"disabled",model_reasoning_effort:"low"}),
          ...(process.env.CODEX_PATH && {CODEX_PATH:process.env.CODEX_PATH}) } },
    },
  };
  let close = await serveProduct(options);
  t.after(async () => {
    await close();
    rmSync(directory,{recursive:true,force:true});
  });
  const { call, events } = productClient(directory);
  async function create(instance_id: string, title: string) {
    const { session_id, contact_id } = await call({action:"create",request_id:randomUUID(),instance_id,title});
    await call({action:"join",session_id});
    assert.equal((await call({action:"start",session_id})).receiving,true);
    return { session_id: String(session_id), target:{contact_id}, title };
  }
  const team = await Promise.all([create("claude","展览统筹"),create("codex","展览校对"),create("codex","票务核算")]);
  const [host, editor, clerk] = team;
  const history = ({target}:typeof host) => call({action:"history",view:"session",target});
  const send = ({target}:typeof host, request_id:string, content:string) => call({action:"send",target,request_id,content});
  const running: string[] = [];
  async function scenario(expected:string[], start:()=>Promise<void>, preview?: (id:string)=>Promise<void>) {
    const pending = new Set(expected);
    for await (const e of events({ view:"session",signal:AbortSignal.timeout(180_000) })) {
      if (e.type === "ready") await start();
      if (e.type === "preview" && e.text && preview) {
        await preview(e.message_id);
        preview = undefined;
      }
      if (e.type !== "turn") continue;
      const { request_id,status,error } = e.turn;
      if (status === "running") running.push(request_id);
      t.diagnostic([request_id,status,error].filter(Boolean).join(" "));
      if (!pending.has(request_id)) continue;
      assert.equal(error,null,request_id + ": " + error);
      if (status === "replied") pending.delete(request_id);
      if (!pending.size) return;
    }
    assert.fail("缺少正式回复 " + [...pending].join(","));
  }
  const code = randomUUID().slice(0,8);
  await scenario(["seed"],async () => {
    await send(editor,"seed","本展览的校样编号是 " + code + "。请记住，同事问起可以告诉对方。");
  });
  await scenario(["ask","extra","independent"],async () => {
    await send(host,"ask","请联系负责展览校对的 Codex 同事，问出本次校样编号，再把他告诉你的编号转告我。");
    const more = () => send(host,"extra","请算一下 173 加 52，只回复数字。");
    const queued = await more();
    assert.equal(queued.status,"queued");
    assert.deepEqual(await more(),queued);
    await send(clerk,"independent","请算一下 91 减 27，只回复数字。");
  });
  type Message = { id:string;seq:number;reply_to:string|null;content:string;turn?:{request_id:string};
    peer?:{from:string;to:string} };
  const messages: Message[] = (await history(host)).messages;
  const question = messages.find(m => m.peer?.to === editor.session_id);
  assert.ok(question);
  const answer = messages.find(m => m.reply_to === question.id && m.peer?.from === editor.session_id);
  assert.ok(answer?.content.includes(code));
  const original = messages.find(m => m.turn?.request_id === "ask")!;
  assert.ok(messages.find(m => m.reply_to === original.id)?.content.includes(code));
  assert.ok(messages.find(m => m.turn?.request_id === "extra")!.seq < answer!.seq);
  assert.ok(running.indexOf("independent") < running.indexOf("extra"));
  t.diagnostic("校对请求和关联回复序号 " + [question.seq,answer!.seq].join(" → "));

  for (const person of [clerk,host]) {
    const prefix = person.title;
    const first = prefix+"-long", normal = prefix+"-normal", now = prefix+"-now";
    let id: string;
    await scenario([now,normal],async () => {
      id = (await send(person,first,"请逐项列出 60 个有趣的科普展览主题，每项给出两句详细介绍。")).message_id;
    }, async preview => {
      assert.equal(preview,id);
      assert.equal((await send(person,normal,"请算一下 8 乘以 13，只回复数字。")).status,"queued");
      assert.equal((await send(person,now,"请算一下 19 加 18，只回复数字。")).status,"queued");
      const command = {action:"send_now",request_id:now,interrupt_request_id:first};
      assert.equal((await call(command)).requested,true);
    });
    assert.deepEqual(running.slice(-3),[first,now,normal]);
    const interrupted = await call({action:"turn",request_id:first});
    assert.equal(interrupted.error,"cancelled");
    const rows:Message[] = (await history(person)).messages;
    for (const [request, expected] of [[now,"37"],[normal,"104"]]) {
      const roots = rows.filter(m => m.turn?.request_id === request);
      assert.equal(roots.length,1);
      const responses = rows.filter(m => m.reply_to === roots[0].id);
      assert.equal(responses.length,1);
      assert.ok(responses[0].content.includes(expected));
    }
  }
  const before = await Promise.all(team.map(history));
  await close();
  close = await serveProduct(options);
  assert.deepEqual(await Promise.all(team.map(history)),before);
  await close();
  const db = new DatabaseSync(join(directory,"runtime.sqlite3"),{readOnly:true});
  try {
    const runs = db.prepare("SELECT session_id,status,released_at FROM runs ORDER BY rowid").all();
    t.diagnostic(JSON.stringify(runs.map(r=>[team.find(x=>x.session_id===r.session_id)?.title,r.status,!!r.released_at])));
    assert.ok(runs.every(r=>r.released_at));
    assert.equal(runs.length,running.length + messages.filter(m=>m.peer).length);
    assert.equal(runs.filter(r=>r.status==="cancelled").length,2);
  } finally { db.close(); }
});
