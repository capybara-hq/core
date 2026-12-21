import { type Logger, PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import type { ExtensionNetServices } from "../ctx/net.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  E2B_PLUGIN,
  E2B_PRIVATE_ENDPOINT_ALIAS,
  E2bEndpoint,
  type E2bPrivateDecision,
  e2bEndpointNet,
} from "../sandbox/provider-transports/e2b-endpoint.js";
import { extensionFileIssues } from "./config-issues.js";
import type { GrantEpochView } from "./isolated/authorization.js";
import { reviewedE2bFields } from "./isolated/e2b-config.js";
import {
  type GrantSurface,
  leaseAllows,
  leaseStateOf,
  type RevisionLeases,
  readGrantSurfaceBySha256,
} from "./revocation-leases.js";

/** Raw endpoint and cleanup reads bypass extension activation, including after uninstall. */
export function assertE2bFileFields(files: readonly string[]): void {
  const [issue] = extensionFileIssues(files, E2B_PLUGIN, reviewedE2bFields);
  if (issue) throw new Error(issue.message);
}

/**
 * The grant of `device-e2b`'s enabled install, deployment-wide (no org): the decision a worker
 * replica that serves no `device-e2b` instance still has to read. Undefined without an enabled
 * install (uninstalled, disabled, or a config-declared revision, which only its leases decide).
 */
export async function deployedE2bGrant(db: KernelSchemaDb): Promise<GrantSurface | undefined> {
  const install = await db
    .selectFrom("extension_installs")
    .select(["sha256"])
    .where("name", "=", E2B_PLUGIN)
    .where("desired_state", "=", "enabled")
    .orderBy("install_generation", "desc")
    .executeTakeFirst();
  return install ? readGrantSurfaceBySha256(db, install.sha256) : undefined;
}

/**
 * `device-e2b`'s private-endpoint decision for the kernel's own E2B requests (spec N7, PR 3 review
 * item 4), read live for every request:
 * - the grant epoch must be fresh (fail closed past the 5 s bound);
 * - every `device-e2b` lease serving on this replica must allow the alias key, and their signals
 *   abort an in-flight request when any of them loses it;
 * - with no lease here (a worker that runs no `device-e2b` instance), the grant of the enabled
 *   install decides: no install or no allowing grant refuses.
 */
export function e2bPrivateDecision(deps: {
  epochs: Pick<GrantEpochView, "ensureFresh">;
  leases: Pick<RevisionLeases, "standing">;
  deployed: () => Promise<GrantSurface | undefined>;
}): E2bPrivateDecision {
  return async (alias) => {
    if (alias !== E2B_PRIVATE_ENDPOINT_ALIAS) return { allowed: false, reason: "ungranted" };
    const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`;
    if ((await deps.epochs.ensureFresh()) === undefined)
      return { allowed: false, reason: "unconfirmed" };
    const local = await deps.leases.standing(E2B_PLUGIN, key);
    if (local.allowed) return local;
    if (local.reason !== "unavailable")
      return { allowed: false, reason: local.reason === "undeclared" ? "ungranted" : local.reason };
    const grant = await deps.deployed();
    if (grant && leaseAllows(leaseStateOf(grant), key, false)) return { allowed: true };
    return { allowed: false, reason: grant?.keys.includes(key) ? "revoked" : "ungranted" };
  };
}

/** The one kernel `E2bEndpoint` of a replica, as `ExtensionHost.e2bEndpoint()` builds it. */
export function kernelE2bEndpoint(deps: {
  services: ExtensionNetServices;
  log: Pick<Logger, "warn">;
  /** `device-e2b`'s deployment config, read without its schema (no secret decrypted). */
  config: () => Promise<unknown>;
  epochs: Pick<GrantEpochView, "ensureFresh">;
  leases: Pick<RevisionLeases, "standing">;
  deployed: () => Promise<GrantSurface | undefined>;
  signal: AbortSignal;
}): E2bEndpoint {
  return new E2bEndpoint({
    config: deps.config,
    net: e2bEndpointNet({ ...deps.services, log: deps.log }, e2bPrivateDecision(deps), deps.signal),
  });
}
