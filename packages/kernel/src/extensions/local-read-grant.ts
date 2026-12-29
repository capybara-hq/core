import { DEVICE_ACCESS_KEY_PREFIX, DEVICE_HOST_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import type { LocalSessionGrant } from "./approved-host-service.js";
import type { ExtensionInstance } from "./instance.js";
import { fullAccessKey } from "./revision-grants.js";
import { type PermissionLease, revisionLeaseKey } from "./revocation-leases.js";

const target = "provides:conversation-target@1";

/** The instance's side of a request pin. Placement and publication are checked separately. */
export function pinLocalReadGrant(
  instance: ExtensionInstance,
  lease: PermissionLease | undefined,
  grant: LocalSessionGrant,
) {
  const { generation, version, sha256, realm } = grant;
  const revision = sha256 ?? revisionLeaseKey("local-agents", grant);
  if (
    !lease ||
    instance.name !== "local-agents" ||
    lease.plugin !== instance.name ||
    instance.version !== version ||
    instance.source !== (sha256 === null ? "config" : "install") ||
    (sha256 !== null && instance.sha256 !== sha256) ||
    instance.revisionKey !== revision ||
    lease.sha256 !== revision ||
    realm !== (instance.isolated ? "isolated" : "in-process") ||
    lease.inProcess !== !instance.isolated
  )
    return;

  const keys = [
    target,
    `${DEVICE_ACCESS_KEY_PREFIX}agents`,
    `${DEVICE_HOST_KEY_PREFIX}agents`,
    fullAccessKey("device"),
  ];
  if (lease.inProcess) keys.push(fullAccessKey("server"));

  const matchesGrant = () => {
    const state = lease.current();
    return (
      !instance.disposed &&
      !instance.signal.aborted &&
      !lease.closed &&
      !!state &&
      (state.status === "approved" || state.status === "partially_revoked") &&
      state.generation === generation &&
      keys.every((key) => state.serving.has(key))
    );
  };
  if (!matchesGrant()) return;

  // Bind the original signals so a revocation followed by restoration cannot revive a read.
  const signals = keys.map((key) => lease.signal(key));
  const matches = () => matchesGrant() && !signals.some((signal) => signal.aborted);

  let request: AbortSignal | undefined;
  let invalid = false;
  const check = () => {
    if (!request || invalid) return false;
    invalid = request.aborted || !matches() || !keys.every((key) => lease.confirmedAllows(key));
    return !invalid;
  };
  return {
    check,
    async confirm(signal: AbortSignal) {
      if (invalid) return false;
      try {
        // One refresh covers the whole lease. Recheck all keys at the same fresh epoch.
        if (
          !signal.aborted &&
          !request?.aborted &&
          matches() &&
          (await lease.confirm(target)) &&
          !signal.aborted
        ) {
          request ??= signal;
          return check();
        }
      } catch {
        // Authority errors cannot escape a private read.
      }
      invalid = true;
      return false;
    },
  };
}
