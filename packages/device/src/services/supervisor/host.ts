import {
  deviceServiceFilesDigest,
  type HostServiceStop,
  SandboxScopeDeniedError,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../../boot-id.js";
import { validHostPath } from "../../consent/consent-store.js";
import { HOST_DIGEST_RE, HostConsentNeededError } from "../host-consent.js";
import type { Placements } from "../placements.js";
import { stopHostForExit } from "./exit.js";
import { sendTreeStop } from "./transport.js";
import {
  type DispatchCut,
  hostUnsupported,
  type LocalServiceSpec,
  type Running,
  SERVICE_STOP_GRACE_MS,
  ServiceFilesNeededError,
  ServiceSpecError,
  type ServiceSupervisorOptions,
  type SupervisorContext,
} from "./types.js";

/**
 * The digest a host start runs (the SDK digest of the files sent, else the ensure's
 * `filesDigest`, which must then be one), and the corresponding consent question.
 */
export function buildHostQuestion(
  o: ServiceSupervisorOptions,
  spec: LocalServiceSpec,
  filesDigest: string | undefined,
): { service: { digest: string } } {
  const consent = o.hostConsent;
  if (!consent || !o.hostLauncher?.()) throw hostUnsupported();
  // the entry is shown to the owner: host paths keep to a conservative set of characters
  for (const path of [spec.entry, ...Object.keys(spec.files ?? {})])
    if (!validHostPath(path))
      throw new ServiceSpecError(
        `A host service path may use only letters, digits and . _ - / @ + (at most 200): ${JSON.stringify(path)}`,
      );
  if (filesDigest !== undefined && !HOST_DIGEST_RE.test(filesDigest))
    throw new ServiceSpecError(
      "A host service's filesDigest must be the SDK digest of its files (sha256:<64 hex>)",
    );
  const sent = spec.files ? deviceServiceFilesDigest(spec.files) : undefined;
  if (sent !== undefined && filesDigest !== undefined && sent !== filesDigest)
    throw new ServiceSpecError(
      `The host service ${spec.name}'s filesDigest ${filesDigest} is not the digest of its files (${sent})`,
    );
  // only the files are consented: env could make them load other code (NODE_OPTIONS, NODE_PATH,
  // DYLD_*, PATH, HOME), so a host service takes none from the request
  if (spec.env !== undefined && Object.keys(spec.env).length > 0)
    throw new ServiceSpecError(
      `A host service takes no env from the request (got ${Object.keys(spec.env).sort().join(", ")}); it runs with the owner's login environment`,
    );
  const digest = sent ?? filesDigest;
  if (digest === undefined) throw new ServiceFilesNeededError(spec.name, "no files and no digest");
  return { service: { digest } };
}

export function requireHostConsent(
  o: ServiceSupervisorOptions,
  name: string,
  digest: string | undefined,
): void {
  if (!digest) throw new SandboxScopeDeniedError("Host files could not be verified");
  if (!o.hostConsent) throw hostUnsupported();
  const reason = o.hostConsent.refusal();
  if (reason) throw new HostConsentNeededError(name, digest, reason);
}

/**
 * Whether a running host service may keep running: host services are on and the owner approved
 * exactly the files it runs (a consent file that cannot be read says no).
 */
export function hostConsentHolds(o: ServiceSupervisorOptions, name: string, r: Running): boolean {
  return (
    !!o.hostConsent &&
    !!r.hostBinding &&
    o.hostConsent.binding() === r.hostBinding &&
    r.hostLaunch?.approvedDigest(name, r.filesDigest) === true
  );
}

// Caller holds the service queue. Only stop controls bypass the withdrawn ceiling.
export async function withdrawHostService(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  signal: AbortSignal,
  graceMs = SERVICE_STOP_GRACE_MS,
): Promise<void> {
  r.stopping = true;
  r.hostLaunch?.retire();
  if (ctx.exit) return stopHostForExit(ctx, name, r, signal, ctx.exit, graceMs);
  try {
    const b = ctx.placements.read(name);
    if (!b) throw Error("Missing host placement");
    let pending = false;
    const stops: TreeStop[] = [];
    // Fence all reserved queues before the first potentially blocking dial.
    for (const treeId of b.pending) {
      const tree = { service: name, placementId: b.placementId, treeId };
      try {
        if (!ctx.placements.fence(tree) && !ctx.placements.recover(tree)) stops.push(tree);
      } catch {
        pending = true;
      }
    }
    // Each worker claims one tree synchronously. A stalled exchange holds only its own slot.
    const remaining = stops.values();
    const worker = async () => {
      for (const tree of remaining) {
        try {
          signal.throwIfAborted();
          await sendTreeStop(ctx, r, tree, signal);
        } catch {
          // An interrupted exchange may have already produced an exact receipt.
          try {
            if (ctx.placements.recover(tree)) continue;
          } catch {}
          pending = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, stops.length) }, worker));
    if (pending) throw Error("Host tree cleanup pending");
  } finally {
    await r.proc.stop(graceMs);
    await r.gone;
  }
}

/**
 * What the cut owns of a running host. `outside`: the cut never published to it, or nothing is
 * owed there. `owned`: every pending tree was attempted, and only under the cut's generation.
 * `refused`: a tree without an attempted write (a bare reservation, another program's record)
 * or with an attempt under another connection's generation leaves the process owned by work
 * the cut cannot stop.
 */
export function evaluateCutScope(
  placements: Placements,
  name: string,
  r: Running,
  cut: DispatchCut,
): "outside" | "owned" | "refused" {
  if (!cut.dirs.has(r.stateDir)) return "outside";
  const b = placements.read(name);
  if (!b) return "refused";
  if (!b.pending.length) return "outside";
  const owned = b.pending.every((treeId) => {
    const attempts = placements.attempts({
      service: name,
      placementId: b.placementId,
      treeId,
    });
    return attempts.length > 0 && attempts.every((generation) => generation === cut.generation);
  });
  return owned ? "owned" : "refused";
}

export class MissingStopReceipt extends Error {}

export function recoverPlacementStops(placements: Placements, name: string): void {
  const b = placements.requireExit(name);
  const pending = b.pending.length && placements.drain(name, "fence").pending.length;
  if (pending) throw new MissingStopReceipt("Host tree cleanup pending");
  // A previous rename may be visible even if its parent directory was never synced.
  if (!b.pending.length) placements.syncPlacement(name);
  placements.clearExitDiagnostic(name);
}

// The gateway authenticates machineId before delivery. Only the installed
// placement or its verified predecessor can echo this tuple.
export async function stopSingleHost(
  ctx: SupervisorContext,
  stop: HostServiceStop,
  signal: AbortSignal,
): Promise<HostServiceStop> {
  const { service: name, placementId } = stop;
  return ctx.serialize(name, async () => {
    signal.throwIfAborted();
    const bucket = ctx.placements.read(name);
    const original = bucket?.retired === placementId ? bucket.retiredMachineId : bucket?.machineId;
    if (original && original !== stop.machineId) throw Error("Wrong host enrollment");
    if (bucket?.retired === placementId) return stop;
    if (bucket?.retiredCurrent && bucket.placementId === placementId) {
      ctx.placements.retire(name, placementId);
      return stop;
    }
    if (!bucket || bucket.placementId !== placementId) throw Error("Unverified host placement");
    const r = ctx.running.get(name);
    if (r?.spec.host) await ctx.withdraw(name, r, signal);
    else if (!ctx.o.verifyHostExit) throw Error("Host exit evidence unavailable");
    signal.throwIfAborted();
    if (ctx.o.verifyHostExit && !(await ctx.o.verifyHostExit(name)))
      throw Error("Host placement exit pending");
    signal.throwIfAborted();
    ctx.recoverStops(name);
    ctx.placements.retire(name, placementId);
    return stop;
  });
}

async function verifyAndRecoverHostSweep(
  ctx: SupervisorContext,
  signal: AbortSignal,
): Promise<void> {
  const names = ctx.placements.names();
  const occupants = () =>
    names.map((name) => [ctx.running.get(name), ctx.starting.get(name)] as const);
  const before = occupants();
  if (ctx.o.verifyHostExit && !(await ctx.o.verifyHostExit())) throw Error("Host sweep pending");
  // The scan yielded. A placement whose instance or queue changed meanwhile, or one
  // added meanwhile, is not covered by it.
  signal.throwIfAborted();
  const after = occupants();
  if (
    ctx.placements.names().some((name) => !names.includes(name)) ||
    after.some(([r, s], i) => r !== before[i]?.[0] || s !== before[i]?.[1])
  )
    throw Error("Host sweep pending");
  for (const name of names) ctx.recoverStops(name);
}

/**
 * Stops every host service. With `cut` (the fallback of a failed dispatch invalidation) it acts
 * only for the outgoing connection ({@link evaluateCutScope}): starts are not aborted, hosts the
 * cut does not own keep running, a host with unattributed or mixed trees keeps its debt pending
 * and is reported, and no global verification or recovery runs.
 */
export async function stopAllHosts(
  ctx: SupervisorContext,
  signal: AbortSignal,
  cut?: DispatchCut,
): Promise<void> {
  // The fallback's own dispatch is already discarded. A dispatch published since (from a
  // reentrant warning) belongs to another connection.
  if (!cut) {
    ctx.discardDispatchForHostStop();
    for (const { ctl, host } of ctx.startCtl.values()) if (host) ctl.abort();
  }
  await Promise.allSettled([...ctx.starting.values()]);
  const results = await Promise.allSettled(
    [...ctx.running]
      .filter(([, r]) => r.spec.host)
      .map(([name, r]) =>
        ctx.serialize(name, async () => {
          if (ctx.running.get(name) !== r) return;
          // Checked synchronously before withdraw marks the instance stopping: nothing is
          // fenced, exchanged or stopped for work the cut cannot prove it owns.
          const scope = cut ? evaluateCutScope(ctx.placements, name, r, cut) : "owned";
          if (scope === "outside") return;
          if (scope === "refused") throw Error("Host tree attribution incomplete");
          await ctx.withdraw(name, r, signal);
        }),
      ),
  );
  signal.throwIfAborted();
  if (cut) {
    // Each owned host already settled its trees by exact receipt and waited for its exit. A
    // global sweep or recovery would reach hosts and records the cut does not own.
    if (results.some((r) => r.status === "rejected")) throw Error("Host cleanup pending");
    return;
  }
  await verifyAndRecoverHostSweep(ctx, signal);
  if (results.some((r) => r.status === "rejected")) throw Error("Host cleanup pending");
}

// Inspect only already recorded obligations. Never fence an ID from a challenge.
export function checkDebtExit(
  ctx: SupervisorContext,
  machineId: string,
  work: { service: string; placementId: string; treeId?: string },
): boolean {
  const { service: name, placementId, treeId } = work;
  const b = ctx.placements.read(name);
  if (!b) return false;
  const boot = currentBootId()?.toLowerCase();
  if (!boot) return false;
  if (b.retired === placementId && b.retiredMachineId === machineId)
    return b.retiredBootId === boot && treeId === undefined;
  if (b.bootId !== boot) return false;
  if (
    b.placementId !== placementId ||
    b.machineId !== machineId ||
    ctx.running.has(name) ||
    ctx.starting.has(name) ||
    b.launch !== "exited"
  )
    return false;
  if (treeId !== undefined) {
    if (b.stopped.includes(treeId)) return true;
    if (!b.pending.includes(treeId)) return false;
    const tree = { service: name, placementId, treeId };
    return ctx.placements.fence(tree) || ctx.placements.recover(tree);
  }
  ctx.recoverStops(name);
  ctx.placements.retire(name, placementId);
  return true;
}

export async function stopRevokedHosts(ctx: SupervisorContext): Promise<void> {
  const revoked = [...ctx.running].filter(
    ([name, r]) => r.spec.host === true && !ctx.starting.has(name) && !ctx.hostHolds(name, r),
  );
  await Promise.all(
    revoked.map(async ([name, r]) => {
      if (ctx.running.get(name) !== r) return;
      await ctx.serialize(name, async () => {
        if (ctx.running.get(name) === r) await ctx.withdraw(name, r, AbortSignal.timeout(30000));
      });
    }),
  );
  if (![...ctx.running.values()].some((r) => r.spec.host === true)) ctx.unwatchHostConsent();
}

async function reconcileFailedHostStops(
  ctx: SupervisorContext,
  closing: [string, Running][],
  results: PromiseSettledResult<void>[],
  signal: AbortSignal,
): Promise<void> {
  // A live exit can lose its process table during shutdown. After every stop
  // has settled, reconcile that exact launch through the restart path. A
  // missing record, another launch or a failed sweep cannot discharge it.
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") continue;
    const service = closing[index];
    if (!service?.[1].spec.host || !ctx.o.verifyHostExit) throw result.reason;
    const [name, r] = service;
    const prior = ctx.placements.read(name)?.launch;
    if (
      typeof prior !== "object" ||
      prior.token !== r.hostLaunch?.token ||
      ctx.running.has(name) ||
      ctx.starting.has(name) ||
      !r.stopping ||
      signal.aborted ||
      ctx.recoveringLaunches.has(prior.token)
    )
      throw result.reason;
    // The scan yields. Another round that observed the same failed launch may
    // not recover it while this one runs; once it confirmed the exit, the
    // launch is no longer the object that round would need.
    ctx.recoveringLaunches.add(prior.token);
    let verified = false;
    try {
      verified = await ctx.o.verifyHostExit(name);
    } finally {
      ctx.recoveringLaunches.delete(prior.token);
    }
    if (!verified || ctx.running.has(name) || ctx.starting.has(name) || signal.aborted)
      throw result.reason;
    ctx.placements.requireExit(name);
  }
}

async function sweepRemainingHostPlacements(
  ctx: SupervisorContext,
  signal: AbortSignal,
): Promise<void> {
  // A previous failed stop may already have removed its running entry.
  for (const name of ctx.placements.names()) {
    const bucket = ctx.placements.read(name);
    if (typeof bucket?.launch !== "object") {
      if (bucket?.pending.length) ctx.recoverStops(name);
      else if (ctx.exit && bucket?.launch === "exited") ctx.placements.clearExitDiagnostic(name);
      continue;
    }
    signal.throwIfAborted();
    const idle = () => !ctx.running.has(name) && !ctx.starting.has(name);
    if (!idle() || !ctx.o.verifyHostExit || !(await ctx.o.verifyHostExit(name)) || !idle())
      throw Error("Host exit unverified");
    signal.throwIfAborted();
    ctx.recoverStops(name);
  }
}

/**
 * Stops every sandboxed service (a new instance, a machine stop) and, with `includeHost`, every
 * host service too (the program's end). Host services outlive the sandbox's lifecycle: an idle
 * suspension, a new generation or a machine stop never ends them (local agents spec, call 5).
 */
export async function stopAllServices(
  ctx: SupervisorContext,
  opts: { includeHost: boolean; signal?: AbortSignal },
): Promise<void> {
  if (opts.includeHost) ctx.discardDispatchForHostStop();
  const signal = opts.signal ?? AbortSignal.timeout(30_000);
  for (const { ctl, host } of ctx.startCtl.values())
    if (opts.includeHost || !host) ctl.abort(new Error("Device services were stopped"));
  await Promise.allSettled([...ctx.starting.values()]);
  const closing = [...ctx.running].filter(([, r]) => opts.includeHost || !r.spec.host);
  const results = await Promise.allSettled(
    closing.map(([name, r]) =>
      r.spec.host
        ? ctx.serialize(name, async () => {
            if (ctx.running.get(name) === r) await ctx.withdraw(name, r, signal);
          })
        : ctx.stop(name, signal),
    ),
  );
  if (opts.includeHost) ctx.unwatchHostConsent();
  await reconcileFailedHostStops(ctx, closing, results, signal);
  if (opts.includeHost) await sweepRemainingHostPlacements(ctx, signal);
}
