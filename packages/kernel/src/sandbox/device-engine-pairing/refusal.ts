import { SandboxOperationOutcomeUnknownError } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { DeviceRequestNotSentError } from "../request-not-sent.js";

/**
 * The fixed reason codes of the kernel's Docker route (spec 2026-12-19 §4). A refusal carries one
 * of these and nothing else: never a tag, an Engine ID, a nonce or another org's identifier.
 */
export const ENGINE_ROUTE_REASONS = [
  /** deployment.id, the caller secret or sandbox.dockerEngine.url is unset. */
  "route_unconfigured",
  /** The placement may not use this route: device-only without a live host.no-isolation grant. */
  "placement_refused",
  /** The guard's challenge or attest answer was refused or failed the strict parse. */
  "attest_refused",
  "answer_invalid",
  /** The guard runs with the test-only source opt-out, outside the kernel's test config. */
  "test_source_flag",
  /** Missing builtin seccomp, cgroup v2 or the AppArmor protection required by this placement. */
  "facts_missing",
  "runsc_missing",
  "peer_unverified",
  /** A pinned image is missing and the request is not that image's pull. */
  "images_missing",
  "deployment_mismatch",
  "tag_mismatch",
  "mode_mismatch",
  /** No pairing record, and automatic enrollment is not allowed (a Docker device exists). */
  "not_enrolled",
  "engine_changed",
  /** The route's one connection ended; it is never redialled. */
  "connection_lost",
  /** The proxy or the guard did not answer (closed, 502, 503, 504). */
  "route_unreachable",
  /** A send without a fresh attest on this connection, or off the route's request rules. */
  "not_attested",
  "request_refused",
  "response_invalid",
  /** The Engine answered an image pull with an error line: the pull failed, nothing changed. */
  "pull_failed",
] as const;

export type EngineRouteReason = (typeof ENGINE_ROUTE_REASONS)[number];

/** `device.unavailable` with a fixed reason: the tool sees the device as unavailable. */
export class DeviceEngineRouteRefusal extends ApiError {
  constructor(readonly reason: EngineRouteReason) {
    super("device.unavailable", "The device Engine could not be verified", [{ reason }]);
    this.name = "DeviceEngineRouteRefusal";
  }
}

export function refuseRoute(reason: EngineRouteReason): never {
  throw new DeviceEngineRouteRefusal(reason);
}

/**
 * A business request left the kernel and no valid answer came back (the connection ended after the
 * write, a non-2xx answer such as the proxy's 502, or an answer that failed validation). The Engine
 * may have acted, so this is never `device.unavailable` and never replayed (spec §4): tags it may
 * have created stay owed and the stop transport settles them. C5 must keep that rule.
 */
export class DeviceEngineOutcomeUnknown extends SandboxOperationOutcomeUnknownError {
  readonly reason = "outcome_unknown" as const;
  constructor() {
    super("The device Engine request was sent and its outcome is unknown");
  }
}

/** The route could not be reached before anything was sent: nothing ran. */
export function routeNotSent(): never {
  throw new DeviceRequestNotSentError("The device Engine route is unreachable");
}

/**
 * The human enrollment is refused while any Docker device exists, deleted ones included (they may
 * still owe stops): writing a record under them would bind existing devices to another Engine.
 */
export function deviceEngineEnrollRefusalMessage(count: { devices: number; orgs: number }): string {
  return `${count.devices} Docker device(s) in ${count.orgs} org(s) exist, deleted ones included: delete every Docker device first, wait until the device cleanup has removed the deleted ones, then run capybara device-engine enroll again. Enrolling now would bind existing devices to another Engine.`;
}

export class DeviceEngineEnrollRefusal extends Error {
  constructor(count: { devices: number; orgs: number }) {
    super(deviceEngineEnrollRefusalMessage(count));
    this.name = "DeviceEngineEnrollRefusal";
  }
}
