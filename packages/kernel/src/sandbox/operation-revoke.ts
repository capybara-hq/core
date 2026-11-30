import type { SandboxExecutionRef, SandboxStopResult } from "@capybara-hq/plugin-sdk";

export const OPERATION_REVOKE = "sandbox-operation-revoke";

/** After eight unconfirmed managed stop deliveries, only a manual replay or new proof settles it. */
export const MANAGED_REVOKE_ATTEMPTS = 8;

/** Provider evidence from the fenced cancellation of a suspended instance, before it resumes. */
export type ResumeStopProof = {
  deviceId: string;
  provider: string;
  instanceGeneration: string;
} & (
  | { ref: null; result: { outcome: "tombstone" } }
  | {
      ref: SandboxExecutionRef;
      result: Extract<SandboxStopResult, { outcome: "stopped" | "already-exited" }>;
    }
);
