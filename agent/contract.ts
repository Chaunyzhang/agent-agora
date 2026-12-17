export type Binding = Readonly<{
  session_id: string;
  instance_id: string;
  agent: string;
  adapter: string;
  cwd: string;
}>;
export type Session = Binding & { readonly external_ref: string | null };

export type Run = Readonly<{
  session_id: string;
  run_id: string;
  input: string;
  attachments?: readonly { name: string; uri: string }[];
  source_id?: string;
}>;

export type Update =
  | { type: "output"; mode: "append" | "replace"; text: string }
  | { type: "activity"; activity: "tool" | "permission" | "usage" };

export type Outcome =
  | { status: "completed" | "cancelled" }
  | { status: "failed" | "unknown"; code:
      "unsupported" | "command_as_text" | "unavailable" | "authentication_required" | "resume_unavailable" | "session_mismatch" |
      "command_not_found" | "permission_denied" | "protocol_mismatch" | "process_exited" | "sdk_missing" |
      "provider_error" | "limit" | "refused" | "disconnected" | "timeout" | "cancel_unconfirmed" | "control_unconfirmed" | "cleanup_unconfirmed" };

type Correlation = Pick<Run, "session_id" | "run_id">;
export type Finished = Correlation & Outcome & { type: "finished"; text: string };
export type RunEvent = (Correlation & Update) | Finished;

// Diagnostics have no access to the prompt, output, native reference or tool arguments.
export type AgentObservation = Readonly<{
  at: string;
  operation: "agent.connected" | "agent.connect_failed" | "agent.disconnected" | "agent.run" | "agent.control" |
    "agent.recovery_confirmed";
  sessionId?: string;
  runId?: string;
  status?: "running" | Outcome["status"];
  error?: string;
}>;
export type Permission = { tool: string; input: unknown };
export type Hooks = {
  timeoutMs?: number; // Execution budget, independent of the prompt and its idempotency key.
  onEvent?(event: RunEvent): void;
  approve?(request: Correlation & Permission, signal: AbortSignal): Promise<boolean>;
};

export type Context = {
  session: Session;
  run: Run;
  cancel: AbortSignal;  // Request a confirmed stop.
  dispose: AbortSignal; // Release local resources even without a receipt.
  bind(externalRef: string): void;
  emit(update: Update): void;
  approve(request: Permission): Promise<boolean>;
};

// Controls are explicit calls on one connected session, never parsed from a Run.
export type Control = Readonly<{ run_id: string; session_id: string; action: string; value?: string }>;
export type Action = Readonly<{ name: string; values?: readonly string[]; current?: string }>;
export type Execute = (context: Context) => Promise<Outcome>;

export interface Connection {
  readonly ended: AbortSignal;
  readonly resume: boolean;
  readonly actions: readonly Action[];
  // Some providers assign a native reference only after the first input.
  start(): Promise<string | null>;
  execute: Execute;
  control?(action: Control): Promise<Outcome>;
  // Only return "stopped" with evidence the session's execution can no longer continue.
  // A closed transport alone says nothing about a remote turn or its side effects.
  close(): Promise<void | "stopped">;
}

export type Adapter = {
  readonly agent: string;
  readonly adapter: string;
  readonly capabilities: {
    preview?: boolean;
    resume?: boolean | "negotiated";
    cancel?: boolean;
    permission?: boolean;
    attachments?: boolean;
  };
} & (
  | { connect(session: Session): Connection; execute?: never }
  | { execute: Execute; connect?: never }
);
