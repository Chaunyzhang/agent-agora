import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Application } from "../application/host.ts";
import type { SessionValidation } from "../agent/runtime.ts";
import { key, type Creation, type ProductStore, type WorkspaceRoot } from "./store.ts";
import { allowed, check, identify } from "./workspace-root.mjs";

export const workspaceId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const text = z.string().min(1).refine(s => s.isWellFormed() && !s.includes("\0"));
const catalogEntry = z.strictObject({
  workspace_id: workspaceId,
  name: text.max(128), path: text, profiles: z.array(text).min(1),
});
export type WorkspaceEntry = z.infer<typeof catalogEntry>;
type Request = Pick<Creation, "title" | "instance_id" | "request_id"> & { workspace_id?: string };
type Status = "ready" | "unavailable" | "changed" | "revoked" | "unverified" | "pending" | "reconnect_required";

// A host registration names a specific profile and an existing immutable pin.
// A missing pin must never be reconstructed from whatever is at the path today.
function managedId(profile: string, value: WorkspaceRoot) {
  return createHash("sha256").update(JSON.stringify([profile, value.location, value.root, value.identity])).digest("hex");
}

// L1 stores the resolved cwd, even for sessions without a creation receipt.
// A redirected path is detectable. A replacement at the same path is not.
function checkUnverified(cwd: string | undefined): Status {
  if (!cwd) return "unavailable";
  try {
    return realpathSync(cwd) === cwd && lstatSync(cwd).isDirectory() ? "unverified" : "changed";
  } catch { return "unavailable"; }
}

function requireReady(status: Status) {
  if (status !== "ready") throw new Error("workspace_" + status);
}

// Only the trusted host supplies paths. The inventory grants selection, never tool permissions.
export function localWorkspaces(store: ProductStore, options: {
  directory: string; instances: object; workspaces?: Record<string,string>; workspaceCatalog?: WorkspaceEntry[];
}, enrollments?: Record<string, string>) {
  const data = realpathSync.native(options.directory);
  const parent = join(data, "workspaces");
  const defaults = new Map<string,string>();
  const catalog = new Map<string,WorkspaceEntry>();
  const registered = new Map<string,WorkspaceRoot>();
  const validProfile = (id: string) => Object.hasOwn(options.instances, id);
  const config = z.record(text,text).safeParse(options.workspaces === undefined ? {} : options.workspaces);
  const entries = z.array(catalogEntry).safeParse(options.workspaceCatalog === undefined ? [] : options.workspaceCatalog);
  if (!config.success || !entries.success) throw new Error("invalid_workspace");

  function register(id: string, location: string) {
    if (!isAbsolute(location)) throw new Error("invalid_workspace");
    let value = store.workspaceRoot(id);
    // A previously registered location can go offline or be replaced. Validate
    // the pinned root, never adopt the replacement or break unrelated sessions.
    if (!value) {
      try { value = identify(location); }
      catch { throw new Error("invalid_workspace"); }
    }
    if (!allowed(value, data)) throw new Error("invalid_workspace");
    registered.set(id, value);
  }
  for (const [profile, path] of Object.entries(config.data)) {
    if (!validProfile(profile)) throw new Error("invalid_workspace");
    const id = key("default", path);
    defaults.set(profile,id);
    register(id,path);
  }
  for (const entry of entries.data) {
    const id = entry.workspace_id;
    if (id === "private" || catalog.has(id) || !entry.profiles.every(validProfile)) throw new Error("invalid_workspace");
    register(id,entry.path);
    catalog.set(id,entry);
  }
  for (const [id, root] of registered) if (!store.workspaceRoot(id)) store.registerRoot(id, root);

  function managedEntry(id: string, profile: string, value: WorkspaceRoot) {
    if (catalog.has(id)) throw new Error("invalid_workspace");
    if (!validProfile(profile) || !allowed(value, data)) return;
    const label = Array.from(basename(value.root)).slice(0, 56).join("");
    const duplicate = [...catalog.values()].some(e => e.profiles.includes(profile) && e.name === label);
    return { workspace_id: id, profiles: [profile], path: value.location,
      name: duplicate ? label + " · " + id.slice(0, 8) : label };
  }
  const damaged = new Set<string>();
  for (const [id, profile] of Object.entries(enrollments ?? {})) {
    const value = store.workspaceRoot(id);
    // Preserve unavailable references for explicit recovery. They must not
    // authorize creation, reactivate on selection or prevent unrelated work.
    const entry = value && id === managedId(profile, value) && managedEntry(id, profile, value);
    if (!entry) { damaged.add(id); continue; }
    catalog.set(id, entry);
    registered.set(id, value);
  }

  function list(profile: string) {
    const root = defaults.get(profile);
    return {
      default_workspace: root ? { source: "default", status: check(registered.get(root)!) } :
        { source: "private", status: "ready" },
      workspaces: [...catalog.values()].filter(entry => entry.profiles.includes(profile))
        .map(({ workspace_id, name }) => ({ workspace_id, name, status: availability(workspace_id) })),
    };
  }

  function availability(id: string, value = registered.get(id)): Status {
    const entry = catalog.get(id);
    if (!value || (entry && entry.path !== value.location)) return "changed";
    return check(value);
  }

  function expected(row: Creation) {
    if (row.workspace_id !== "private") return store.workspaceRoot(row.workspace_id);
    if (!row.private_identity) return;
    const root = join(parent, row.session_id);
    return { root, location: root, identity: row.private_identity };
  }
  function source(row: Creation) {
    return row.workspace_id === "private" ? "private" : row.selection ? "catalog" : "default";
  }
  function status(row: Creation, value: WorkspaceRoot | undefined): Status {
    if (source(row) === "catalog" && !catalog.get(row.workspace_id)?.profiles.includes(row.instance_id)) return "revoked";
    return value ? availability(row.workspace_id,value) : "changed";
  }
  function allocate(id: string) {
    try {
      if (!lstatSync(parent, { throwIfNoEntry:false })) mkdirSync(parent, {mode:0o700});
      if (!lstatSync(parent).isDirectory() || realpathSync.native(parent) !== parent) throw new Error("unsafe_parent");
      const path = join(parent, id);
      // Never take ownership of an existing directory, even after a crash before identification.
      mkdirSync(path, {mode:0o700});
      const actual = identify(path);
      if (actual.root !== path) throw new Error("unsafe_directory");
      store.identifyPrivate(id,actual.identity);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(code && code !== "EEXIST" ? "workspace_unavailable" : "workspace_changed");
    }
  }

  // Restore happens before the host is available. Both callers evaluate the
  // actual binding against the same receipt, without calling into the host.
  const unsafeConnections = new Set<string>();
  function binding(id: string, live: {instance_id:string; cwd?:string}, required: boolean) {
    const row = store.creation(id);
    const value = row && expected(row);
    const matches = required && live.instance_id === row?.instance_id && live.cwd === value?.root;
    return {row, value, matches, cwd:live.cwd, required};
  }
  function evaluate(id: string, item: ReturnType<typeof binding>): Status {
    const {row, value, matches, cwd, required} = item;
    const state = !row ? (required ? "changed" : checkUnverified(cwd))
      : !row.confirmed ? "pending" : matches ? status(row,value) : "changed";
    return usable(state) && unsafeConnections.has(id) ? "reconnect_required" : state;
  }
  function usable(state: Status) { return state === "ready" || state === "unverified"; }
  const validation: SessionValidation = {
    requiredOnOpen: id => !!store.creation(id),
    validate: (live, required) => usable(evaluate(live.session_id, binding(live.session_id, live, required))),
  };

  function attach(app: Application) {
    const current = (id: string) => app.status(id, { includeCwd:true });
    function addWorkspace(profile: string, value: WorkspaceRoot, prepare: (id: string) => () => void) {
      if (!enrollments || !validProfile(profile)) throw new Error("forbidden");
      requireReady(check(value));
      const id = managedId(profile, value);
      if (damaged.has(id)) throw new Error("workspace_changed");
      for (const row of app.list()) {
        if (!damaged.size && row.state !== "unknown") continue;
        const receipt = store.creation(row.session_id);
        const same = current(row.session_id).cwd === value.root;
        if (same && receipt && damaged.has(receipt.workspace_id)) throw new Error("workspace_changed");
        if (row.state === "unknown" && (same || (receipt && expected(receipt)?.identity === value.identity))) {
          throw new Error("session_uncertain");
        }
      }
      for (const [other, pinned] of registered) {
        if (pinned.location !== value.location && pinned.root !== value.root) continue;
        if (pinned.root !== value.root || pinned.identity !== value.identity) throw new Error("workspace_changed");
        if (catalog.get(other)?.profiles.includes(profile)) {
          requireReady(availability(other));
          return other;
        }
      }
      const entry = managedEntry(id, profile, value);
      if (!entry) throw new Error("invalid_workspace");
      const publish = prepare(id);
      // The pin alone grants no access. A retry after interruption may find it
      // on disk, but only an explicit host commit can add it to the catalog.
      const prior = store.workspaceRoot(id);
      if (prior && managedId(profile, prior) !== id) throw new Error("workspace_changed");
      if (!prior) store.registerRoot(id, value);
      requireReady(check(value));
      publish();
      registered.set(id, value);
      catalog.set(id, entry);
      return id;
    }
    const bindings = new Map<string,ReturnType<typeof binding>>();
    function inspect(id: string) {
      if (!bindings.has(id)) bindings.set(id,binding(id,current(id),app.requiresValidation(id)));
      const item = bindings.get(id)!;
      const {row} = item;
      const entry = row && catalog.get(row.workspace_id);
      return {source:row ? source(row) : "unverified", status:evaluate(id,item),
        ...(entry && row && entry.profiles.includes(row.instance_id) &&
          {workspace_id:entry.workspace_id,name:entry.name})};
    }
    function details(id: string, visible: Iterable<string>) {
      const info = inspect(id);
      const sessions = [id];
      if (info.status === "ready" && info.source !== "private") {
        const identity = bindings.get(id)?.value?.identity;
        for (const other of visible) {
          if (other !== id && inspect(other).status === "ready" &&
              bindings.get(other)?.value?.identity === identity) sessions.push(other);
        }
      }
      return { ...info, session_ids: sessions };
    }
    function blocked(id: string) {
      const { status } = inspect(id);
      return usable(status) ? null : "workspace_" + status;
    }
    function guard(id: string) {
      const code = blocked(id);
      if (code) throw new Error(code);
    }
    function readable(id: string, profile: string, cwd: string | undefined) {
      const root = registered.get(defaults.get(profile) ?? "");
      const receipt = store.creation(id);
      if (root && cwd === root.root && (!receipt || source(receipt) === "default") &&
          check(root) === "ready" && !blocked(id)) return cwd;
    }

    const pending = new Map<string, Promise<void>>();
    async function create(id: string, request: Request, exists: boolean) {
      const { request_id, instance_id, title } = request;
      const selection = request.workspace_id ?? null;
      let row = store.creation(id);
      if (row) {
        if (row.request_id !== request_id || row.instance_id !== instance_id || row.title !== title ||
            row.selection !== selection) throw new Error("id_conflict");
        const active = pending.get(id);
        if (active) { await active; return false; }
        if (row.confirmed) {
          if (!exists) throw new Error("session_missing");
          return false;
        }
      } else if (exists) {
        // No receipt means the original selection cannot be reconstructed from today's defaults.
        const old = current(id);
        if (selection !== null || old.instance_id !== instance_id || (old.title && old.title !== title)) {
          throw new Error("id_conflict");
        }
        if (!old.title) {
          const root = registered.get(defaults.get(instance_id) ?? "");
          const profile = app.describe(instance_id);
          if (old.cwd !== (root?.root ?? join(parent,id)) || old.agent !== profile.agent ||
              old.adapter !== profile.adapter) throw new Error("session_conflict");
          await app.configure(id,{title});
        }
        return false;
      } else {
        const workspace_id = selection ?? defaults.get(instance_id) ?? "private";
        if (selection && selection !== "private" && !catalog.get(selection)?.profiles.includes(instance_id)) {
          throw new Error("forbidden");
        }
        if (workspace_id !== "private") requireReady(availability(workspace_id));
        store.planCreation({ session_id:id, request_id, title, instance_id, selection, workspace_id });
        row = store.creation(id)!;
      }
      if (row.workspace_id === "private" && !row.private_identity && !exists) {
        allocate(id);
        row = store.creation(id)!;
      }
      const value = expected(row);
      requireReady(status(row,value));
      if (!value) throw new Error("workspace_changed");
      if (!exists) app.open(id,instance_id,value.root);
      const opened = current(id);
      if (!app.requiresValidation(id) || opened.cwd !== value.root || opened.instance_id !== instance_id ||
          (opened.title && opened.title !== title)) {
        throw new Error("session_conflict");
      }
      const finish = (opened.title ? Promise.resolve() : app.configure(id,{title}))
        .then(() => store.confirmCreation(id)).finally(() => pending.delete(id));
      pending.set(id,finish);
      await finish;
      bindings.delete(id);
      return true;
    }

    // Cover all product callers, including wake, queued work and collaboration. L1 may
    // have restored connections before attach(), and has its own independent entry points.
    const managed: Application = {
      ...app,
      async start(id) { guard(id); return app.start(id); },
      async stop(id) {
        const result = await app.stop(id);
        unsafeConnections.delete(id);
        return result;
      },
      async run(id, ...args) { guard(id); return app.run(id,...args); },
      async control(op) {
        const error = blocked(op.session_id);
        if (error) {
          // Existing runs still go through L1 for permission and exact input checks.
          try { app.inspect(op.session_id,op.run_id); } catch { throw new Error(error); }
        }
        return app.control(op);
      },
      async configure(id, patch) {
        if (patch.join_communication || patch.auto_start) guard(id);
        return app.configure(id,patch);
      },
    };
    async function checkRestored(permitted: (id:string) => boolean) {
      for (const row of app.list()) {
        const id = row.session_id;
        if (!row.auto_start || !row.connected || !permitted(id) || !blocked(id)) continue;
        // L1 already started this connection. Never reuse it after the path is restored.
        unsafeConnections.add(id);
        if (row.state === "idle") {
          try { await managed.stop(id); } catch { /* Keep it blocked until a confirmed stop. */ }
        }
      }
    }
    return { app:managed, blocked, readable, details, create, checkRestored, addWorkspace };
  }
  return { attach, list, defaults, validation };
}
