// @ts-check
// Private main-process API. Directory paths stay in the native chooser,
// confirmation and trusted host. Renderers can only select IDs and revisions.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { productClient } from "./client.mjs";
import { controller, listen } from "./local-control.mjs";
import { codexLaunch, digest, environment, identity, installation, trustedParent } from "./local-install.mjs";
import { allowed, check, identify } from "./workspace-root.mjs";

/** @typedef {import("./local-install.mjs").Installation & { directory:string }} Options */
/** @typedef {keyof ReturnType<typeof installation>["profiles"]} Agent */
/** @typedef {{owner:string, bindings:Partial<Record<Agent,string>>, socket:string|null, starting?:true,
 * workspaces?:Record<string,string>}} RecordFile */
/** @typedef {{version:string,enabled:string[]}} Selection */
/** @typedef {Parameters<import("./relay-policy.ts").RelayManagement["manage"]>[0]} SetRelay */
/** @template T
 * @typedef {{valid:()=>boolean,confirm:(change:T)=>Promise<boolean>}} Native */
/** @typedef {{state:"empty"|"configured"|"running"|"external"|"unavailable",version:string,
 * profiles:{instance_id:Agent,agent:Agent,available:boolean,enabled:boolean}[],error?:string,
 * can_manage?:boolean,manage_error?:string}} Status */
const agents = /** @type {const} */ (["claude", "codex"]);
const marker = "local-launch.json";
const maxRecord = 1024 * 1024;
const socket = "product.sock";
class Refusal extends Error {}
/** @param {unknown} error */
const reason = error => error instanceof Refusal ? error.message : "launch_failed";
/** @param {unknown} error */
function directionError(error) {
  if (error instanceof Refusal) return error.message;
  if (error instanceof Error && ["forbidden", "not_found", "invalid_request", "version_conflict", "closing",
      "installation_changed", "acp_isolation_required"].includes(error.message)) {
    return error.message;
  }
  return "service_unconfirmed";
}
/** @param {unknown} value @returns {value is Agent} */
const known = value => value === "claude" || value === "codex";
/** @param {string} path */
const stat = path => lstatSync(path, { throwIfNoEntry: false });
/** @param {number} value */
const validTurns = value => Number.isInteger(value) && value >= 0 && value <= 32;
/** @param {string} value */
const validId = value => typeof value === "string" && !!value && value.isWellFormed() && !value.includes("\0");
/** @param {object} value @param {...string} names */
const exact = (value, ...names) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

/** @param {(import("./local-control.mjs").Edit|import("./local-control.mjs").Execution) & {version:string}} input
 * @param {"restricted"|"allowed"} key */
function validDirection(input, key) {
  return exact(input, "version", "session_id", "target_session_id", "expected", key) &&
    exact(input.expected, "version", key) && input.session_id !== input.target_session_id &&
    [input.version, input.expected.version, input.session_id, input.target_session_id].every(validId);
}

/** @param {string} path @param {number} [limit] */
function privateFile(path, limit = 4096) {
  const file = stat(path);
  if (file && (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) ||
               file.nlink !== 1 || file.size > limit)) throw new Refusal("invalid_configuration");
  return file;
}

/** @param {string} directory @returns {RecordFile|undefined} */
function registration(directory) {
  const path = join(directory, marker);
  if (!privateFile(path, maxRecord)) {
    if (readdirSync(directory).length) throw new Refusal("external_service");
    return;
  }
  try {
    const entry = JSON.parse(readFileSync(path, "utf8"));
    /** @param {unknown} value */
    const id = value => typeof value === "string" && /^[\da-f]{64}$/.test(value);
    const extra = entry.workspaces;
    if (entry.owner === identity(directory) && Object.keys(entry).length ===
        3 + Number(entry.starting === true) + Number(extra !== undefined) &&
        entry.bindings && typeof entry.bindings === "object" && !Array.isArray(entry.bindings) &&
        Object.keys(entry.bindings).every(key => known(key) && id(entry.bindings[key])) &&
        (extra === undefined || (extra && typeof extra === "object" && !Array.isArray(extra) &&
          Object.entries(extra).every(([key, agent]) => id(key) && known(agent) && Object.hasOwn(entry.bindings, agent)))) &&
        (Object.keys(entry.bindings).length ? id(entry.socket) : entry.socket === null)) return entry;
  } catch { /* A damaged or foreign record cannot authorize a restart. */ }
  throw new Refusal("invalid_configuration");
}

/** @param {string} path @param {RecordFile|undefined} record */
async function running(path, record) {
  const file = stat(path);
  if (!file) return false;
  if (!file.isSocket() || file.uid !== process.getuid?.() || !record) throw new Refusal("external_service");
  const observed = identity(path);
  if (!record.starting && observed !== record.socket) throw new Refusal("external_service");
  const probe = createConnection(path);
  try {
    await once(probe, "connect", { signal: AbortSignal.timeout(1000) });
    // An unfinished launch cannot vouch for a live listener.
    if (record.starting || observed !== record.socket || identity(path) !== observed) throw new Refusal("external_service");
    return true;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    // The product entry point checks the exact stale socket again before unlink.
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ECONNREFUSED" &&
        identity(path) === observed) return false;
    throw new Refusal("service_unconfirmed");
  } finally { probe.destroy(); }
}

/** @param {string} directory */
function privateDirectory(directory) {
  if (!isAbsolute(directory) || resolve(directory) !== directory ||
      !trustedParent(realpathSync.native(dirname(directory)))) throw new Refusal("private_directory_required");
  const dir = stat(directory);
  if (dir && (!dir.isDirectory() || dir.uid !== process.getuid?.() ||
              (dir.mode & 0o777) !== 0o700)) throw new Refusal("private_directory_required");
  if (stat(join(directory, "app.sock"))) throw new Refusal("external_service");
  return dir;
}

/** @param {Options} options */
async function snapshot(options) {
  const { directory } = options;
  if (!process.getuid || process.getuid() !== process.geteuid?.() ||
      Object.keys(process.env).some(key => /^(PRODUCT|HUBDEK)_/i.test(key) &&
        !(key === "HUBDEK_HOME" && process.env[key] === directory))) throw new Refusal("restricted_launch");
  const dir = privateDirectory(directory);
  const path = join(directory, socket);
  if (Buffer.byteLength(path) > 103) throw new Refusal("socket_path_too_long");
  const record = dir && registration(directory);
  if (record && !record.starting && !record.socket && readdirSync(directory).some(
    entry => entry !== marker && entry !== "local-launch.lock")) throw new Refusal("external_service");
  const live = await running(path, record);
  const { node, profiles } = installation(options);
  const rows = agents.map(agent => {
    const pinned = record?.bindings[agent];
    const available = !!profiles[agent] && (!pinned || pinned === profiles[agent].id);
    return { instance_id: agent, agent, available, enabled: !!pinned };
  });
  const missing = rows.find(row => row.enabled && !row.available);
  const error = !node ? "node_unavailable" : missing ?
    (profiles[missing.agent] ? "installation_changed" : "installation_unavailable") : undefined;
  const owner = dir ? identity(directory) : null;
  const install = digest([node?.id, ...agents.map(agent => profiles[agent]?.id)]);
  const version = digest([directory, identity(realpathSync.native(dirname(directory))), owner, record, install]);
  /** @type {Status} */
  const status = { state: live ? "running" : record?.socket ? "configured" : "empty",
    profiles: rows, version, ...(error && { error }) };
  return { status, record, owner, node, profiles, install };
}

/** @param {Status} status @param {Selection} input @returns {Agent[]} */
function validate(status, input) {
  if (!input || Object.keys(input).length !== 2 || !Object.hasOwn(input, "version") ||
      !Object.hasOwn(input, "enabled") || !Array.isArray(input.enabled) ||
      !input.enabled.length || input.enabled.length > agents.length || ![...input.enabled].every(known) ||
      new Set(input.enabled).size !== input.enabled.length) throw new Refusal("invalid_request");
  if (input.version !== status.version) throw new Refusal("version_conflict");
  if (status.state === "running") throw new Refusal("service_running");
  if (status.error) throw new Refusal(status.error);
  for (const row of status.profiles) {
    if (row.enabled && !input.enabled.includes(row.agent)) throw new Refusal("binding_required");
    if (!row.available && input.enabled.includes(row.agent)) throw new Refusal("installation_unavailable");
  }
  return agents.filter(agent => input.enabled.includes(agent));
}

/** @param {string} node @param {Options} options @param {Selection} input
 * @returns {Promise<ReturnType<typeof controller>>} */
function launch(node, options, input) {
  const child = spawn(node, [fileURLToPath(import.meta.url)], {
    cwd: import.meta.dirname, env: environment(node),
    detached: true, stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"],
  });
  const pipe = /** @type {import("node:net").Socket} */ (child.stdio[4]);
  pipe.once("error", () => pipe.destroy());
  return new Promise((resolve, reject) => {
    // The child commits its own result even if the window disappears. A lost
    // acknowledgement never authorizes killing a process or starting a fallback.
    let settled = false;
    let failure = "launch_failed";
    const timer = setTimeout(() => finish("service_unconfirmed"), 30_000);
    /** @param {string} error @param {string} [opened] */
    function finish(error, opened) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      if (opened) resolve(controller(pipe, opened));
      else { pipe.destroy(); reject(new Refusal(error)); }
    }
    child.once("error", () => finish("launch_failed"));
    child.once("exit", () => finish(failure));
    child.once("message", msg => {
      // A failed startup releases its handles and exits before we report it
      // safe to retry. Only a verified, live service should outlast the call.
      if (typeof msg === "object" && msg && "socket" in msg && typeof msg.socket === "string") finish("", msg.socket);
      else if (typeof msg === "string") failure = msg;
    });
    child.send({ options, input }, error => { if (error) finish("launch_failed"); });
  });
}

/** @param {Options} trusted */
export function createLocalLauncher(trusted) {
  const { directory, nodePath, codexAcpPath, codexPath } = trusted;
  const options = { directory, nodePath, codexAcpPath, codexPath };
  /** @type {ReturnType<typeof controller>|undefined} */
  let authority;
  /** @returns {Promise<Status>} */
  async function inspect() {
    try {
      const { status, record } = await snapshot(options);
      const denied = status.error ?? (status.state !== "running" ? "not_configured" :
        !authority?.active() || authority.socket !== record?.socket ? "missing_authority" : undefined);
      return { ...status, can_manage: !denied, ...(denied && { manage_error: denied }) };
    }
    catch (error) {
      const code = reason(error);
      return { state: code === "external_service" ? "external" : "unavailable",
        profiles: [], version: "", error: code, can_manage: false, manage_error: code };
    }
  }
  /** @param {Selection} input @returns {Promise<Status>} */
  async function apply(input) {
    try {
      const { status, node } = await snapshot(options);
      const enabled = validate(status, input);
      if (!node) throw new Refusal("node_unavailable");
      authority = await launch(node.target, { ...options, nodePath: node.target }, { version: status.version, enabled });
      const after = await inspect();
      if (after.state !== "running" || after.profiles.some(p => p.enabled !== enabled.includes(p.agent))) {
        throw new Refusal("service_unconfirmed");
      }
      return after;
    } catch (error) { return { ...await inspect(), error: reason(error) }; }
  }
  /** @returns {Promise<Status>} */
  async function start() {
    const status = await inspect();
    if (status.state === "empty") return { ...status, error: "not_configured" };
    if (status.state !== "configured") return status;
    return apply({ version: status.version, enabled: status.profiles.filter(p => p.enabled).map(p => p.agent) });
  }
  /** @param {string} version @param {()=>boolean} valid */
  async function manager(version, valid) {
    const status = await inspect();
    if (valid() !== true) throw new Refusal("restricted_launch");
    if (!status.can_manage || !authority) throw new Refusal(status.manage_error ?? "missing_authority");
    if (version !== status.version) throw new Refusal("version_conflict");
    return { status, authority };
  }

  let managing = false;
  /** @param {()=>Promise<import("./local-control.mjs").Result>} run */
  async function exclusive(run) {
    if (managing) return { error: "launch_busy" };
    managing = true;
    try { return await run(); }
    catch (error) { return { error: reason(error) }; }
    finally { managing = false; }
  }

  /** @param {{version:string,instance_id:string}} input
   * @param {{choose:()=>Promise<string|undefined>, confirm:(item:{path:string,instance_id:string})=>Promise<boolean>,
   * valid:()=>boolean}} native
   * @returns {Promise<import("./local-control.mjs").Result>} */
  async function addWorkspace(input, native) {
    return exclusive(async () => {
      if (!input || Object.keys(input).length !== 2 || !Object.hasOwn(input, "version") ||
          !Object.hasOwn(input, "instance_id") || !known(input.instance_id)) throw new Refusal("invalid_request");
      const { version, instance_id } = input;
      const { status } = await manager(version, native.valid);
      if (!status.profiles.some(p => p.instance_id === instance_id && p.enabled)) throw new Refusal("forbidden");
      const path = await native.choose();
      if (native.valid() !== true) throw new Refusal("restricted_launch");
      if (path === undefined) throw new Refusal("cancelled");
      const selected = selection(path, directory);
      const ok = await native.confirm({ path: selected.root, instance_id });
      if (native.valid() !== true) throw new Refusal("restricted_launch");
      if (ok !== true) throw new Refusal("cancelled");
      const { authority } = await manager(version, native.valid);
      const state = check(selected);
      if (state !== "ready") throw new Refusal("workspace_" + state);
      return authority.request({ action: "add_workspace", version, instance_id, selected });
    });
  }
  // Preflight the exact revision before opening the native prompt. Only the
  // inherited pipe can commit, and the host checks both revisions again.
  /** @template T
   * @param {import("./local-control.mjs").PolicyChange} change @param {T} shown @param {Native<T>} native */
  async function confirmPolicy(change, shown, native) {
    const { version, edit } = change;
    await manager(version, native.valid);
    const command = "peer_turns" in edit ? { action:"contacts" } :
      { action:"permissions", session_id:edit.session_id, target_session_id:edit.target_session_id };
    const check = await productClient(directory).call(command)
      .catch(error => { throw new Refusal(directionError(error)); });
    if (!("peer_turns" in edit) && check.management_blocked !== null) throw new Refusal("forbidden");
    const current = "peer_turns" in edit ? check.policy : "allowed" in edit ? check.execution : check;
    if (!current || Object.entries(edit.expected).some(([k,v]) => current[k] !== v)) {
      throw new Refusal("version_conflict");
    }
    if (native.valid() !== true) throw new Refusal("restricted_launch");
    const ok = await native.confirm(shown);
    if (native.valid() !== true) throw new Refusal("restricted_launch");
    if (ok !== true) throw new Refusal("cancelled");
    const { authority } = await manager(version, native.valid);
    return authority.request(change);
  }

  /** @param {import("./local-control.mjs").Edit & {version:string}} input
   * @param {Native<Omit<import("./local-control.mjs").Edit,"expected">>} native */
  async function setPeerRestriction(input, native) {
    return exclusive(async () => {
      if (!validDirection(input, "restricted")) throw new Refusal("invalid_request");
      const { version, session_id, target_session_id, restricted, expected } = input;
      if (typeof restricted !== "boolean" || expected.restricted !== !restricted) throw new Refusal("invalid_request");
      const shown = { session_id, target_session_id, restricted };
      return confirmPolicy({ action:"restrict_peer", version, edit:{ ...shown, expected:{ ...expected } } }, shown, native);
    });
  }
  /** @param {import("./local-control.mjs").Execution & {version:string}} input
   * @param {Native<Omit<import("./local-control.mjs").Execution,"expected">>} native */
  async function setPeerExecution(input, native) {
    return exclusive(async () => {
      if (!validDirection(input, "allowed")) throw new Refusal("invalid_request");
      const { version, session_id, target_session_id, allowed, expected } = input;
      if (typeof allowed !== "boolean" || expected.allowed !== !allowed) throw new Refusal("invalid_request");
      const shown = { session_id, target_session_id, allowed };
      return confirmPolicy({ action:"set_relay", version, edit:{ ...shown, expected:{ ...expected } } }, shown, native);
    });
  }
  /** @param {import("./local-control.mjs").Turns & {version:string}} input
   * @param {Native<{peer_turns:number}>} native */
  async function setPeerTurns(input, native) {
    return exclusive(async () => {
      if (!exact(input, "version", "expected", "peer_turns") || !exact(input.expected, "version", "peer_turns") ||
          !validId(input.version) || !validId(input.expected.version) ||
          !validTurns(input.peer_turns) || !validTurns(input.expected.peer_turns) || input.peer_turns === input.expected.peer_turns) {
        throw new Refusal("invalid_request");
      }
      const { version, peer_turns, expected } = input;
      // For a positive limit the native prompt must also confirm ACP isolation
      // for both new and resumed sessions under this launch configuration.
      return confirmPolicy({ action:"set_relay", version, edit:{ peer_turns, expected:{ ...expected } } },
        { peer_turns }, native);
    });
  }
  return { inspect, apply, start, addWorkspace, setPeerRestriction, setPeerExecution, setPeerTurns };
}

/** @param {string} path @param {string} directory */
function selection(path, directory) {
  try {
    if (typeof path === "string" && isAbsolute(path) && resolve(path) === path) {
      const value = identify(path);
      if (allowed(value, realpathSync.native(directory)) && value.root.isWellFormed() &&
          !/[\p{Cc}\p{Bidi_Control}]/u.test(value.root)) return value;
    }
  } catch { /* Do not disclose rejected paths to the renderer. */ }
  throw new Refusal("invalid_workspace");
}

/** @param {string} path @param {RecordFile} record */
function publish(path, record) {
  const temp = path + "." + randomUUID();
  const data = JSON.stringify(record);
  if (Buffer.byteLength(data) > maxRecord) throw new Refusal("invalid_configuration");
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
  renameSync(temp, path);
}

/** @param {string} directory @param {Awaited<ReturnType<typeof snapshot>>} before */
function claim(directory, before) {
  try {
    if (!before.owner) mkdirSync(directory, { mode: 0o700 });
    const owner = before.owner ?? identity(directory);
    if (identity(directory) !== owner) throw new Refusal("version_conflict");
    const prior = before.record ?? { owner, bindings: {}, socket: null };
    if (!before.record) {
      if (readdirSync(directory).length) throw new Refusal("version_conflict");
      // A provisional claim can never authorize startup, even after a crash.
      // Do not leave a valid empty registration in a competing deployment.
      const path = join(directory, marker);
      const nonce = JSON.stringify({ pending: randomUUID() });
      writeFileSync(path, nonce, { flag: "wx", mode: 0o600, flush: true });
      const entries = readdirSync(directory);
      const ours = identity(directory) === owner && privateFile(path) && readFileSync(path, "utf8") === nonce;
      if (!ours || entries.length !== 1 || entries[0] !== marker) {
        if (ours) unlinkSync(path);
        throw new Refusal("version_conflict");
      }
      publish(path, prior);
    }
    return { owner, prior };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST") throw new Refusal("version_conflict");
    throw error;
  }
}

/** @param {Options} options @param {RecordFile} initial
 * @param {Awaited<ReturnType<typeof import("./server.ts").serveProduct>>} host
 * @param {Parameters<import("./permissions.ts").ManageRestrictions>[0]|undefined} restrict
 * @param {SetRelay} relay */
function manage(options, initial, host, restrict, relay) {
  const { directory } = options;
  const file = join(directory, marker);
  let record = initial, active = true;
  function verify() {
    if (!active || identity(directory) !== record.owner || stat(join(directory, "app.sock")) ||
        identity(join(directory, socket)) !== record.socket || digest(registration(directory)) !== digest(record)) {
      throw new Refusal("version_conflict");
    }
  }
  const disconnect = listen(async change => {
    try {
      const { status } = await snapshot(options);
      verify();
      if (status.error) throw new Refusal(status.error);
      if (status.state !== "running" || change.version !== status.version) throw new Refusal("version_conflict");
      if (change.action === "restrict_peer" || change.action === "set_relay") {
        try {
          // Only this inherited channel carries edits after native confirmation.
          if (change.action === "set_relay") return relay(change.edit, true);
          if (!restrict) throw new Refusal("forbidden");
          return restrict(change.edit);
        } catch (error) { return { error: directionError(error) }; }
      }
      if (change.action !== "add_workspace") throw new Refusal("invalid_request");
      const { instance_id, selected } = change;
      if (!host.addWorkspace || !Object.hasOwn(record.bindings, instance_id)) throw new Refusal("forbidden");
      const workspace_id = host.addWorkspace(instance_id, selected, id => {
        const next = { ...record, workspaces: { ...record.workspaces, [id]: instance_id } };
        // Reserve space for the startup marker and the remaining program binding.
        if (Buffer.byteLength(JSON.stringify(next)) > maxRecord - 256) throw new Refusal("invalid_configuration");
        return () => {
          verify();
          publish(file, next);
          record = next;
        };
      });
      try {
        const { workspaces } = await productClient(directory).call({ action: "workspaces", instance_id });
        verify();
        const item = workspaces.find(/** @param {{workspace_id:string}} w */ w => w.workspace_id === workspace_id);
        if (item?.status === "ready") return { workspace_id };
      } catch { /* The registration may already be durable. Re-read the list before retrying. */ }
      throw new Refusal("service_unconfirmed");
    } catch (error) {
      if (error instanceof Error && ["workspace_changed", "workspace_unavailable", "invalid_workspace",
          "session_uncertain", "forbidden", "invalid_request", "version_conflict"].includes(error.message)) return { error: error.message };
      return { error: reason(error) };
    }
  });
  return () => { active = false; disconnect(); };
}

// The detached Node host owns activation. Electron never opens a database and
// window lifetime cannot interrupt the commit or the running product.
/** @param {Options} options @param {Selection} input */
async function activate(options, input) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 16)) throw new Refusal("node_unavailable");
  process.umask(0o077);
  const { DatabaseSync } = await import("node:sqlite");
  const { serveProduct } = await import("./server.ts");
  const before = await snapshot(options);
  const enabled = validate(before.status, input);
  const { directory } = options;
  const file = join(directory, marker);
  const lock = join(directory, "local-launch.lock");
  const { owner, prior } = claim(directory, before);
  privateFile(lock);
  // This empty file carries only an OS-backed writer lock. Process death
  // releases it. The JSON registration is the sole configuration source.
  const guard = new DatabaseSync(lock);
  /** @type {Awaited<ReturnType<typeof serveProduct>>|undefined} */
  let close;
  const starting = { ...prior, starting: /** @type {const} */ (true) };
  let published = false;
  try {
    try { guard.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE"); }
    catch { throw new Refusal("launch_busy"); }
    const current = await snapshot(options);
    if (current.status.state === "running" || current.owner !== owner ||
        digest(current.record) !== digest(prior) || current.install !== before.install) {
      throw new Refusal("version_conflict");
    }
    /** @param {ReturnType<typeof installation>} installed */
    function configuration({ node, profiles }) {
      if (!node) throw new Refusal("node_unavailable");
      const fixed = environment(node.target);
      if (Object.entries(fixed).some(([key, value]) => process.env[key] !== value)) throw new Refusal("restricted_launch");
      const instances = Object.fromEntries(enabled.map(agent => {
        const profile = profiles[agent];
        if (!profile) throw new Refusal("installation_unavailable");
        return [agent, profile.config];
      }));
      const bindings = Object.fromEntries(enabled.map(agent => [agent, profiles[agent]?.id]));
      // A trusted wrapper may be distinct from the running Node executable.
      const runtime = node.target === process.execPath ? node : installation({ ...options, nodePath:process.execPath }).node;
      if (!runtime) throw new Refusal("node_unavailable");
      const binding = digest(["local-launch/v2", owner, node.id, runtime.id, process.versions.node, fixed, bindings, instances]);
      return { instances, bindings, binding };
    }
    const { instances, bindings, binding } = configuration(current);
    if (instances.codex && current.profiles.codex) instances.codex = codexLaunch(current.profiles.codex.config);
    // The service outlives the desktop. Resolve the enabled programs afresh
    // without starting them, trusting PATH, or consulting an Agent workspace.
    function checkBinding() {
      try {
        return !!privateDirectory(directory) && identity(directory) === owner &&
          configuration(installation(options)).binding === binding;
      } catch { return false; }
    }
    // Keep the previous bindings until the product has reported its actual profiles.
    // During startup a crash may leave a socket whose identity is not registered yet.
    publish(file, starting);
    published = true;
    /** @type {Parameters<import("./permissions.ts").ManageRestrictions>[0]|undefined} */
    let restrict;
    /** @type {SetRelay|undefined} */
    let relay;
    close = await serveProduct({ directory, instances, manageRestrictions(set) { restrict = set; },
      relayManagement:{ binding, checkBinding, manage(set) { relay = set; } } }, prior.workspaces ?? {});
    const path = join(directory, socket);
    const opened = identity(path);
    const { policy, profiles } = await productClient(directory).call({ action: "contacts" });
    if (!relay || !validTurns(policy?.peer_turns) || !validId(policy.version) ||
        policy.mode !== (policy.peer_turns ? "collaboration" : "direct") || profiles.length !== enabled.length ||
        !enabled.every(agent => profiles.some(/** @param {{agent:string,instance_id:string}} p */
          p => p.agent === agent && p.instance_id === agent))) throw new Refusal("service_unconfirmed");
    const record = { owner, bindings, socket: opened, ...(prior.workspaces && { workspaces: prior.workspaces }) };
    if (!checkBinding() || identity(path) !== opened || digest(registration(directory)) !== digest(starting)) {
      throw new Refusal("version_conflict");
    }
    const disconnect = manage(options, record, close, restrict, relay);
    publish(file, record);
    const stop = () => { disconnect(); void close?.().catch(() => { process.exitCode = 1; }); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    return { socket: opened };
  } catch (error) {
    await close?.();
    // A first launch may already have initialized product files. Its pending
    // registration proves ownership without granting any active profile.
    if (published && prior.socket && identity(directory) === owner && digest(registration(directory)) === digest(starting)) {
      publish(file, prior);
    }
    throw error;
  } finally { guard.close(); }
}

if (import.meta.main && process.send) {
  process.once("message", async message => {
    const { options, input } = /** @type {{options:Options,input:Selection}} */ (message);
    let result;
    try { result = await activate(options, input); }
    catch (failure) { result = reason(failure); process.exitCode = 1; }
    if (process.connected) process.send?.(result, () => { if (process.connected) process.disconnect?.(); });
  });
}
