import {
  type FileSystemHandle,
  isDeviceReplacementRequired,
  isFileSystemGoneError,
  isSandboxGoneError,
  isStaleFenceError,
  type OperationRules,
  rootsOf,
  type SandboxHandle,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { deviceUnavailable } from "../../devices/access.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import { WORKER_AUTHORITY } from "../device-call-authority.js";
import { retainDockerResources } from "../docker-resources.js";
import { type SandboxLease, SandboxLockLostError } from "../leases.js";
import { type DeviceLimits, hasPendingLimits, providerLimits } from "../modes.js";
import { baselineRules } from "../operation-rules.js";
import { type DeviceProviderEntry, servesDialIn } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  assertOwnRow,
  bareHandle,
  deviceFilesLost,
  deviceResourceName,
  forDispatch,
  narrowing,
  opSignal,
  providerRefusal,
  publishedLimits,
  tokenOf,
  unsupportedNetwork,
} from "./helpers.js";
import {
  assertProviderRevision,
  lifecycleStep,
  markPending,
  staleHolder,
} from "./network-fencing.js";
import { bindProvider } from "./policy-status.js";
import {
  type Fence,
  type Instance,
  type Row,
  type SandboxHost,
  SWEEP_OP_TIMEOUT_MS,
} from "./types.js";

/** Destroy the exact instance with the current fence before replacing it on the same files. */
export async function destroyForReplacement(
  host: SandboxHost,
  id: string,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  handle: SandboxHandle,
  fence: Fence,
  signal: AbortSignal,
  goneResumeGeneration?: number,
): Promise<void> {
  assertOwnRow(row, p);
  const goneResume =
    goneResumeGeneration === fence.gen &&
    row.status === "suspended" &&
    row.handle === handle &&
    !hasPendingLimits(row.instance_limits);
  // still the holder (a fenced write), so the destroy's token is this holder's latest
  await host.fenced(held, id, fence, {});
  try {
    await p.impl.destroy(handle, signal, { token: fence.gen });
  } catch (err) {
    // A legacy paused snapshot is still owed every stop. Only this exclusive lease may
    // proceed to cold creation, on the same recorded file system and provider.
    if (
      isDeviceReplacementRequired(err) &&
      !servesDialIn(p) &&
      !p.impl.declarations.owner &&
      row.provider === p.plugin &&
      row.fs_status === "ready" &&
      row.fs_handle
    ) {
      signal.throwIfAborted();
      if (!(await held.renew())) throw new SandboxLockLostError(id);
      host.assertNetworkProvider(p);
      // The provider claimed this paused snapshot for cold replacement on the same files.
      // Retire only the current resume's network attempt before create can erase its handle.
      // Neither the claim nor a later not-sent create confirms destruction or any stop.
      if (goneResume) await host.networkWrite(row, held, fence, { instance_limits: null });
      else await host.fenced(held, id, fence, {});
      return;
    }
    if (isStaleFenceError(err))
      throw await staleHolder(host, held, id, p.plugin, fence, "destroy", err);
    if (!signal.aborted)
      host.log.warn("cannot destroy the sandbox instance before replacement; a later use retries", {
        deviceId: id,
        err,
      });
    throw err;
  }
  if (!(await held.renew())) throw new SandboxLockLostError(id);
  await host.recordDestruction(row, p);
  // The replacement can fail before publishing a new handle. Do not carry the
  // destroyed cloud instance's pending request into creating or a lost filesystem.
  if (row.provider === p.plugin && !servesDialIn(p) && !p.impl.declarations.owner)
    await host.fenced(held, id, fence, {
      status: "destroyed",
      destroyed_at: sql<Date>`now()`,
      running_since: null,
      instance_limits: null,
    });
}

export async function createSettled(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  fence: Fence,
  signal: AbortSignal,
  want: DeviceLimits,
): Promise<Instance> {
  return lifecycleStep(
    host,
    row.had_instance ? "recreate" : "create",
    ctx.deviceId,
    p,
    signal,
    () => create(host, ctx, p, held, row, fence, signal, want),
  );
}

async function ensureFileSystem(
  host: SandboxHost,
  id: string,
  name: string,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  fence: Fence,
  limits: SandboxLimits,
  wanted: DeviceLimits,
  signal: AbortSignal,
): Promise<FileSystemHandle> {
  const existing: FileSystemHandle | null =
    row.fs_status === "ready" && (row.provider === null || row.provider === p.plugin)
      ? row.fs_handle
      : null;
  if (existing !== null) return existing;
  let fs: FileSystemHandle;
  try {
    fs = await p.impl.createFileSystem({ name, limits, signal });
  } catch (err) {
    throw providerRefusal(
      host.log,
      err,
      { deviceId: id, provider: p.plugin, op: "createFileSystem" },
      wanted,
      signal,
    );
  }
  // A lost lease fails this write and leaves the file system alone: createFileSystem returns
  // the existing one for a name, so the new holder may already use it, files and all.
  await host.fenced(held, id, fence, {
    provider: p.plugin,
    fs_handle: JSON.stringify(fs),
    fs_status: "ready",
  });
  host.log.info("device file system created", { deviceId: id, provider: p.plugin });
  return fs;
}

async function invokeProviderCreate(
  host: SandboxHost,
  id: string,
  name: string,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  fence: Fence,
  fs: FileSystemHandle,
  limits: SandboxLimits,
  rules: OperationRules,
  wanted: DeviceLimits,
  signal: AbortSignal,
): Promise<SandboxHandle> {
  const cfg = host.config.get().sandbox;
  if (!p.impl.declarations.owner) host.assertNetworkProvider(p);
  // An earlier create on these files ended before its handle was recorded (a crash, or a
  // provider that refused the started instance and could not remove it): that instance may
  // exist under the name and is owed a destroy, which runs before the new create. A provider
  // never replaces by name, so nothing ever works against the unrecorded instance.
  if (row.status === "creating" && !row.handle && row.fs_status === "ready") {
    try {
      await p.impl.destroyByName(name, signal, tokenOf(fence));
    } catch (err) {
      if (isStaleFenceError(err))
        throw await staleHolder(host, held, id, p.plugin, fence, "destroy", err);
      throw err;
    }
  }
  try {
    return bareHandle(
      await p.impl.create({
        name,
        ...(cfg.image !== undefined && { image: cfg.image }),
        limits,
        rules,
        fileSystem: fs,
        signal,
        fence: { token: fence.gen },
      }),
    );
  } catch (err) {
    if (isStaleFenceError(err))
      throw await staleHolder(host, held, id, p.plugin, fence, "create", err);
    if (!isFileSystemGoneError(err)) {
      throw providerRefusal(
        host.log,
        err,
        { deviceId: id, provider: p.plugin, op: "create" },
        wanted,
        signal,
      );
    }
    host.log.warn("device file system is gone at the provider; its files are lost", {
      deviceId: id,
      provider: p.plugin,
    });
    await host.fenced(held, id, fence, { fs_status: "lost", status: "none" });
    throw deviceFilesLost();
  }
}

async function commitCreatedInstance(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  held: SandboxLease,
  fence: Fence,
  handle: SandboxHandle,
  limits: SandboxLimits,
  wanted: DeviceLimits,
  signal: AbortSignal,
): Promise<Date> {
  const id = ctx.deviceId;
  try {
    // the new instance's device report first, still under the lease and outside any
    // transaction: its revision is part of the identity the support below is recorded with (a
    // failure keeps the stored report and never fails the create)
    // Lease-fenced report refresh checks the live device and provider under lock.
    if (p.plugin !== "device-e2b")
      await runOutsideTransaction(() =>
        host.reports.refresh(
          p,
          { deviceId: id, orgId: ctx.orgId, handle: { ...handle } },
          signal,
          held,
        ),
      );
    if (fence.verifyNetworkLocked && !(await held.renew())) throw new SandboxLockLostError(id);
    // Lease-fenced publication checks the lease signal and locked generation.
    const createdAt = await runOutsideTransaction(() =>
      host.instanceWrites.commitHandle(
        ctx.orgId,
        id,
        fence.gen,
        rootsOf(handle),
        {
          status: "running",
          handle: JSON.stringify(handle),
          had_instance: true,
          // created_at is the generation commitHandle allocates (never a reused millisecond)
          running_since: sql<Date>`now()`,
          last_used_at: sql<Date>`now()`,
          instance_limits: retainDockerResources(
            p.plugin,
            { docker: limits },
            publishedLimits(wanted, fence),
          ),
        },
        held.signal,
        fence.verifyNetworkLocked,
      ),
    );
    fence.gen++;
    return createdAt;
  } catch (e) {
    // Lease lost (or the device read failed) before the handle was recorded: destroy the new
    // instance (best effort) so it does not leak.
    try {
      await p.impl.destroy(handle, AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS), tokenOf(fence));
      // A rejected network revision leaves a creating row. Only confirmed destruction
      // under the same fence lets the queued delivery settle without another create.
      if (fence.verifyNetworkLocked && (await held.renew())) {
        await host.fenced(held, id, fence, {
          status: "destroyed",
          destroyed_at: sql<Date>`now()`,
          instance_limits: null,
        });
      }
    } catch (err) {
      host.log.warn("cannot confirm destruction of unpublished sandbox", { deviceId: id, err });
    }
    throw e;
  }
}

/**
 * Under the lease: fenced reset to `creating`, the file system when there is none
 * (`createFileSystem`, its handle written fenced), then the instance on it, then a fenced write
 * of the instance handle.
 */
export async function create(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  fence: Fence,
  signal: AbortSignal,
  want: DeviceLimits,
): Promise<Instance> {
  const id = ctx.deviceId;
  const name = deviceResourceName(id);
  // the roots the device's authority was last committed with; a device that never had an
  // instance has none yet (NULL): its first commit is no roots change (no consent reset, no
  // revoke)
  const committedRoots = row.permission_roots ?? (row.handle ? rootsOf(row.handle) : null);
  await host.networkWrite(row, held, fence, {
    org_id: ctx.orgId,
    provider: p.plugin,
    handle: null,
    permission_roots: committedRoots === null ? null : JSON.stringify(committedRoots),
    status: "creating",
    last_used_at: sql<Date>`now()`,
    running_since: null,
    suspended_at: null,
    destroyed_at: null,
    sweep_failed_at: null,
  });
  // the device's effective limits apply at creation (a changed network kind or host list is
  // applied on use, see applyLimits; resources reach only instances created afterwards)
  const wanted = want;
  // the provider gets resources and the outer network only
  const limits = providerLimits(wanted);
  const rules = baselineRules(p.impl.declarations, wanted.network);
  const fs = await ensureFileSystem(host, id, name, p, held, row, fence, limits, wanted, signal);
  const handle = await invokeProviderCreate(
    host,
    id,
    name,
    p,
    held,
    row,
    fence,
    fs,
    limits,
    rules,
    wanted,
    signal,
  );
  const createdAt = await commitCreatedInstance(
    host,
    ctx,
    p,
    held,
    fence,
    handle,
    limits,
    wanted,
    signal,
  );
  host.log.info("sandbox created", { deviceId: id, provider: p.plugin });
  return { handle, createdAt: createdAt.getTime() };
}

/** A failed narrowing leaves the target pending and every stop obligation intact. */
export async function quarantine(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
  held: SandboxLease,
  fence: Fence,
  handle: SandboxHandle,
  suspensionRequired = false,
) {
  const id = row.device_id;
  const { plugin, version } = p;
  const { egressAllowlist } = p.impl.declarations;
  // A caller abort must not abort the stop. After lease loss reacquire and check the
  // committed generation before touching anything: a successor may have replaced it.
  const lease =
    held.signal.aborted || !(await held.renew())
      ? await host.leases.acquireExclusive(
          id,
          AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS),
          undefined,
          { intent: true },
        )
      : held;
  try {
    if (lease !== held) {
      const current = await host.readRow({ deviceId: id, orgId: row.org_id });
      if (!current || current.generation !== fence.gen)
        throw new SandboxLockLostError(id, "generation");
      // the stop runs under the lease taken again, so the provider is bound to that one
      const loaded = host.providers.forDevice(plugin);
      if (!loaded) throw deviceUnavailable(plugin);
      p = bindProvider(host, loaded, { deviceId: id, lease, authority: WORKER_AUTHORITY });
    }
    await host.fenced(lease, id, fence, {});
    try {
      await p.impl.suspend(forDispatch(handle, fence.gen), opSignal(lease));
    } catch (error) {
      if (
        suspensionRequired ||
        p.impl.declarations.owner ||
        servesDialIn(p) ||
        !row.fs_handle ||
        row.fs_status !== "ready"
      )
        throw error;
      // Only a confirmed destroy allows cold creation. A replacement request alone
      // proves nothing about running work and must not clear the old handle.
      await host.fenced(lease, id, fence, {});
      await p.impl.destroy(handle, opSignal(lease), { token: fence.gen });
      await host.fenced(
        lease,
        id,
        fence,
        {
          status: "destroyed",
          instance_limits: null,
          destroyed_at: sql<Date>`now()`,
          running_since: null,
        },
        {
          confirmedDestroy: () => assertProviderRevision(host, plugin, version, egressAllowlist),
        },
      );
      return "destroyed" as const;
    }
    if (!p.impl.declarations.owner) host.assertNetworkProvider(p);
    await host.fenced(lease, id, fence, {
      status: "suspended",
      // A confirmed stop resolves the uncertain request and invalidates its publication.
      instance_limits: retainDockerResources(plugin, row.instance_limits, null),
      suspended_at: sql<Date>`now()`,
      running_since: null,
    });
    return { generation: fence.gen };
  } finally {
    if (lease !== held) await lease.release();
  }
}

/** Publish the target under the exclusive lease. Only gone permits a rebuild on retained files. */
export async function applyLimits(
  host: SandboxHost,
  ctx: SandboxUseContext | null,
  p: DeviceProviderEntry,
  held: SandboxLease,
  row: Row,
  handle: SandboxHandle,
  fence: Fence,
  signal: AbortSignal,
  want: DeviceLimits,
  confirm?: () => Promise<void>,
): Promise<Instance | null> {
  const id = row.device_id;
  await markPending(host, row, held, fence, want);
  try {
    const rules = baselineRules(p.impl.declarations, want.network);
    await p.impl.stat(
      forDispatch(handle, fence.gen),
      { path: rootsOf(handle).workspace, rules },
      signal,
    );
    signal.throwIfAborted();
  } catch (error) {
    if (!isSandboxGoneError(error)) {
      if (unsupportedNetwork(p, want) || narrowing(row, want))
        await host.quarantine(row, p, held, fence, handle);
      throw error;
    }
    if (!ctx) throw error;
    await host.destroyForReplacement(id, p, held, row, handle, fence, signal);
    return createSettled(host, ctx, p, held, row, fence, signal, want);
  }
  if (confirm) await confirm();
  else
    await host.networkWrite(row, held, fence, {
      instance_limits: retainDockerResources(
        p.plugin,
        row.instance_limits,
        publishedLimits(want, fence),
      ),
    });
  return null;
}
