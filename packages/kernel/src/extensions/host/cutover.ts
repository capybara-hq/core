import { untilAborted } from "../../until-aborted.js";
import type { ExtensionInstance } from "../instance.js";
import type { IsolatedRevocation } from "../isolated/authorization.js";
import type { IsolatedLanes, WarmLaneTarget } from "../isolated/lanes.js";
import { IsolationObserver } from "../isolated/metrics.js";
import type { AdmissionLeaseState } from "../revocation-leases.js";
import { assertReloadDependencies } from "./manifests.js";
import { warmActivated } from "./prewarm.js";
import type { HostRuntime } from "./runtime-contract.js";
import {
  CUTOVER_LANE_WARMUP_MS,
  type InstanceSpec,
  type IsolatedCutover,
  type PreparedReload,
  STARTUP_LANE_WARMUP_MS,
  StagedReloadInterrupted,
} from "./types.js";

/** Fence old dispatch before registry listeners observe the replacement. */
export function switchGeneration(
  host: HostRuntime,
  inst: ExtensionInstance,
  drainMs = host.drainMs(),
): ExtensionInstance | undefined {
  const previous = host.registry.current(inst.name);
  const lanes = previous && host.isolatedLanes.get(previous);
  const retained = previous && host.predecessors?.get(previous);
  const predecessor =
    retained?.publishedSha && retained.publishedSha === inst.sha256 ? retained : undefined;
  const graceful =
    previous &&
    lanes &&
    inst.isolated &&
    (predecessor ||
      (previous.confirmedForCutover() &&
        (previous.source !== "install" || previous.sha256 === inst.sha256)));
  if (predecessor && previous?.inflight.installGate)
    previous.inflight.installGate.target = new WeakRef(inst.inflight);
  host.isolatedLanes.get(inst)?.activate();
  const old = host.registry.activate(inst, () => {
    if (graceful) {
      const drain = drainIsolated(
        host,
        previous,
        lanes,
        predecessor?.deadline ?? performance.now() + drainMs,
      );
      const retired = drain
        .then(() => host.disposeQuietly(previous, 0))
        .finally(() => {
          host.isolatedAuthority.get(previous)?.abort();
          host.retiring.delete(previous);
        });
      host.retiring.set(previous, retired);
    } else if (previous) host.isolatedAuthority.get(previous)?.abort();
  });
  if (!old || !host.workersOpen) warmActivated(host, inst);
  return graceful ? undefined : old;
}

export async function drainIsolated(
  host: HostRuntime,
  inst: ExtensionInstance,
  lanes: IsolatedLanes,
  deadline: number,
): Promise<void> {
  if (!host.drainingInstances.has(inst)) {
    host.drainingInstances.add(inst);
    for (const route of inst.routes) host.drainingRoutes.add(route);
    inst.beginIsolatedDrain();
  }
  const left = Math.max(0, deadline - performance.now());
  await Promise.all([lanes.beginDrain(deadline), inst.inflight.drain(left)]);
  inst.inflight.abort();
  host.drainingInstances.delete(inst);
}

/** Start at the shutdown signal while HTTP, grant confirmation and broker resources still work. */
export async function drainReplica(host: HostRuntime, remainingMs: number): Promise<void> {
  host.stopping = true;
  host.stopStorageProbes.abort();
  const configuredMs = host.drainMs();
  const graceMs = Math.max(0, Math.min(configuredMs, remainingMs - 2000));
  const deadline = performance.now() + graceMs;
  const pending: Promise<void>[] = [];
  const stores: ExtensionInstance[] = [];
  for (const inst of new Set([...host.registry.all(), ...host.drainingInstances])) {
    const lanes = host.isolatedLanes.get(inst);
    if (host.storageGates.has(inst)) stores.push(inst);
    else if (lanes) pending.push(drainIsolated(host, inst, lanes, deadline));
  }
  if (pending.length && graceMs < configuredMs)
    host.log.warn("Isolated drain shortened by shutdown budget", {
      configuredMs,
      graceMs,
      remainingMs,
    });
  await Promise.all(pending);
  await Promise.all(
    stores.map((inst) =>
      drainIsolated(host, inst, host.isolatedLanes.get(inst) as IsolatedLanes, deadline),
    ),
  );
}

export function withdrawCutoverInstance(host: HostRuntime, previous: ExtensionInstance): void {
  if (host.registry.current(previous.name) !== previous) return;
  host.isolatedAuthority.get(previous)?.abort();
  host.registry.deactivate(previous.name);
  host.retire(previous);
}

export function stopUnsafeCutover(host: HostRuntime, plugin: string): void {
  const cutover = host.isolatedCutovers.get(plugin);
  if (!cutover) return;
  cutover.stop.abort();
  if (cutover.candidate) host.isolatedLanes.get(cutover.candidate)?.revokeOrg();
  withdrawCutoverInstance(host, cutover.previous);
}

/** Withdraw before queuing the existing lifecycle bookkeeping and dependency cascade. */
export function withdrawDisabledCutover(host: HostRuntime, plugin: string): void {
  const pending = host.isolatedCutovers.get(plugin);
  if (!pending) return;
  host.cancelWarmCutover(plugin);
  stopUnsafeCutover(host, plugin);
  host.withdrawnCutovers.set(plugin, pending.previous);
}

export function fenceUnconfirmedCutovers(host: HostRuntime): void {
  for (const [plugin, { previous }] of host.isolatedCutovers)
    if (!previous.confirmedForCutover()) stopUnsafeCutover(host, plugin);
}

export async function setupReplacement(
  host: HostRuntime,
  spec: InstanceSpec,
  timeoutMs?: number,
  admission?: AdmissionLeaseState,
  drainMs?: number,
): Promise<ExtensionInstance> {
  const previous = host.registry.current(spec.manifest.name);
  if (spec.isolated?.personalStorage) {
    // The pair has exactly one serving slot. Withdraw before draining and never
    // publish a fallback if disposal, re-registration or the new probe fails.
    if (!host.personalSlots) throw new Error("Missing personal storage slots");
    if (previous) {
      const lanes = host.isolatedLanes.get(previous);
      const graceful = previous.sha256 === spec.sha256 && previous.confirmedForCutover();
      host.registry.deactivate(previous.name);
      host.storageGates.get(previous)?.lost();
      try {
        if (graceful && lanes)
          await drainIsolated(
            host,
            previous,
            lanes,
            performance.now() + (drainMs ?? host.drainMs()),
          );
      } finally {
        host.isolatedAuthority.get(previous)?.abort();
        await host.disposeQuietly(previous, 0);
      }
    }
    host.personalSlots.assertRetired();
    host.assertProfile();
    if (host.closed || host.stopping) throw new Error("plugin host is closed");
    return host.setup(spec, timeoutMs, admission);
  }
  // The install pointer has already moved. The old SHA has no warm-up grace.
  if (
    previous?.isolated &&
    ((previous.source === "install" && previous.sha256 !== spec.sha256) ||
      !previous.confirmedForCutover())
  )
    withdrawCutoverInstance(host, previous);
  return host.setup(spec, timeoutMs, admission);
}

export async function beginWarmCutover(
  host: HostRuntime,
  spec: InstanceSpec,
): Promise<IsolatedCutover | undefined> {
  const name = spec.manifest.name;
  const previous = host.registry.current(name);
  if (!spec.isolated || !previous?.isolated || !previous.confirmedForCutover()) return;
  if (previous.source === "install" && previous.sha256 !== spec.sha256) return;
  const old = host.isolatedLanes.get(previous);
  const checkOld = host.isolatedWarmChecks.get(previous);
  const targets = old?.warmTargets();
  if (!checkOld || !targets?.length) return;
  const cutover: IsolatedCutover = {
    previous,
    targets,
    withdrawnOrgs: new Set(),
    stop: new AbortController(),
    cancelled: false,
  };
  host.isolatedCutovers.set(name, cutover);
  // abort-any(rare): once per revision cutover
  const signal = AbortSignal.any([
    host.abort.signal,
    cutover.stop.signal,
    AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
  ]);
  if (!(await untilAborted(checkOld(), signal).catch(() => false)) && !cutover.cancelled)
    stopUnsafeCutover(host, name);
  return cutover;
}

export async function eligibleWarmTargets(
  host: HostRuntime,
  inst: ExtensionInstance,
  targets: readonly WarmLaneTarget[],
  signal: AbortSignal,
): Promise<WarmLaneTarget[]> {
  const check = host.isolatedWarmChecks.get(inst);
  const eligible: WarmLaneTarget[] = [];
  if (!check) return eligible;
  for (const target of targets) {
    if (signal.aborted) break;
    const allowed = await untilAborted(check(target.orgId), signal).catch(() => false);
    if (allowed && !signal.aborted) eligible.push(target);
  }
  return eligible;
}

/** Wait for serving capacity after setup releases the lifecycle queue. */
export async function prewarmCutover(
  host: HostRuntime,
  reload: PreparedReload,
  cutover: IsolatedCutover,
): Promise<boolean> {
  const next = reload.instance;
  const lanes = host.isolatedLanes.get(next);
  if (!lanes || cutover.stop.signal.aborted) return false;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), CUTOVER_LANE_WARMUP_MS);
  timer.unref();
  // abort-any(rare): once per revision cutover
  const signal = AbortSignal.any([
    host.abort.signal,
    cutover.previous.signal,
    next.signal,
    cutover.stop.signal,
    timeout.signal,
  ]);
  try {
    const eligible = await eligibleWarmTargets(host, next, cutover.targets, signal);
    await lanes.prewarm(
      eligible.filter(({ orgId }) => orgId === undefined || !cutover.withdrawnOrgs.has(orgId)),
      signal,
      "cutover",
    );
    if (!cutover.previous.confirmedForCutover() && !cutover.cancelled)
      stopUnsafeCutover(host, next.name);
    return timeout.signal.aborted && !cutover.stop.signal.aborted;
  } finally {
    clearTimeout(timer);
  }
}

export function cancelWarmCutover(host: HostRuntime, plugin: string): void {
  const pending = host.isolatedCutovers.get(plugin);
  if (!pending) return;
  pending.cancelled = true;
  pending.stop.abort();
  if (pending.candidate) host.isolatedLanes.get(pending.candidate)?.revokeOrg();
}

export async function finishWarmReload(
  host: HostRuntime,
  reload: PreparedReload,
  cutover: IsolatedCutover,
  drainMs: number,
): Promise<ExtensionInstance> {
  const next = reload.instance;
  try {
    const cold = await host.prewarmCutover(reload, cutover);
    return await host.serial(async () => {
      if (cutover.cancelled)
        throw new StagedReloadInterrupted("The staged extension reload was cancelled");
      const checkNext = host.isolatedWarmChecks.get(next);
      // abort-any(rare): once per revision cutover
      const signal = AbortSignal.any([
        host.abort.signal,
        next.signal,
        AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
      ]);
      const granted = !checkNext || (await untilAborted(checkNext(), signal).catch(() => false));
      const current = host.registry.current(next.name);
      if (
        cutover.cancelled ||
        host.specs.get(next.name) !== reload.original ||
        (current && current !== cutover.previous)
      )
        throw new StagedReloadInterrupted("The staged extension reload was superseded");
      if (!granted) throw new Error("The isolated replacement grant could not be confirmed");
      assertReloadDependencies(host, reload.spec);
      if (cold && current === cutover.previous) {
        new IsolationObserver(
          next.name,
          next.revisionKey,
          host.orgLabels.label,
        ).cutoverColdFallback();
        host.log.warn("Isolated cutover reached its prewarm deadline", {
          plugin: next.name,
          waitMs: CUTOVER_LANE_WARMUP_MS,
        });
      }
      host.isolatedCutovers.delete(next.name);
      const inst = await host.publishReload(reload, drainMs);
      await host.cascade(inst.manifest.provides, drainMs);
      return inst;
    });
  } catch (err) {
    if (host.registry.current(next.name) !== next) await host.disposeQuietly(next, 0);
    throw err;
  } finally {
    if (host.isolatedCutovers.get(next.name) === cutover) host.isolatedCutovers.delete(next.name);
  }
}

/**
 * Retires a replaced instance in the background (draining in-flight calls, at most
 * `extensionHost.drainSeconds`) without blocking this replica's later lifecycle operations.
 */
export function retireInstance(host: HostRuntime, old: ExtensionInstance): void {
  const p = host.disposeQuietly(old, host.drainMs()).finally(() => {
    host.retiring.delete(old);
    host.log.info("previous plugin instance retired", {
      plugin: old.name,
      generation: old.generation,
    });
  });
  host.retiring.set(old, p);
}

export function withdrawCutoverOrg(
  host: HostRuntime,
  cutover: IsolatedCutover,
  orgId: string,
): void {
  if (!cutover.targets.some((target) => target.orgId === orgId) || cutover.withdrawnOrgs.has(orgId))
    return;
  cutover.withdrawnOrgs.add(orgId);
  if (cutover.candidate) host.isolatedLanes.get(cutover.candidate)?.revokeOrg(orgId);
}

export function revokeIsolatedInvocations(host: HostRuntime, scope: IsolatedRevocation): void {
  host.isolatedGrants.revoke(scope);
  for (const [name, stage] of host.installStages)
    if (!scope.plugin || name === scope.plugin) stage.lanes.revokeOrg(scope.orgId);
  for (const [plugin, cutover] of host.isolatedCutovers) {
    if (scope.plugin !== undefined && scope.plugin !== plugin) continue;
    if (scope.orgId === undefined) stopUnsafeCutover(host, plugin);
    else withdrawCutoverOrg(host, cutover, scope.orgId);
  }
  for (const instance of new Set([...host.registry.all(), ...host.drainingInstances])) {
    if (scope.plugin !== undefined && scope.plugin !== instance.name) continue;
    if (scope.orgId === undefined) host.storageGates.get(instance)?.lost();
    instance.fenceNetwork(scope.orgId);
    host.isolatedLanes.get(instance)?.revokeOrg(scope.orgId);
  }
}

/**
 * A committed grant revocation (the local fence after the commit, or a sibling's hint): this
 * replica's leases of the plugin revalidate now (plan task 1.3e).
 */
export function fenceRevocation(host: HostRuntime, plugin: string): Promise<void> {
  stopUnsafeCutover(host, plugin);
  return host.revisionLeases.fence(plugin);
}

/** Staged lanes have no invocation lease yet, so check their org targets on epoch changes too. */
export async function recheckCutoverOrgs(host: HostRuntime, onlyOrg?: string): Promise<void> {
  const epoch = host.grantEpoch.fresh();
  if (epoch === undefined) return;
  for (const [plugin, cutover] of host.isolatedCutovers) {
    const checked = cutover.candidate ?? cutover.previous;
    const check = host.isolatedWarmChecks.get(checked);
    if (!check) continue;
    for (const { orgId } of cutover.targets) {
      if (
        orgId === undefined ||
        (onlyOrg !== undefined && onlyOrg !== orgId) ||
        cutover.withdrawnOrgs.has(orgId) ||
        cutover.stop.signal.aborted
      )
        continue;
      // abort-any(rare): once per epoch recheck during a cutover
      const signal = AbortSignal.any([
        cutover.stop.signal,
        AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
      ]);
      const allowed = await untilAborted(check(orgId), signal).catch(() => undefined);
      if (host.grantEpoch.fresh() !== epoch) return;
      if (
        allowed === false &&
        !cutover.stop.signal.aborted &&
        (host.isolatedCutovers.get(plugin) === cutover ||
          (cutover.candidate === checked && host.registry.current(plugin) === checked))
      )
        host.revokeIsolatedInvocations({ plugin, orgId });
    }
  }
}

export function refreshIsolatedOrgIntent(host: HostRuntime, orgId?: string): Promise<void> {
  return Promise.all([
    host.isolatedGrants.refreshOrgIntent(orgId),
    recheckCutoverOrgs(host, orgId),
  ]).then(() => {});
}

export function revalidateIsolatedInvocations(host: HostRuntime): Promise<void> {
  return host.isolatedGrants.revalidate();
}
