import {
  isDeviceReplacementRequired,
  isSandboxGoneError,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { deviceInstanceForeign } from "../../devices/access.js";
import { deviceNotFound } from "../../devices/errors.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import { dockerResources, retainDockerResources } from "../docker-resources.js";
import { type SandboxLease, SandboxLockLostError } from "../leases.js";
import { type DeviceLimits, hasPendingLimits, networkGeneration } from "../modes.js";
import { killTag } from "../operation-revoke.js";
import { assertNetworkCapability, baselineRules } from "../operation-rules.js";
import { type DeviceProviderEntry, servesDialIn } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  deviceFilesLost,
  forDispatch,
  incarnationOf,
  isInstance,
  mustApply,
  publishedLimits,
  uncertainResume,
  unsupportedNetwork,
} from "./helpers.js";
import { applyLimits, createSettled } from "./lifecycle-create.js";
import { clearDestroyedLimits, lifecycleStep, markPending } from "./network-fencing.js";
import { foreign } from "./policy-status.js";
import {
  type EnsuredInstance,
  type Fence,
  type Instance,
  MAINTENANCE_CALL_TIMEOUT_MS,
  type Row,
  type SandboxHost,
} from "./types.js";

/** Persist exact cancellations on the suspended instance before its processes can run again. */
export async function cancelBeforeResume(
  host: SandboxHost,
  row: Row,
  handle: SandboxHandle,
  p: DeviceProviderEntry,
  signal: AbortSignal,
): Promise<"resume" | "replace"> {
  const instance = incarnationOf(row);
  await host.operationIntents.revokeIncarnation(row.device_id, instance);
  const owed = await host.operationIntents.owedRevocations(row.device_id, instance);
  for (const intent of owed) {
    if (
      intent.org_id !== row.org_id ||
      intent.instance_id !== handle.id ||
      intent.provider !== p.plugin ||
      intent.legacy
    )
      throw new SandboxOperationOutcomeUnknownError(
        "Cannot verify the original instance before resume",
      );
    const original = await host.operationIntents.originalHandle(intent);
    // abort-any(rare): once per pre-resume command stop
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(MAINTENANCE_CALL_TIMEOUT_MS)]);
    try {
      await killTag(p.impl, original, intent.tag, attempt);
      await host.operationIntents.verifyReply(intent);
    } catch (error) {
      if (!servesDialIn(p) && !p.impl.declarations.owner && isDeviceReplacementRequired(error))
        return "replace";
      throw error;
    }
    if (intent.method === "exec")
      await host.operationIntents.acknowledgeRevocation(intent, "stopped");
  }
  return "resume";
}

/** A retained filesystem can be attached to a new instance. Its retired processes cannot. */
export async function mustRetire(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
): Promise<boolean> {
  return (
    !servesDialIn(p) &&
    !p.impl.declarations.owner &&
    (await host.operationIntents.needsReplacement(row.org_id, row.device_id, row.created_at))
  );
}

async function loadAndFenceRow(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  held: SandboxLease,
  signal: AbortSignal,
): Promise<{ row: Row; fence: Fence; want: DeviceLimits }> {
  const id = ctx.deviceId;
  // Only a live device of the caller's org gets a row, with the device's own org; a
  // row made earlier (another use) keeps its file system handle.
  await host.reserveInstance(id, ctx.orgId, p.plugin);
  // Under the lease: a use that waited behind destroyDevice (or raced a deletion) must not
  // bring the device's provider resources back.
  const live = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("id", "=", id)
    .where("org_id", "=", ctx.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!live) throw deviceNotFound();
  // org-filter: reads org_id and throws foreign below (the device itself was just checked in
  // ctx.orgId)
  const row = await host.db
    .selectFrom("device_instances")
    .selectAll()
    .where("device_id", "=", id)
    .executeTakeFirst();
  if (!row) throw deviceNotFound();
  if (row.org_id !== ctx.orgId) throw foreign(ctx);
  // The first fenced increment also retires a proven historical request before
  // any rebuild can erase its handle and destruction timestamp.
  const pending = !p.impl.declarations.owner && hasPendingLimits(row.instance_limits);
  const cleared =
    pending && row.status === "destroyed"
      ? await clearDestroyedLimits(
          host,
          { orgId: ctx.orgId, deviceId: id },
          row,
          live.provider === p.plugin ? live.provider : null,
          held,
        )
      : undefined;
  const fence = await host.lifecycleFence(row, p, cleared?.vector);
  if (cleared) fence.gen = cleared.generation;
  else await host.fenced(held, id, fence, {});
  signal.throwIfAborted();
  if (row.fs_status === "lost") throw deviceFilesLost();
  // a device is bound to its provider for life: an instance row of another provider (never
  // written by this kernel) is refused as it is, never taken over
  if (row.provider !== null && row.provider !== p.plugin) {
    throw deviceInstanceForeign(p.plugin, row.provider);
  }
  if (pending && (row.status === "none" || row.status === "creating" || !row.handle))
    throw new Error("Unconfirmed network instance state");
  // read under the lease, after the fence moved: a value read before the wait may be stale
  // (another replica may have changed the mode meanwhile)
  const want = await host.wantedLimits(ctx);
  return { row, fence, want };
}

async function settleUncertainAndUnsupported(
  host: SandboxHost,
  p: DeviceProviderEntry,
  held: SandboxLease,
  initialRow: Row,
  fence: Fence,
  want: DeviceLimits,
): Promise<{ row: Row; handle: SandboxHandle | null }> {
  const id = initialRow.device_id;
  let row = initialRow;
  let handle = row.handle;
  if (uncertainResume(row, p)) {
    // A crashed holder may have started work remotely without recording running.
    const settled = await host.quarantine(row, p, held, fence, row.handle);
    if (!(await held.renew())) throw new SandboxLockLostError(id);
    if (!p.impl.declarations.owner) host.assertNetworkProvider(p);
    if (settled === "destroyed") handle = null;
    else {
      // Only the committed suspension CAS retires the earlier attempt. Resume must start
      // from that exact generation, without copying its old publication into markPending.
      row = {
        ...row,
        generation: settled.generation,
        instance_limits:
          p.plugin === "device-docker" ? { docker: dockerResources(row.instance_limits) } : null,
      };
    }
  }
  if (handle && row.status === "running" && unsupportedNetwork(p, want)) {
    await markPending(host, row, held, fence, want);
    await host.quarantine(row, p, held, fence, handle);
  }
  assertNetworkCapability(p.impl.declarations, want.network.kind);
  return { row, handle };
}

async function resumeSuspendedInstance(
  host: SandboxHost,
  id: string,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  handle: SandboxHandle,
  fence: Fence,
  signal: AbortSignal,
  want: DeviceLimits,
): Promise<EnsuredInstance | null> {
  const createdAt = row.created_at.getTime();
  const fsResets = row.fs_resets;
  const rules = baselineRules(p.impl.declarations, want.network);
  let goneResumeGeneration: number | undefined;
  const r = await lifecycleStep(host, "resume", id, p, signal, async () => {
    try {
      // Lease-fenced cleanup cancels only operations of the incarnation being resumed.
      const next = await runOutsideTransaction(() =>
        cancelBeforeResume(host, row, handle, p, signal),
      );
      if (next === "replace") return next;
    } catch (error) {
      if (isSandboxGoneError(error)) return "gone" as const;
      throw error;
    }
    await markPending(host, row, held, fence, want);
    if (!p.impl.declarations.owner) host.assertNetworkProvider(p);
    try {
      const result = await p.impl.resume(forDispatch(handle, fence.gen), { rules }, signal);
      signal.throwIfAborted();
      // Only a direct reply to this fenced resume identifies its pending publication.
      if (result === "gone") goneResumeGeneration = fence.gen;
      return result;
    } catch (error) {
      if (!isSandboxGoneError(error)) {
        // The suspension's own failure would replace this one.
        host.log.warn("sandbox resume refused or lost; suspending the instance again", {
          deviceId: id,
          provider: p.plugin,
          error: error instanceof Error ? error.name : typeof error,
        });
        await host.quarantine(row, p, held, fence, handle);
      }
      throw error;
    }
  });
  if (r === "gone" && !p.impl.declarations.owner) host.assertNetworkProvider(p);
  if (r === "resumed") {
    const incarnation = { provider: p.plugin, generation: String(createdAt) };
    // The remote instance is live until the running commit succeeds or an
    // independently budgeted stop confirms that the pause has been restored.
    try {
      // Lease-fenced cleanup revokes the exact resumed incarnation before reuse.
      await runOutsideTransaction(() => host.operationIntents.revokeIncarnation(id, incarnation));
      signal.throwIfAborted();
      await host.networkWrite(row, held, fence, {
        status: "running",
        instance_limits: retainDockerResources(
          p.plugin,
          row.instance_limits,
          publishedLimits(want, fence),
        ),
        running_since: sql<Date>`now()`,
        suspended_at: null,
        sweep_failed_at: null,
      });
    } catch (err) {
      await host.quarantine(row, p, held, fence, handle);
      throw err;
    }
    return {
      handle,
      createdAt,
      fsResets,
      info: { fresh: false, restarted: false },
      fence,
      resumed: true,
    };
  }
  host.log.info("sandbox instance must be replaced before use", {
    deviceId: id,
    reason: r,
  });
  await host.destroyForReplacement(id, p, held, row, handle, fence, signal, goneResumeGeneration);
  return null;
}

/**
 * Under the exclusive lease: make the device's instance run. `gone`: the instance a holder
 * found gone; when it is still the recorded one it is rebuilt, when another holder already
 * rebuilt it the new one is used.
 */
export async function ensure(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  held: SandboxLease,
  signal: AbortSignal,
  gone: Instance | null,
): Promise<EnsuredInstance> {
  const id = ctx.deviceId;
  const loaded = await loadAndFenceRow(host, ctx, p, held, signal);
  const { fence, want } = loaded;
  const { row, handle } = await settleUncertainAndUnsupported(
    host,
    p,
    held,
    loaded.row,
    fence,
    want,
  );
  const createdAt = row.created_at.getTime();
  const fsResets = row.fs_resets;
  if (
    handle &&
    ((isInstance(row, gone) && row.status === "running") || (await host.mustRetire(row, p)))
  ) {
    // Validate a replacement before destroying a usable instance.
    baselineRules(p.impl.declarations, want.network);
    await host.destroyForReplacement(id, p, held, row, handle, fence, signal);
    const created = await createSettled(host, ctx, p, held, row, fence, signal, want);
    return { ...created, fsResets, info: { fresh: true, restarted: true }, fence };
  }
  if (handle && row.status === "running") {
    const refresh = mustApply(row, want);
    if (refresh) {
      const created = await applyLimits(host, ctx, p, held, row, handle, fence, signal, want);
      if (created) return { ...created, fsResets, info: { fresh: true, restarted: true }, fence };
    }
    return {
      handle,
      createdAt,
      fsResets,
      info: { fresh: false, restarted: false },
      fence,
      publication: refresh ? fence.gen : (networkGeneration(row) ?? fence.gen),
    };
  }
  if (handle && row.status === "suspended") {
    const resumed = await resumeSuspendedInstance(
      host,
      id,
      p,
      held,
      row,
      handle,
      fence,
      signal,
      want,
    );
    if (resumed) return resumed;
  }
  const created = await createSettled(host, ctx, p, held, row, fence, signal, want);
  // had_instance only ever becomes true: any earlier instance (even if a rebuild failed since)
  // makes this one a restart on the kept files
  return {
    ...created,
    fsResets,
    info: { fresh: true, restarted: row.had_instance && row.fs_status === "ready" },
    fence,
  };
}
