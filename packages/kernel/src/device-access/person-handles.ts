import type { DevicePersonHandle } from "@capybara-hq/plugin-sdk";
import type { DeviceCallAuthority } from "../sandbox/device-call-authority.js";

/**
 * Kernel-issued person handles (`DevicePersonHandle`, local agents spec, call 6): the kernel puts
 * one on the args of each org `ctx.ui.action` / `ctx.ui.query` handler call and of each
 * `conversation-target@1` call, for the person the call runs for, and revokes it when the call
 * settles. A host service call with a person scope is admitted only for a live handle, and the org
 * and account come from it, never from the extension; a handle bound to a device (a call about an
 * external conversation: its device) is admitted for that device only. Per call and per process
 * like a tool call's scope (`tools/call-scope.ts`): the handle never leaves the process that issued
 * it, and nothing is shared across replicas.
 */
const persons = new WeakMap<object, PersonHandleScope>();

/** Kernel-only evidence captured during this invocation's locked ensure.
 * The target receives just its opaque person handle. */
export interface SkippedHostStart {
  predecessor: string;
  generation: number;
  machineId: string;
  epoch: string;
  digest: string;
  plan: string;
}

/**
 * What a live handle stands for; `deviceId` only for a handle bound to one device (null: bound to
 * none, so no device is reached with it).
 */
export interface HostInvocation {
  conversationId: string;
  call: "start" | "send" | "answer" | "stop" | "deleted";
  messageId?: string | undefined;
  decisionId?: string | undefined;
  /** Only the host request path can acknowledge a device reply. */
  stopAcknowledged?: () => Promise<void>;
  /** Recheck the clicked turn after the device status round trip. */
  stopFinished?: () => Promise<boolean>;
  onSkippedStart?: (evidence: SkippedHostStart) => void;
}
/** A navigation hint only. The owner must still review and decide the pending request. */
export interface HostReview {
  deviceId: string;
  intentId: string;
  service: string;
  digest: string;
}

/** Private to one UI action. Multiple ensure attempts make a handoff ambiguous. */
export interface SetupObservation {
  extension: string;
  deviceId: string;
  attempts: number;
  review?: HostReview;
}

export interface PersonHandleScope {
  setup?: SetupObservation;
  invocation?: HostInvocation;
  orgId: string;
  accountId: string;
  deviceId?: string | null;
  /**
   * Whom the handle's device calls act for, minted where it is issued: the request's own account
   * for a UI handler call, a narrow owner entry for a kernel job's. None: it reaches no device.
   */
  authority?: DeviceCallAuthority;
}

/**
 * A new handle for `accountId` in `orgId`, live until {@link revokePersonHandle}; with `deviceId`,
 * valid for that device only (null: for no device).
 */
export function issuePersonHandle(
  orgId: string,
  accountId: string,
  deviceId?: string | null,
  invocation?: HostInvocation,
  authority?: DeviceCallAuthority,
  setup?: SetupObservation,
): DevicePersonHandle {
  const handle: DevicePersonHandle = Object.freeze({ kind: "device-person" as const });
  persons.set(handle, {
    ...(setup && { setup }),
    ...(invocation && { invocation: Object.freeze({ ...invocation }) }),
    orgId,
    accountId,
    ...(deviceId !== undefined && { deviceId }),
    ...(authority !== undefined && { authority }),
  });
  return handle;
}

/** Ends the handle: later host service calls with it are refused. */
export function revokePersonHandle(handle: DevicePersonHandle): void {
  persons.delete(handle);
}

/** The org, account (and bound device) of a live handle the kernel issued; null for anything else. */
export function personOf(handle: unknown): PersonHandleScope | null {
  if (typeof handle !== "object" || handle === null) return null;
  return persons.get(handle) ?? null;
}
