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

export type ToolActivity = {
  id: string; // Opaque, scoped to one execution. Never the provider's tool call ID.
  name?: string;
  status: "started" | "updated" | "completed" | "failed";
};

// The adapter's choice for one opaque tool call. Only the provider can report the turn result.
export type PermissionDecision = {
  id: string;
  selection: "allow_once" | "decline" | "cancel" | "reject_once" | "unknown";
};

export type Update =
  | { type: "output"; mode: "append" | "replace"; text: string }
  | { type: "activity"; activity: "tool"; tool?: ToolActivity }
  | { type: "activity"; activity: "permission"; decision?: PermissionDecision }
  | { type: "activity"; activity: "usage" | "notice" };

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
export type Permission = { tool: string; input: unknown; tool_call_id?: string };
// Only "unavailable" guarantees no input was submitted. Never retry an unknown delivery automatically.
export type InputResult = "accepted" | "unavailable" | "unknown";
export type SubmitInput = (text: string) => Promise<InputResult>;
export type Hooks = {
  timeoutMs?: number; // Execution budget, independent of the prompt and its idempotency key.
  onEvent?(event: RunEvent): void;
  onInputReady?(target: Correlation, submit: SubmitInput): void;
  approve?(request: Correlation & Permission, signal: AbortSignal): Promise<boolean>;
};

export type Context = {
  session: Session;
  run: Run;
  cancel: AbortSignal;  // Request a confirmed stop.
  dispose: AbortSignal; // Release local resources even without a receipt.
  bind(externalRef: string): void;
  emit(update: Update): void;
  // Offer only literal text to this execution. The adapter must never start a new turn or run a command.
  offerInput?(submit: SubmitInput): void;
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
