import type { ExecActor } from "@capybara-hq/plugin-sdk";
import type { DeviceCallAuthority } from "./device-call-authority.js";
/**
 * Who uses the sandbox in {@link SandboxService.withOperations} and the service's other use
 * entries (trusted preparation, the run start's kernel read).
 */
export interface SandboxUseContext {
  orgId: string;
  deviceId: string;
  /** The agent conversation using it (a sub-agent's own for a child): what it last saw is tracked. */
  holderConversationId: string;
  /** Passed with every `exec` (audit and attribution). */
  actor: ExecActor;
  /**
   * Whom the provider calls of this use act for, minted where the use starts: an acting account
   * only at a request-borne entry (a run's tool call, the owner's own route), the worker for every
   * kernel job, or a narrow owner entry. Never derived from {@link actor}: a job's use names the
   * owner as its actor for attribution and still acts as the worker. None: a bound isolated
   * provider refuses every call of the use (a missing principal is refused, never defaulted).
   */
  authority?: DeviceCallAuthority | undefined;
  /**
   * A use that tells the model nothing (the run-start read of a bound project): it does not mark
   * the holder as having seen the instance, so the holder's next ordinary use still learns that
   * the instance started, restarted or had its files reset ({@link SandboxUseInfo}); what this use
   * itself caused (a creation, a rebuild) is kept for that next use.
   */
  silent?: true;
}
