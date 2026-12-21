import { isModelError, type Logger } from "@capybara-hq/plugin-sdk";

const reasons = {
  child_exception: "model_error",
  decode: "invalid_record",
  sequence: "invalid_sequence",
  dispatch: "dispatch_failed",
  deadline: "deadline_exceeded",
} as const;

/** One host-owned diagnostic per invocation. Never copy error text or record fields. */
export interface ModelDiagnostic {
  log: Pick<Logger, "warn"> | undefined;
  plugin: string;
  orgId: string | undefined;
  operation: "chat" | "list" | "image" | "embed";
  stage?: keyof typeof reasons | undefined;
}

export function noteModelFailure(d: ModelDiagnostic | undefined, error: unknown) {
  if (!d?.log || !isModelError(error) || error.kind === "aborted") return;
  const stage = d.stage ?? (error.kind === "timeout" ? "deadline" : "dispatch");
  d.log.warn("Isolated model call failed", {
    plugin: d.plugin,
    orgId: d.orgId ?? null,
    operation: d.operation,
    stage,
    reason: reasons[stage],
    kind: error.kind,
  });
}
