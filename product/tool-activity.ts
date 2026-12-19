import { randomUUID } from "node:crypto";
import type { Hooks, PermissionDecision, Run, Update } from "../agent/contract.ts";
import { directActions, type InvocationEvent } from "../interaction/invoke.ts";
import { presence } from "../interaction/actions/presence.ts";
import { slug } from "../naming.ts";

type Execution = Pick<Run,"session_id" | "run_id">;
type Tool = {
  id: string; name?: string; status: "approval_only" | "started" | "updated" | "completed" | "failed";
  approval?: "allowed" | "denied";
  selection?: PermissionDecision["selection"];
};
type Action = Pick<InvocationEvent,"stage" | "status" | "error"> & {
  id: string; name: string; attempt_id?: string;
};
export type ToolRun = Execution & {
  output: boolean | null; tools: Tool[]; actions: Action[];
  unidentified: boolean; truncated: boolean; finished: boolean;
};
const names = new Set<string>([...directActions.map(a=>a.id),presence.id,"search_tools","call_tool"]);
const selections = new Set<PermissionDecision["selection"]>(["allow_once","decline","cancel","reject_once","unknown"]);
const limit = 64;

// The adapter and the action dispatcher have independent identifiers.
// Only the latter can be joined to a delivery attempt. Never join by name or time.
export function observeTools(execution: Execution, save: (row: ToolRun) => void) {
  const row: ToolRun = { session_id: execution.session_id, run_id: execution.run_id, tools:[], actions:[], output:null,
    unidentified:false, truncated:false, finished:false };
  const matches = (e: Execution) => e.session_id === row.session_id && e.run_id === row.run_id;
  function note(change: () => boolean) {
    if (row.finished) return;
    try { if (change()) save(row); } catch { /* Observation cannot decide an action. */ }
  }
  function flag(key: "truncated" | "unidentified") {
    if (row[key]) return false;
    row[key] = true;
    return true;
  }
  function tool({ id, name, status, approval, selection }: Tool) {
    const item = row.tools.find(t => t.id === id);
    const label = name && names.has(name) ? name : undefined;
    if (!item) {
      if (row.tools.length >= limit) return flag("truncated");
      row.tools.push({ id, name:label, status, approval, ...(selection && { selection }) });
      return true;
    }
    const next = status === "approval_only" || item.status === "completed" || item.status === "failed"
      ? item.status : status;
    // One tool can prompt more than once. There is no per-prompt ID to resolve conflicting selections.
    const choice = item.selection && selection && item.selection !== selection ? "unknown" : item.selection ?? selection;
    if (item.status === next && item.selection === choice && (item.approval || !approval) && (item.name || !label)) return false;
    item.status = next;
    item.name ??= label;
    item.approval ??= approval;
    if (choice) item.selection = choice;
    return true;
  }
  function update(event: Update) {
    if (event.type !== "activity") return;
    if (event.activity === "permission") {
      const decision = event.decision;
      if (!decision) return;
      return note(() => {
        const { id, selection } = decision;
        return typeof id === "string" && id.length > 0 && selections.has(selection)
          && tool({ id, status:"approval_only", selection });
      });
    }
    if (event.activity !== "tool") return;
    const detail = event.tool;
    note(() => detail ? tool({ id:detail.id, name:detail.name, status:detail.status }) : flag("unidentified"));
  }
  function hooks(base: Hooks): Hooks {
    return { ...base,
      onEvent(event) {
        if (matches(event) && event.type === "activity") update(event);
        return base.onEvent?.(event);
      },
      async approve(request,signal) {
        let allowed = false;
        try {
          allowed = await base.approve?.(request,signal) === true;
          return allowed;
        } finally {
          if (matches(request)) note(() => {
            const input = request.input as {server?:unknown;tool?:unknown} | null;
            const name = input?.server === slug && typeof input.tool === "string" &&
              request.tool === slug + ": " + input.tool ? input.tool : undefined;
            return tool({ id:request.tool_call_id ?? randomUUID(), name, status:"approval_only",
              approval:allowed ? "allowed" : "denied" });
          });
        }
      },
    };
  }
  function invocation(event: InvocationEvent) {
    note(() => {
      if (event.session_id !== row.session_id) return false;
      const id = event.invocation_id;
      const item = row.actions.find(a=>a.id === id);
      if (event.status === "started") {
        if (item) return false;
        if (row.actions.length >= limit) return flag("truncated");
        row.actions.push({ id, name:event.action, status:event.status, stage:event.stage });
      } else {
        // A delayed end event cannot be attributed to a subsequent use of the session.
        if (!item || item.status !== "started" || item.name !== event.action) return false;
        Object.assign(item, { status:event.status, stage:event.stage, error:event.error });
      }
      return true;
    });
  }
  return { hooks, invocation,
    link(id: string, attempt: string) {
      note(() => {
        const item = row.actions.find(a=>a.id === id);
        if (!item || item.attempt_id) return false;
        item.attempt_id = attempt;
        return true;
      });
    },
    finish(output: boolean | null) {
      note(() => {
        row.output = output;
        row.finished = true;
        return true;
      });
    },
  };
}
