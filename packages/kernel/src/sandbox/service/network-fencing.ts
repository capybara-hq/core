import { type DeviceProvider, isStaleFenceError } from "@capybara-hq/plugin-sdk";
import { deviceUnavailable } from "../../devices/access.js";
import {
  runOutsideTransaction,
  withTransactionFencePrelude,
} from "../../infra/database/transaction-host.js";
import { retainDockerResources } from "../docker-resources.js";
import { type SandboxLease, SandboxLockLostError } from "../leases.js";
import {
  appliedOf,
  type DeviceLimits,
  instanceLimitsJson,
  networkGeneration,
  readInstanceLimits,
} from "../modes.js";
import type { AuthorityEpochVector } from "../permission-authority-epochs.js";
import { type DeviceProviderEntry, servesDialIn } from "../providers.js";
import type { NetworkApplyJob } from "../service-network-jobs.js";
import type { Fence, NetworkTarget, Patch, Row, SandboxHost } from "./types.js";

/** Each snapshot or publication commits independently. A live caller transaction cannot
 * lend its locks to requires_new. Install a fresh prelude before opening that transaction
 * so the run fence can take its org row first and its conversation rows afterwards. */
export async function networkTransaction<T>(
  host: SandboxHost,
  subject: Pick<NetworkApplyJob, "orgId" | "deviceId">,
  work: () => Promise<T>,
): Promise<T> {
  const { publication, networkLock } = host;
  if (!publication || !networkLock) throw new Error("Missing network authority");
  return withTransactionFencePrelude(
    () => networkLock.acquire(subject, { kind: "admit" }),
    () => publication.txHost.run(work, { propagation: "requires_new" }),
  );
}

/** A lifecycle receipt belongs to the provider revision that produced it. */
export function assertNetworkProvider(host: SandboxHost, p: DeviceProviderEntry): void {
  assertProviderRevision(host, p.plugin, p.version, p.impl.declarations.egressAllowlist);
}

export function assertProviderRevision(
  host: SandboxHost,
  plugin: string,
  version: string,
  egressAllowlist: DeviceProvider["declarations"]["egressAllowlist"],
): void {
  const current = host.providers.forDevice(plugin);
  if (
    !current ||
    current.plugin !== plugin ||
    current.version !== version ||
    current.impl.declarations.owner !== false ||
    current.impl.declarations.egressAllowlist !== egressAllowlist
  )
    throw deviceUnavailable(plugin);
}

/** Capture before reading limits. Never hold an authority lock across provider I/O.
 * The final check runs in the same transaction as the fenced write or handle commit. */
export async function lifecycleFence(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
  snapshot?: AuthorityEpochVector,
): Promise<Fence> {
  const { publication, networkLock, networkEpochs } = host;
  // Nest injects all three. Hand-built services without publication support omit all three.
  if (p.impl.declarations.owner || (!publication && !networkLock && !networkEpochs))
    return { gen: row.generation };
  if (!publication || !networkLock || !networkEpochs) throw new Error("Missing network authority");
  const subject = { orgId: row.org_id, deviceId: row.device_id };
  const revisionLocked = async () => {
    await publication.assertCurrent();
    return networkEpochs.readLocked(subject);
  };
  const revision = snapshot ?? (await networkTransaction(host, subject, revisionLocked));
  return {
    gen: row.generation,
    verifyNetworkLocked: async () => {
      const current = await revisionLocked();
      host.assertNetworkProvider(p);
      if (revision.platform !== current.platform || revision.org !== current.org)
        throw new SandboxLockLostError(row.device_id, "generation");
    },
  };
}

export async function withNetworkAuthority<T>(
  host: SandboxHost,
  target: NetworkTarget,
  read: (vector: AuthorityEpochVector) => Promise<T>,
) {
  const { publication, networkLock, networkEpochs } = host;
  if (!publication || !networkLock || !networkEpochs) throw new Error("Missing network authority");
  const subject = { orgId: target.orgId, deviceId: target.deviceId };
  return networkTransaction(host, subject, async () => {
    await publication.assertCurrent();
    const vector = await networkEpochs.readLocked(subject);
    if ("level" in target && (vector[target.level] ?? 0) < target.epoch)
      throw new Error("Network job precedes its publication");

    return read(vector);
  });
}

/** Older inactivity sweeps kept pending limits on the destroyed row. A previous
 * incarnation's proof cannot settle a create, a failed rebuild or an uncertain resume. */
export async function clearDestroyedLimits(
  host: SandboxHost,
  target: NetworkTarget,
  row: Row,
  provider: string | null,
  lease: SandboxLease,
) {
  if (!(await lease.renew())) throw new SandboxLockLostError(target.deviceId);
  return host.withNetworkAuthority(target, async (vector) => {
    if (lease.signal.aborted) throw new SandboxLockLostError(target.deviceId);
    if (!provider || provider !== row.provider || !row.handle || !row.destroyed_at)
      throw new Error("Unconfirmed network instance state");
    const result = await host.db
      .updateTable("device_instances")
      .set({ instance_limits: null, generation: row.generation + 1 })
      .where("org_id", "=", target.orgId)
      .where("device_id", "=", target.deviceId)
      .where("provider", "=", provider)
      .where("generation", "=", row.generation)
      .where("created_at", "=", row.created_at)
      .where("status", "=", "destroyed")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("device_instance_destructions")
            .select("device_id")
            .where("device_id", "=", target.deviceId)
            .where("provider", "=", provider)
            .where("instance_generation", "=", String(row.created_at.getTime()))
            .where("confirmed", "=", true),
        ),
      )
      .returning("generation")
      .executeTakeFirst();
    if (!result) throw new Error("Unconfirmed network instance state");
    if (lease.signal.aborted) throw new SandboxLockLostError(target.deviceId);
    return { generation: result.generation, vector };
  });
}

/** A pending request or a successful publication must still own its authority revision. */
export async function networkWrite(
  host: SandboxHost,
  row: Row,
  lease: SandboxLease,
  fence: Fence,
  set: Patch,
) {
  return host.fenced(lease, row.device_id, fence, set, row.org_id);
}

/** Keep cleanup independent of the authority revision that required the stop. */
export async function fenced(
  host: SandboxHost,
  lease: SandboxLease,
  id: string,
  fence: Fence,
  set: Patch,
  guard?: string | { confirmedDestroy: () => void },
): Promise<Date> {
  const write = async () => {
    // A cleanup receipt must survive lease renewal and still belong to the same provider
    // at the generation CAS. A superseded policy epoch must never prevent a stop.
    if (typeof guard === "object") {
      if (!(await lease.renew())) throw new SandboxLockLostError(id);
      guard.confirmedDestroy();
    }
    if (lease.signal.aborted) throw new SandboxLockLostError(id);
    return host.applyGeneration(id, fence.gen, set);
  };
  // Commit independently of the caller. The next provider call carries the committed token.
  const verify = fence.verifyNetworkLocked;
  const guarded = async (orgId: string, check: () => Promise<void>) => {
    if (!(await lease.renew())) throw new SandboxLockLostError(id);
    return networkTransaction(host, { orgId, deviceId: id }, async () => {
      await check();
      return write();
    });
  };
  // Lease-fenced lifecycle writes compare generation even when verifying network policy.
  const result = await runOutsideTransaction(() =>
    typeof guard === "string" && verify ? guarded(guard, verify) : write(),
  );
  if (!result) throw new SandboxLockLostError(id, "generation");
  fence.gen++;
  return result.created_at;
}

/** Commit the target and its generation before a resume or rules refresh can publish it. */
export async function markPending(
  host: SandboxHost,
  row: Row,
  lease: SandboxLease,
  fence: Fence,
  want: DeviceLimits,
) {
  const rec = readInstanceLimits(row.instance_limits);
  await host.networkWrite(row, lease, fence, {
    instance_limits: retainDockerResources(
      row.provider,
      row.instance_limits,
      instanceLimitsJson(
        rec.applied,
        rec.unapplied ?? undefined,
        appliedOf(want),
        networkGeneration(row),
      ),
    ),
  });
}

/**
 * One lifecycle step on the provider (resume, create, recreate), logged when it ends with its
 * duration and outcome: `ok`, `aborted` (the use's signal, e.g. a tool call's time limit) or
 * `failed` (the error itself is thrown on, and logged by whoever handles it).
 */
export async function lifecycleStep<T>(
  host: SandboxHost,
  step: "resume" | "create" | "recreate",
  deviceId: string,
  p: DeviceProviderEntry,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  const done = (outcome: "ok" | "aborted" | "failed", extra: Record<string, unknown> = {}) =>
    host.log.info(`sandbox ${step} ${outcome}`, {
      deviceId,
      provider: p.plugin,
      durationMs: Date.now() - started,
      ...extra,
    });
  try {
    const r = await fn();
    done("ok", typeof r === "string" ? { answer: r } : {});
    return r;
  } catch (err) {
    done(
      signal.aborted ? "aborted" : "failed",
      signal.aborted ? {} : { error: err instanceof Error ? err.name : typeof err },
    );
    throw err;
  }
}

/**
 * A provider refused a lifecycle call with `StaleFenceError` (device update fencing design §7.1).
 */
export async function staleHolder(
  host: SandboxHost,
  held: SandboxLease,
  id: string,
  provider: string,
  fence: Fence,
  op: "update" | "create" | "destroy",
  err: unknown,
): Promise<SandboxLockLostError> {
  const current = isStaleFenceError(err) ? err.current : undefined;
  const facts = { deviceId: id, provider, op, token: fence.gen, current };
  try {
    await host.fenced(held, id, fence, {});
  } catch {
    host.log.warn("a device provider refused a stale lifecycle call; the lease was lost", facts);
    return new SandboxLockLostError(id, "generation");
  }
  if (current !== undefined && Number.isSafeInteger(current) && current >= fence.gen) {
    // Lease-fenced repair compares the generation just committed by this holder.
    const raised = await runOutsideTransaction(() => host.raiseGeneration(id, fence.gen, current));
    if (Number(raised.numUpdatedRows) === 1) fence.gen = current + 1;
  }
  host.log.warn(
    "a device provider holds a fence token ahead of the device record; generation raised so " +
      "the next use applies again",
    facts,
  );
  return new SandboxLockLostError(id, "generation");
}

/** A dial-in destroy can return while the machine is offline or already on another generation. */
export async function recordDestruction(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
): Promise<void> {
  if (row.provider !== p.plugin || servesDialIn(p) || p.impl.declarations.owner) return;
  // Lease-fenced destruction proof requeues only revocations of this incarnation.
  await runOutsideTransaction(() =>
    host.operationIntents.recordDestruction(row.org_id, row.device_id, {
      provider: p.plugin,
      generation: String(row.created_at.getTime()),
    }),
  );
}
