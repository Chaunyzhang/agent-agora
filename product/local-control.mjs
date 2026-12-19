// @ts-check
// A duplex pipe inherited only by the launching desktop and its detached host.
// No socket name, token on disk, or product command can recreate this authority.
import { Socket } from "node:net";
import { createInterface } from "node:readline";

/** @typedef {{session_id:string,target_session_id:string,restricted:boolean,expected:{version:string,restricted:boolean}}} Edit */
/** @typedef {{session_id:string,target_session_id:string,allowed:boolean,expected:{version:string,allowed:boolean}}} Execution */
/** @typedef {{peer_turns:number,expected:{version:string,peer_turns:number}}} Turns */
/** @typedef {{action:"restrict_peer",version:string,edit:Edit}
 * | {action:"set_relay",version:string,edit:Execution|Turns}} PolicyChange */
/** @typedef {{action:"add_workspace",version:string,instance_id:string,selected:import("./store.ts").WorkspaceRoot}
 * | PolicyChange} Change */
/** @typedef {{workspace_id?:string,error?:string,session_id?:string,target_session_id?:string,
 * version?:string,restricted?:boolean,allowed?:boolean,peer_turns?:number}} Result */

/** @param {Socket} pipe */
function reader(pipe) {
  // readline detaches its error listener at EOF, potentially before a late
  // write fails. Keep the pipe's own handler for its entire lifetime.
  pipe.on("error", () => pipe.destroy());
  const lines = createInterface({ input: pipe });
  lines.on("error", () => pipe.destroy());
  pipe.once("close", () => lines.close());
  pipe.unref();
  return lines;
}

/** @param {Socket} pipe @param {string} socket */
export function controller(pipe, socket) {
  const replies = reader(pipe)[Symbol.asyncIterator]();
  let pending = false;
  /** @param {Change} change @returns {Promise<Result>} */
  async function request(change) {
    if (pending) return { error: "launch_busy" };
    if (!pipe.readable || !pipe.writable) return { error: "missing_authority" };
    pending = true;
    pipe.ref();
    // After a lost acknowledgement never reuse the channel for another call.
    const timer = setTimeout(() => pipe.destroy(), 10_000);
    try {
      pipe.write(JSON.stringify(change) + "\n", error => { if (error) pipe.destroy(); });
      const reply = await replies.next();
      if (!reply.done) return JSON.parse(reply.value);
      pipe.destroy();
    } catch { pipe.destroy(); }
    finally {
      clearTimeout(timer);
      pending = false;
      pipe.unref();
    }
    return { error: "service_unconfirmed" };
  }
  return { socket, active: () => pipe.readable && pipe.writable, request };
}

/** @param {(change:Change)=>Promise<Result>} apply */
export function listen(apply) {
  const pipe = new Socket({ fd: 4 });
  const requests = reader(pipe);
  async function run() {
    try {
      for await (const line of requests) {
        const result = await apply(JSON.parse(line));
        if (!pipe.writable) break;
        pipe.write(JSON.stringify(result) + "\n", error => { if (error) pipe.destroy(); });
      }
    } finally { pipe.destroy(); }
  }
  // Losing the desktop only closes the management pipe. Product clients and
  // work already accepted by the host have their own independent lifetimes.
  void run().catch(() => pipe.destroy());
  return () => pipe.destroy();
}
