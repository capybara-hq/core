import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  DeviceAccessError,
  type DeviceProvider,
  type HostServiceStop,
  isFileSystemGoneError,
  parseHostServiceStop,
  rootsOf,
  type SandboxHandle,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { deviceUnavailable } from "../../devices/access.js";
import { ApiError } from "../../errors.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import type { LeaseHandle } from "../../infra/lock/lock.service.js";
import type { ExecutionClaim } from "../../runtime/run-execution.js";
import {
  authorityGrant,
  type DeviceCallAuthority,
  WORKER_AUTHORITY,
} from "../device-call-authority.js";
import type { HeldProvider, SandboxBrowse } from "../held-operations.js";
import {
  gitRootCandidates,
  KernelReadInstanceNotRunning,
  type KernelReadInvocation,
} from "../kernel-read.js";
import { SandboxLockLostError, sandboxBusy } from "../leases.js";
import { LOCAL_DEVICE_PROVIDER } from "../local-device-provider.js";
import type { DeviceProviderEntry } from "../providers.js";
import type { StreamBinding } from "../stream-binding.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  abortReason,
  bareHandle,
  confirmedPublication,
  deviceNotRunning,
  forDispatch,
  isInstance,
  sleep,
  streamHoldLease,
  streamUnavailable,
} from "./helpers.js";
import { filesGone, leave } from "./lease-entry.js";
import { bindProvider, loadedFor, verifyPublication } from "./policy-status.js";
import { kernelReadProvider, withSandboxUse } from "./session-use.js";
import type {
  Entered,
  IfRunningResult,
  Instance,
  Row,
  RunningInstance,
  SandboxHost,
  SandboxUseInfo,
  StreamBinder,
  StreamHold,
  TaggedProvider,
} from "./types.js";

type RunningRowStatus =
  | { kind: "not_running"; status: Row["status"] | "gone" }
  | { kind: "other_instance" }
  | { kind: "reapply"; orgId: string }
  | { kind: "ready"; row: Row & { handle: SandboxHandle } };

async function classifyRunningRow(
  host: SandboxHost,
  row: Row | undefined,
  p: DeviceProviderEntry,
  instance: RunningInstance,
  maintenance: boolean,
): Promise<RunningRowStatus> {
  if (!row) return { kind: "not_running", status: "gone" };
  if (row.created_at.getTime() !== instance.createdAt.getTime()) {
    return { kind: "other_instance" };
  }
  if (!host.usable(row, p, null)) return { kind: "not_running", status: row.status };
  if (await host.mustRetire(row, p)) return { kind: "not_running", status: "gone" };
  // A stat can wake a remotely paused device. Never send one for cleanup.
  if (!maintenance && confirmedPublication(row) === undefined) {
    return { kind: "reapply", orgId: row.org_id };
  }
  return { kind: "ready", row };
}

async function runWithRunningLease<T>(
  host: SandboxHost,
  env: string,
  p: DeviceProviderEntry,
  instance: RunningInstance,
  maintenance: boolean,
  e: Entered,
  fn: (p: TaggedProvider, h: SandboxHandle, signal: AbortSignal, held: Entered) => Promise<T>,
  signal: AbortSignal,
): Promise<IfRunningResult<T>> {
  try {
    const bound = { deviceId: env, lease: e.lease, authority: instance.authority };
    const impl = bindProvider(host, p, bound).impl;
    // abort-any(short): roots are the caller's signal and a per-hold lease signal
    const sig = AbortSignal.any([signal, e.lease.signal]);
    try {
      const handle = maintenance ? bareHandle(e.handle) : e.handle;
      return { kind: "ran", value: await fn(impl, handle, sig, e) };
    } catch (err) {
      if (isFileSystemGoneError(err)) throw await filesGone(host, env, p, e);
      throw err;
    }
  } finally {
    await leave(host, env, e);
  }
}

export async function ifRunningAs<T>(
  host: SandboxHost,
  deviceId: string,
  instance: RunningInstance,
  fn: (p: TaggedProvider, h: SandboxHandle, signal: AbortSignal, held: Entered) => Promise<T>,
  signal: AbortSignal,
): Promise<IfRunningResult<T>> {
  const p = await loadedFor(host, deviceId);
  const env = deviceId;
  const deadline = Date.now() + host.config.get().sandbox.lockWaitSeconds * 1000;
  const token = randomUUID();
  const maintenance = instance.maintenance === true;
  const published = (row: Row) => confirmedPublication(row) !== undefined;
  for (let retry = false; ; retry = true) {
    if (signal.aborted) throw abortReason(signal);
    if (retry && Date.now() >= deadline) throw sandboxBusy();
    // org-filter: deviceId comes from an org-scoped background task row or a kernel-written
    // operation intent, never caller input; the instance row is keyed by its device
    const row = await host.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", env)
      .executeTakeFirst();
    const state = await classifyRunningRow(host, row, p, instance, maintenance);
    if (state.kind === "not_running" || state.kind === "other_instance") return state;
    if (state.kind === "reapply") {
      const result = await host.applyLimitsIfRunning({ deviceId, orgId: state.orgId }, signal);
      if (result === "not_running") return { kind: "not_running", status: "gone" };
      continue;
    }
    const readyRow = state.row;
    // the instance this check saw: its handle plus `created_at` (never `generation`, which
    // every lease bumps)
    const want: Instance = { handle: readyRow.handle, createdAt: readyRow.created_at.getTime() };
    const lease = await host.leases.tryShared(
      env,
      host.config.get().sandbox.maxConcurrentCommands,
      token,
    );
    if (lease) {
      const e = await host.asShared(
        { orgId: readyRow.org_id, deviceId: env },
        p,
        lease,
        (r): r is Row & { handle: SandboxHandle } =>
          host.usable(r, p, null) && isInstance(r, want) && (maintenance || published(r)),
        signal,
      );
      if (e) return runWithRunningLease(host, env, p, instance, maintenance, e, fn, signal);
      // the row changed between the check and the lease: classify it again
      continue;
    }
    const pollMs = host.leases.pollMs;
    if (Date.now() + pollMs > deadline) throw sandboxBusy();
    await sleep(pollMs + Math.floor(Math.random() * pollMs), signal);
  }
}

async function requireStreamProvider(
  host: SandboxHost,
  deviceId: string,
  orgId: string,
): Promise<DeviceProviderEntry> {
  let p: DeviceProviderEntry;
  try {
    p = await host.require(deviceId, orgId);
  } catch (err) {
    if (err instanceof ApiError && err.code === "device.unavailable")
      throw streamUnavailable(err.message);
    if (err instanceof ApiError && err.code === "device.not_found")
      throw new DeviceAccessError("no_device", err.message);
    throw err;
  }
  if (!p.impl.openStream)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot open streams to device services; choose a device on a provider that supports them.",
    );
  return p;
}

async function applyStreamLimits(
  host: SandboxHost,
  orgId: string,
  deviceId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    if ((await host.applyLimitsIfRunning({ orgId, deviceId }, signal)) === "not_running")
      throw streamUnavailable();
  } catch (err) {
    if (err instanceof ApiError && err.code === "device.provider_no_allowlist")
      throw streamUnavailable(err.message);
    throw err;
  }
}

async function bindStreamImpl(
  host: SandboxHost,
  p: DeviceProviderEntry,
  deviceId: string,
  lease: LeaseHandle & { readonly token: string },
  bind: StreamBinder | undefined,
  viewerAuthority: (binding: StreamBinding) => DeviceCallAuthority,
): Promise<{
  streamImpl: Pick<DeviceProvider, "openStream" | "ensureService">;
  isolatedE2b: boolean | undefined;
}> {
  let streamImpl: Pick<DeviceProvider, "openStream" | "ensureService"> = p.impl;
  const isolatedE2b = host.providers.isolatedE2b?.(p);
  if (p.plugin === "device-docker" || isolatedE2b || host.providers.isolatedLocal?.(p)) {
    if (!bind) throw streamUnavailable();
    const holdToken = lease.token;
    const binding = await bind({
      token: holdToken,
      live: () => host.leases.streamHoldLive(deviceId, holdToken),
    });
    streamImpl = bindProvider(host, p, {
      deviceId,
      lease: streamHoldLease(deviceId, lease),
      authority: viewerAuthority(binding),
      stream: binding,
    }).impl;
  }
  return { streamImpl, isolatedE2b };
}

/** Holds the device's running instance for a stream to one of its services. */
export async function holdForStream(
  host: SandboxHost,
  deviceId: string,
  orgId: string,
  signal: AbortSignal,
  bind: StreamBinder | undefined,
  viewerAuthority: (binding: StreamBinding) => DeviceCallAuthority,
): Promise<StreamHold> {
  signal.throwIfAborted();
  const p = await requireStreamProvider(host, deviceId, orgId);
  const impl = p.impl;
  await applyStreamLimits(host, orgId, deviceId, signal);
  const readInstance = () =>
    host.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
  const before = await readInstance();
  if (!before || !host.usable(before, p, null)) throw streamUnavailable();
  const lease = await host.leases.streamHold(deviceId);
  if (!lease) throw streamUnavailable();
  // read again after the hold is recorded: a lifecycle change that finished before it was
  // recorded shows in the row; one that starts later ends the hold
  let after: Row | undefined;
  try {
    after = await readInstance();
  } catch (err) {
    await lease.release();
    throw err;
  }
  const publication = after && confirmedPublication(after);
  if (
    !after ||
    publication === undefined ||
    !host.usable(after, p, null) ||
    after.created_at.getTime() !== before.created_at.getTime()
  ) {
    await lease.release();
    throw streamUnavailable();
  }
  // an open viewer is device use: its last use moves when the hold is taken and when it ends
  const touch = () =>
    host.touchStream(deviceId, orgId).then(
      () => undefined,
      (err: unknown) => host.log.warn("cannot update sandbox last_used_at", { deviceId, err }),
    );
  await touch();
  // abort-any(short): roots are the caller's signal and a per-hold lease signal
  const sig = AbortSignal.any([signal, lease.lost]);
  let released: Promise<void> | undefined;
  const onAbort = () => void release();
  const release = (): Promise<void> => {
    released ??= (async () => {
      sig.removeEventListener("abort", onAbort);
      await lease.release();
      await touch();
    })();
    return released;
  };
  sig.addEventListener("abort", onAbort, { once: true });
  if (sig.aborted) {
    await release();
    throw abortReason(sig);
  }
  let bound: Awaited<ReturnType<typeof bindStreamImpl>>;
  try {
    bound = await bindStreamImpl(host, p, deviceId, lease, bind, viewerAuthority);
  } catch (err) {
    await release();
    throw err;
  }
  // E2B verifies the running service's baseline under the same viewer hold before open.
  const reach = bound.isolatedE2b ? bound.streamImpl : impl;
  const open = bound.streamImpl.openStream;
  if (!open) {
    await release();
    throw streamUnavailable();
  }
  return {
    h: forDispatch(after.handle, publication),
    p: {
      openStream: open.bind(bound.streamImpl),
      declarations: impl.declarations,
      ...(reach.ensureService && { ensureService: reach.ensureService.bind(reach) }),
    },
    signal: sig,
    release,
  };
}

/**
 * A local host can outlive sandbox suspension. Expose only a status read and the exact
 * turn stop, both under one shared lease. The caller gates each dispatch separately.
 */
export async function withTargetStop<T>(
  host: SandboxHost,
  ctx: Pick<SandboxUseContext, "orgId" | "deviceId" | "authority">,
  conversationId: string,
  timeoutMs: number,
  run: (
    instanceId: string,
    running: () => Promise<boolean>,
    stop: () => Promise<Uint8Array>,
  ) => Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  const { deviceId, orgId, authority } = ctx;
  const grant = authorityGrant(authority)?.narrow;
  if (
    grant?.entry !== "conversationTarget" ||
    grant.targetCall !== "stop" ||
    grant.orgId !== orgId ||
    grant.deviceId !== deviceId ||
    grant.plugin !== "local-agents" ||
    grant.owner.conversationId !== conversationId ||
    !(await grant.live())
  )
    throw new Error("Invalid local turn stop authority");
  const current = await host.currentInstance(deviceId);
  if (!current) return;
  const invoke = async (p: TaggedProvider, h: SandboxHandle, sig: AbortSignal) => {
    const name = "local-agents.agents";
    const status = p.serviceStatus?.bind(p);
    const request = p.serviceRequest?.bind(p);
    if (!status || !request) throw deviceUnavailable(grant.provider);
    const body = new TextEncoder().encode(JSON.stringify({ op: "stop", conversationId }));
    return run(
      h.id,
      async () => (await status(h, name, sig)).state === "running",
      () => request(h, name, body, { timeoutMs, signal: sig }),
    );
  };
  const result = await host.ifRunning(
    deviceId,
    { createdAt: current.createdAt, maintenance: true, authority },
    invoke,
    signal,
  );
  if (result.kind === "ran") return result.value;
  if (
    result.kind !== "not_running" ||
    result.status !== "suspended" ||
    grant.provider !== LOCAL_DEVICE_PROVIDER
  )
    return;
  const lease = await host.leases.acquireShared(
    deviceId,
    host.config.get().sandbox.maxConcurrentCommands,
    signal,
    host.config.get().sandbox.lockWaitSeconds * 1000,
  );
  try {
    const row = await host.readRow(ctx);
    if (
      !row?.handle ||
      row.provider !== grant.provider ||
      row.created_at.getTime() !== current.createdAt.getTime() ||
      (row.status !== "suspended" && row.status !== "running")
    )
      return;
    const found = await host.require(deviceId, orgId);
    if (found.plugin !== grant.provider || !(await grant.live()))
      throw deviceUnavailable(grant.provider);
    const p = bindProvider(host, found, { deviceId, lease, authority });
    // abort-any(rare): one owner-requested turn stop under a shared lease
    const sig = AbortSignal.any([signal, lease.signal]);
    sig.throwIfAborted();
    const answer = await invoke(p.impl, bareHandle(row.handle), sig);
    if (!(await lease.renew())) throw new SandboxLockLostError(deviceId);
    sig.throwIfAborted();
    return answer;
  } finally {
    await lease.release();
  }
}

/**
 * A local machine accepts an exact host stop during suspension.
 */
export async function stopSuspendedLocalHost(
  host: SandboxHost,
  ctx: SandboxUseContext,
  expected: HostServiceStop,
  signal: AbortSignal,
): Promise<boolean> {
  const before = await host.readRow(ctx);
  if (before?.status !== "suspended" || before.provider !== LOCAL_DEVICE_PROVIDER) return false;
  const lease = await host.leases.acquireShared(
    ctx.deviceId,
    host.config.get().sandbox.maxConcurrentCommands,
    signal,
    host.config.get().sandbox.lockWaitSeconds * 1000,
  );
  try {
    const row = await host.readRow(ctx);
    if (row?.status !== "suspended") return false;
    const found = await host.require(ctx.deviceId, ctx.orgId);
    if (row.provider !== LOCAL_DEVICE_PROVIDER || found.plugin !== row.provider || !row.handle)
      throw deviceUnavailable(row.provider);
    const p = bindProvider(host, found, {
      deviceId: ctx.deviceId,
      lease,
      authority: WORKER_AUTHORITY,
    });
    if (!p.impl.stopHostService) throw deviceUnavailable(row.provider);
    // abort-any(rare): one exact stop during local service retirement
    const sig = AbortSignal.any([signal, lease.signal]);
    sig.throwIfAborted();
    const receipt = await p.impl.stopHostService(bareHandle(row.handle), { ...expected }, sig);
    parseHostServiceStop(receipt, expected);
    if (!(await lease.renew())) throw new SandboxLockLostError(ctx.deviceId);
    sig.throwIfAborted();
    return true;
  } finally {
    await lease.release();
  }
}

/**
 * Owner browse scopes never manufacture a conversation or Full consent.
 */
export async function withBrowse<T>(
  host: SandboxHost,
  ctx: {
    orgId: string;
    deviceId: string;
    accountId: string;
    authority?: DeviceCallAuthority | undefined;
  },
  fn: (p: SandboxBrowse, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  narrow?: { readRoots: readonly string[] },
): Promise<T> {
  await host.authority.resolveBrowse(ctx, signal, narrow);
  const row = await host.readRow(ctx);
  if (!row) throw deviceNotRunning();
  await host.require(ctx.deviceId, ctx.orgId);
  const result = await ifRunningAs(
    host,
    ctx.deviceId,
    {
      createdAt: row.created_at,
      authority: ctx.authority,
    },
    async (provider, h, sig) => {
      const { list, scan } = provider;
      if (!list || !scan)
        throw new SandboxScopeDeniedError("Owner browsing is unavailable on this provider");
      const check = async (path: string, s: AbortSignal) => {
        // abort-any(short): one browse request under this hold
        const combined = AbortSignal.any([sig, s]);
        // Lease-fenced browsing checks the enrolled device and its publication.
        const { rules, readRoots } = await runOutsideTransaction(() =>
          host.operationIntents.browse(
            ctx,
            combined,
            verifyPublication(host, ctx, h, provider),
            narrow,
          ),
        );
        if (
          posix.normalize(path) !== path ||
          !readRoots.some(
            (root) => path === root || path.startsWith(root === "/" ? root : `${root}/`),
          )
        )
          throw new SandboxScopeDeniedError("The path is outside the authorized browse roots");
        combined.throwIfAborted();
        return { rules, combined };
      };
      return fn(
        {
          stat: async (path, s) => {
            const { rules, combined } = await check(path, s);
            return provider.stat(h, { path, rules }, combined);
          },
          list: async (path, opts) =>
            list.call(provider, h, path, {
              limit: opts.limit,
              signal: (await check(path, opts.signal)).combined,
            }),
          scan: async (base, opts) =>
            scan.call(provider, h, base, { signal: (await check(base, opts.signal)).combined }),
        },
        sig,
      );
    },
    signal,
  );
  if (result.kind !== "ran") throw deviceNotRunning();
  return result.value;
}

/**
 * A `write_base` or `git_root` kernel read on the instance the device runs now.
 */
async function withRunningKernelRead<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  read: KernelReadInvocation,
  fn: (h: SandboxHandle, p: HeldProvider, info: SandboxUseInfo, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const p = await host.require(ctx.deviceId, ctx.orgId);
  const row = await host.readRow(ctx);
  if (!host.usable(row, p, null)) throw new KernelReadInstanceNotRunning();
  const result = await ifRunningAs(
    host,
    ctx.deviceId,
    { createdAt: row.created_at, authority: ctx.authority },
    (_tagged, h, sig, held) =>
      fn(
        h,
        kernelReadProvider(host, held, ctx, p, read, sig),
        { fresh: false, restarted: false, roots: rootsOf(h) },
        sig,
      ),
    signal,
  );
  if (result.kind !== "ran") throw new KernelReadInstanceNotRunning();
  return result.value;
}

/**
 * A kernel read of the device on behalf of a run (permission activation L2).
 */
export async function runKernelRead<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  read: KernelReadInvocation,
  fn: (h: SandboxHandle, p: HeldProvider, info: SandboxUseInfo, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const c = read.claim;
  if (
    (read.purpose !== "project_root" &&
      read.purpose !== "write_base" &&
      read.purpose !== "git_root") ||
    c.orgId !== ctx.orgId ||
    c.conversationId !== ctx.holderConversationId ||
    c.runId !== ctx.actor.runId ||
    ctx.actor.conversationId !== ctx.holderConversationId
  )
    throw new SandboxScopeDeniedError("The kernel read does not match its run");
  if (read.purpose === "project_root")
    return withSandboxUse(host, ctx, { kind: "kernelRead", read, fn }, signal);
  return withRunningKernelRead(host, ctx, read, fn, signal);
}

/**
 * The nearest git root of each of `dirs` on a device with an owner.
 */
export async function nearestGitRoots(
  host: SandboxHost,
  ctx: SandboxUseContext,
  claim: Readonly<ExecutionClaim>,
  dirs: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const dir of dirs) {
    const root = await host.runKernelRead(
      ctx,
      { claim, purpose: "git_root", dir },
      async (h, p, _info, sig) => {
        for (const candidate of gitRootCandidates(dir))
          if ((await p.stat(h, `${candidate}/.git`, sig)) !== null) return candidate;
        return null;
      },
      signal,
    );
    if (root !== null) found.set(dir, root);
  }
  return found;
}
