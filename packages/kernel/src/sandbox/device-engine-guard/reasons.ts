/**
 * The fixed reason codes of the device-engine guard and the isolation guard's peer probe. Errors,
 * refusal bodies and logs carry only these: never a raw Engine ID, K, a tag or a request body
 * (spec 2026-12-19-docker-production-transport-design.md §4).
 */
export const GUARD_REASONS = [
  "engine_socket_unsafe",
  "engine_unreachable",
  "engine_closed",
  "engine_response_invalid",
  "json_invalid",
  "info_invalid",
  "facts_missing",
  "engine_too_old",
  "image_invalid",
  "key_missing",
  "peer_missing",
  "peer_timeout",
  "peer_invalid",
  "peer_key_mismatch",
  "peer_same_engine",
  "attest_timeout",
  "attest_request_invalid",
  "caller_unauthenticated",
  "attest_busy",
  "attest_rate",
  "body_timeout",
  "tunnel_expired",
  "not_attested",
  "attest_stale",
  "connection_refused",
  "request_refused",
  "body_invalid",
  "create_refused",
  "network_refused",
  "image_refused",
  "runtime_refused",
  "unattested_cap",
  "unattested_timeout",
  "source_invalid",
  "source_cap",
] as const;

export type GuardReason = (typeof GUARD_REASONS)[number];

/** A refusal with a fixed reason code; its message is the code and nothing else. */
export class GuardRefusal extends Error {
  constructor(readonly reason: GuardReason) {
    super(reason);
    this.name = "GuardRefusal";
  }
}

export function refuse(reason: GuardReason): never {
  throw new GuardRefusal(reason);
}

/** The reason of any error: a GuardRefusal keeps its own, anything else maps to `fallback`. */
export function reasonOf(error: unknown, fallback: GuardReason): GuardReason {
  return error instanceof GuardRefusal ? error.reason : fallback;
}
