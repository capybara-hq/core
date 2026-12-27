import { randomUUID } from "node:crypto";
import {
  isSandboxGoneError,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import type { ApiError } from "../../errors.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import { type SandboxLease, sandboxBusy } from "../leases.js";
import type { DeviceLimits } from "../modes.js";
import type { RevokedIncarnation } from "../operation-intents.js";
import { killTag } from "../operation-revoke.js";
import type { DeviceProviderEntry } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  abortReason,
  bareHandle,
  confirmedPublication,
  deviceFilesLost,
  forDispatch,
  incarnationOf,
  mustApply,
  sleep,
  unsupportedNetwork,
} from "./helpers.js";
import { bindProvider } from "./policy-status.js";
import {
  type Entered,
  HOLDER_TTL_MARGIN_MS,
  INLINE_REVOKE_LIMIT,
  type Instance,
  MAINTENANCE_CALL_TIMEOUT_MS,
  type Row,
  type SandboxHost,
} from "./types.js";

async function clearIntent(host: SandboxHost, env: string, token: string): Promise<void> {
  await host.leases
    .clearIntent(env, token)
    .catch((err: unknown) => host.log.warn("cannot clear sandbox intent", { deviceId: env, err }));
}

async function tryEnterShared(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  token: string,
  ready: (row: Row | undefined) => row is Row & { handle: SandboxHandle },
  wantNow: () => Promise<DeviceLimits>,
  state: { intent: boolean; want: DeviceLimits },
  signal: AbortSignal,
): Promise<Entered | null> {
  const env = ctx.deviceId;
  const lease = await host.leases.tryShared(
    env,
    host.config.get().sandbox.maxConcurrentCommands,
    token,
  );
  if (!lease) return null;
  if (state.intent) await clearIntent(host, env, token);
  state.intent = false;
  // Read again under the lease. Even a successful first attempt can race a narrowing.
  try {
    state.want = await wantNow();
  } catch (err) {
    await lease.release();
    throw err;
  }
  return host.asShared(ctx, p, lease, ready, signal);
}

async function waitForLeasePoll(
  host: SandboxHost,
  env: string,
  waitStart: number,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  const pollMs = host.leases.pollMs;
  if (Date.now() + pollMs > deadline) {
    host.log.info("sandbox lease wait gave up: the device stayed busy", {
      deviceId: env,
      waitedMs: Date.now() - waitStart,
    });
    throw sandboxBusy();
  }
  try {
    await sleep(pollMs + Math.floor(Math.random() * pollMs), signal);
  } catch (err) {
    if (signal.aborted)
      host.log.info("sandbox lease wait aborted", {
        deviceId: env,
        waitedMs: Date.now() - waitStart,
      });
    throw err;
  }
}

/**
 * Becomes a holder: loops until it has a shared lease on a running instance, or `sandbox.busy`.
 */
export async function enter(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  signal: AbortSignal,
  gone: Instance | null,
  wantNow: () => Promise<DeviceLimits>,
): Promise<Entered> {
  const env = ctx.deviceId;
  const waitStart = Date.now();
  const deadline = waitStart + host.config.get().sandbox.lockWaitSeconds * 1000;
  const token = randomUUID();
  const state = { intent: false, want: await wantNow() };
  try {
    for (let waited = false; ; waited = true) {
      if (signal.aborted) throw abortReason(signal);
      if (waited) state.want = await wantNow();
      const row = await host.readRow(ctx);
      // an instance whose mode or network must change goes through the exclusive lease
      const ready = (r: Row | undefined): r is Row & { handle: SandboxHandle } =>
        host.usable(r, p, gone) && !unsupportedNetwork(p, state.want) && !mustApply(r, state.want);
      if (ready(row) && !(await host.mustRetire(row, p))) {
        const e = await tryEnterShared(host, ctx, p, token, ready, wantNow, state, signal);
        if (e) return e;
      } else {
        const lease = await host.leases.tryExclusive(env, { token, intent: true });
        state.intent = lease === null;
        if (lease) return await asExclusive(host, ctx, p, lease, gone, signal);
      }
      await waitForLeasePoll(host, env, waitStart, deadline, signal);
    }
  } catch (err) {
    if (state.intent) await clearIntent(host, env, token);
    throw err;
  }
}

/**
 * Under a just-taken shared lease: confirms the row is still `accept`ed (else releases and
 * returns null), records the holder and revokes crashed holders' operations exactly.
 */
export async function asShared(
  host: SandboxHost,
  ctx: { orgId: string; deviceId: string },
  p: DeviceProviderEntry,
  lease: SandboxLease,
  accept: (row: Row | undefined) => row is Row & { handle: SandboxHandle },
  signal: AbortSignal,
): Promise<Entered | null> {
  const env = ctx.deviceId;
  try {
    const row = await host.readRow(ctx);
    if (!accept(row) || (await host.mustRetire(row, p))) {
      await lease.release();
      return null;
    }
    // Lease-fenced admission compares the generation read under this shared lease.
    const committed = await runOutsideTransaction(() =>
      host.claimSharedGeneration(env, ctx.orgId, row.generation),
    );
    if (!committed) {
      await lease.release();
      return null;
    }
    const publication = confirmedPublication(row);
    const handle =
      publication !== undefined ? forDispatch(row.handle, publication) : bareHandle(row.handle);
    await register(host, env, lease.token);
    // other holders (any conversation of the device) may be running: only the dead holders'
    // own operations are revoked, exactly
    await takeOver(host, env, incarnationOf(row), handle, p, signal, lease);
    return {
      lease,
      generation: committed.generation,
      handle,
      createdAt: row.created_at.getTime(),
      fsResets: row.fs_resets,
      info: { fresh: false, restarted: false },
    };
  } catch (err) {
    await unregister(host, env, lease.token);
    await lease.release();
    throw err;
  }
}

/**
 * Under a just-taken exclusive lease: makes the instance run, revokes what crashed holders left,
 * then downgrades to a shared lease.
 */
export async function asExclusive(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  lease: SandboxLease,
  gone: Instance | null,
  signal: AbortSignal,
): Promise<Entered> {
  const env = ctx.deviceId;
  // making the instance run acts for the use's actor under the exclusive lease
  p = bindProvider(host, p, { deviceId: env, lease, authority: ctx.authority });
  // abort-any(rare): once per sandbox revoke
  const sig = AbortSignal.any([signal, lease.signal]);
  try {
    const s = await host.ensure(ctx, p, lease, sig, gone);
    // Reports use the stored instance identity. Only dispatch carries the network fence.
    const dispatchHandle = forDispatch(s.handle, s.publication ?? s.fence.gen);
    // the dead holders' records are forgotten only after their revocation is owed (on a fresh
    // instance too: their intents still name them); a resume delivers what `ensure` revoked
    await takeOver(
      host,
      env,
      { provider: p.plugin, generation: String(s.createdAt) },
      dispatchHandle,
      p,
      signal,
      lease,
      s.resumed === true,
    );
    // Lease-fenced report refresh checks the live device and provider under lock.
    if (s.resumed === true && p.plugin !== "device-e2b")
      await runOutsideTransaction(() =>
        host.reports.refresh(p, { deviceId: env, orgId: ctx.orgId, handle: s.handle }, sig, lease),
      );
    const shared = await lease.downgrade();
    await register(host, env, shared.token);
    // Lease-fenced E2B reports check the live device under a shared lease after downgrade.
    if (p.plugin === "device-e2b" && (s.info.fresh || s.resumed))
      await runOutsideTransaction(() =>
        host.reports.refresh(
          p,
          { deviceId: env, orgId: ctx.orgId, handle: s.handle },
          shared.signal,
        ),
      );
    return {
      lease: shared,
      generation: s.fence.gen,
      handle: dispatchHandle,
      createdAt: s.createdAt,
      fsResets: s.fsResets,
      info: s.info,
    };
  } catch (err) {
    await unregister(host, env, lease.token);
    // releases the lease in whatever kind it has now (also after a downgrade)
    await lease.release();
    throw err;
  }
}

/** Ends a holder: unregisters it before releasing its lease, then moves `last_used_at` forward. */
export async function leave(host: SandboxHost, env: string, e: Entered): Promise<void> {
  await unregister(host, env, e.lease.token);
  await e.lease.release();
  await host
    .touchInstance(env)
    .catch((err: unknown) =>
      host.log.warn("cannot update sandbox last_used_at", { deviceId: env, err }),
    );
}

export async function register(host: SandboxHost, env: string, token: string): Promise<void> {
  const ttl = host.config.get().sandbox.limits.maxCommandSeconds * 1000 + HOLDER_TTL_MARGIN_MS;
  await host.leases
    .registerHolder(env, token, ttl)
    .catch((err: unknown) => host.log.warn("cannot record sandbox holder", { deviceId: env, err }));
}

export async function unregister(host: SandboxHost, env: string, token: string): Promise<void> {
  await host.leases
    .unregisterHolder(env, token)
    .catch((err: unknown) =>
      host.log.warn("cannot clear sandbox holder record", { deviceId: env, err }),
    );
}

/**
 * Ruling R24: an operation on the held instance `e` found its file system gone.
 */
export async function filesGone(
  host: SandboxHost,
  env: string,
  p: DeviceProviderEntry,
  e: Entered,
): Promise<ApiError> {
  host.log.warn("device file system is gone at the provider; its files are lost", {
    deviceId: env,
    provider: p.plugin,
  });
  try {
    await host.markFilesLost(env, e.createdAt);
  } catch (err) {
    host.log.warn("cannot record lost device files", { deviceId: env, err });
  }
  return deviceFilesLost();
}

/**
 * The crashed holders' cleanup (permission runtime cutover B-1).
 */
async function takeOver(
  host: SandboxHost,
  env: string,
  instance: RevokedIncarnation,
  handle: SandboxHandle,
  p: DeviceProviderEntry,
  signal: AbortSignal,
  lease: SandboxLease,
  delivered = false,
): Promise<void> {
  const dead = await oweDeadHolders(host, env);
  if (dead.length === 0 && !delivered) return;
  // abort-any(rare): once per sandbox revoke
  const sig = AbortSignal.any([signal, lease.signal]);
  if (dead.length > 0) {
    try {
      // Lease-fenced cleanup targets only outstanding operations of dead holder tokens.
      await runOutsideTransaction(() => host.operationIntents.revokeHolders(env, dead));
      host.log.info(
        "sandbox taken over from a holder that did not finish; its operations revoked",
        {
          deviceId: env,
        },
      );
    } catch (err) {
      if (sig.aborted) throw err;
      host.log.warn("cannot revoke a crashed sandbox holder's operations now; a worker retries", {
        deviceId: env,
        err,
      });
    }
  }
  await deliverRevocations(host, env, instance, handle, p, sig);
}

async function oweDeadHolders(host: SandboxHost, env: string): Promise<string[]> {
  let dead: string[];
  try {
    dead = await host.leases.deadHolders(env);
  } catch (err) {
    host.log.warn("cannot read sandbox holder records", { deviceId: env, err });
    return [];
  }
  if (dead.length === 0) return [];
  try {
    // Lease-fenced recovery owes revocation by device and dead token before forgetting it.
    await runOutsideTransaction(() => host.operationIntents.oweHolderRevocations(env, dead));
  } catch (err) {
    host.log.warn("cannot owe a crashed sandbox holder's revocation; the next acquirer will", {
      deviceId: env,
      err,
    });
    return [];
  }
  await host.leases
    .forgetHolders(env, dead)
    .catch((err: unknown) =>
      host.log.warn("cannot clear crashed sandbox holder records", { deviceId: env, err }),
    );
  return dead;
}

/** Inline delivery only accelerates durable jobs. The worker settles background tasks. */
async function deliverRevocations(
  host: SandboxHost,
  env: string,
  instance: RevokedIncarnation,
  handle: SandboxHandle,
  p: DeviceProviderEntry,
  signal: AbortSignal,
): Promise<void> {
  const owed = await host.operationIntents.owedRevocations(env, instance, INLINE_REVOKE_LIMIT);
  for (const row of owed) {
    try {
      if (row.legacy || row.instance_id !== handle.id || p.plugin !== row.provider) continue;
      const original = await host.operationIntents.originalHandle(row);
      // abort-any(rare): once per owed command stop
      await killTag(
        p.impl,
        original,
        row.tag,
        AbortSignal.any([signal, AbortSignal.timeout(MAINTENANCE_CALL_TIMEOUT_MS)]),
      );
      await host.operationIntents.verifyReply(row);
      if (row.method === "exec")
        // Lease-fenced stop proof acknowledges only the matching pending revocation.
        await runOutsideTransaction(() =>
          host.operationIntents.acknowledgeRevocation(row, "stopped"),
        );
    } catch (err) {
      if (signal.aborted || isSandboxGoneError(err)) throw err;
      host.log.warn("The command stop remains owed", {
        deviceId: env,
        operationId: row.operation_id,
        err,
      });
    }
  }
}

/** Private-host revocation requires every issued tag to be durably stopped. */
export async function killTags(
  host: SandboxHost,
  orgId: string,
  deviceId: string,
  tags: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  let incomplete = false;
  for (const tag of new Set(tags)) {
    signal.throwIfAborted();
    try {
      const row = await host.operationIntents.byTag(orgId, deviceId, tag);
      if (row.revoke_acknowledged || row.owner_acknowledged_uncertain) continue;
      const entry = host.providers.forDevice(row.provider);
      if (!entry || entry.plugin !== row.provider || row.legacy)
        throw new Error("The original provider is unavailable");
      await killTag(entry.impl, await host.operationIntents.originalHandle(row), row.tag, signal);
      await host.operationIntents.verifyReply(row);
      if (row.method === "exec")
        // Lease-fenced stop proof survives takeover for the exact revoked operation.
        await runOutsideTransaction(() =>
          host.operationIntents.acknowledgeRevocation(row, "stopped"),
        );
    } catch {
      incomplete = true;
    }
  }
  if (incomplete)
    throw new SandboxOperationOutcomeUnknownError("One or more command stops remain unconfirmed");
}

/**
 * The owed revocation job of one crashed holder (`sandbox-holder-revoke`).
 */
export async function revokeDeadHolder(
  host: SandboxHost,
  deviceId: string,
  token: string,
  orgId: string,
): Promise<void> {
  await host.operationIntents.revokeHolders(deviceId, [token], orgId);
}
