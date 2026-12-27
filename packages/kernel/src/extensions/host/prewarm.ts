import { withOrgScope } from "../../infra/database/org-scope.js";
import { untilAborted } from "../../until-aborted.js";
import type { ExtensionInstance } from "../instance.js";
import type { LaneDemandSample, LaneDemandStore } from "../isolated/demand.js";
import type { WarmLaneTarget } from "../isolated/lanes.js";
import { IsolationObserver } from "../isolated/metrics.js";
import type { HostRuntime } from "./runtime-contract.js";
import { refreshStorageRequirement } from "./storage.js";
import { STARTUP_LANE_WARMUP_MS, type WarmPlan, warmBatch } from "./types.js";

export function warmActivated(host: HostRuntime, inst: ExtensionInstance): void {
  if (!host.isolatedLanes.has(inst) || host.storageGates.has(inst)) return;
  if (!host.workersOpen) host.startupPending.add(inst);
  else void prewarmAtStartup(host, [inst], AbortSignal.timeout(STARTUP_LANE_WARMUP_MS));
}

/** Both bootstrap passes share one budget. No lifecycle lock is held while waiting for lanes. */
export async function warmBeforeServing(host: HostRuntime, stop: AbortSignal): Promise<void> {
  const started = performance.now();
  // abort-any(rare): once per bootstrap pass
  const signal = AbortSignal.any([
    stop,
    host.startupWarmMs > 0
      ? AbortSignal.timeout(Math.ceil(host.startupWarmMs))
      : AbortSignal.abort(),
  ]);
  while (host.startupPending.size && !signal.aborted) {
    const pending = [...host.startupPending];
    host.startupPending.clear();
    await prewarmAtStartup(host, pending, signal);
  }
  if (signal.aborted && !stop.aborted && host.startupPending.size) {
    host.log.warn("Isolated startup collection timed out", { pending: host.startupPending.size });
    host.startupPending.clear();
  }
  host.startupWarmMs = Math.max(0, host.startupWarmMs - (performance.now() - started));
  // Lifecycle reconciliation is best effort. Re-read committed intent before opening service.
  if (host.installLoader && (host.personalSlots || host.hostIsolation() !== "not_configured"))
    refreshStorageRequirement(host, await untilAborted(host.installLoader.desired(), stop));
  if (
    host.initialStorage &&
    (await untilAborted(host.installs.hasStoredDeploymentConfig(host.initialStorage.name), stop))
  )
    host.initialStorage = undefined;
  const store = host.requiredStorage && host.registry.current(host.requiredStorage.name);
  if (store) await host.prepareStorage(store, true, stop);
  host.assertStorageReady();
}

function classifyStartupTier(
  policy: boolean,
  mode: WarmLaneTarget["mode"],
  load: number,
): "recent" | "seed" | "ordinary" {
  if (!policy || mode !== "org") return "ordinary";
  return load > 0 ? "recent" : "seed";
}

function startupWarmReason(
  timeout: boolean,
  failed: boolean,
  ready: number,
  requested: number,
): "timeout" | "read_failed" | "shortfall" | "ready" {
  if (timeout) return "timeout";
  if (failed) return "read_failed";
  if (ready < requested) return "shortfall";
  return "ready";
}

async function collectStartupSamples(
  host: HostRuntime,
  p: WarmPlan,
  samples: LaneDemandSample[],
  seen: Set<string | undefined>,
  check: (orgId?: string) => Promise<boolean>,
  read: AbortSignal,
  current: (plan: WarmPlan) => boolean,
): Promise<void> {
  const loads = new Map(samples.map((s) => [s.orgId, Math.max(s.demand.unary, s.demand.stream)]));
  const targets = p.lanes
    .startupWarmTargets(samples, host.demandReplicaCount)
    .filter((t) => t.count > 0 && !seen.has(t.orgId));
  const eligible = new Set<WarmLaneTarget>();
  await warmBatch(targets, read, async (t) => {
    if (!current(p)) return;
    seen.add(t.orgId);
    try {
      if (p.policy && t.orgId) {
        const org = t.orgId;
        const config = await untilAborted(
          withOrgScope(org, () => host.effective.get(org, p.inst.name)),
          read,
        );
        if (!config.ok) {
          p.skipped++;
          return;
        }
      }
      if (read.aborted || !current(p)) return;
      if (await untilAborted(check(t.orgId), read)) eligible.add(t);
      else p.skipped++;
    } catch {
      p.failed = true;
    }
  });
  for (const t of targets) {
    if (!eligible.has(t)) continue;
    const load = loads.get(t.orgId) ?? 0;
    const tier = classifyStartupTier(p.policy, t.mode, load);
    p.candidates.push({ target: t, tier, load });
    p.requested += t.count;
  }
}

async function collectStartupPlan(
  host: HostRuntime,
  p: WarmPlan,
  store: LaneDemandStore,
  epoch: string | undefined,
  limit: number,
  read: AbortSignal,
  current: (plan: WarmPlan) => boolean,
): Promise<void> {
  if (epoch === undefined) {
    p.failed = true;
    return;
  }
  const check = host.isolatedWarmChecks.get(p.inst);
  if (!check || !current(p)) return;
  const seen = new Set<string | undefined>();
  try {
    const samples = await untilAborted(
      store.read(p.inst.name, p.inst.sha256 ?? p.inst.entryUrl, limit, p.policy),
      read,
    ).catch(() => {
      p.failed = true;
      return [];
    });
    await collectStartupSamples(host, p, samples, seen, check, read, current);
    let after: string | undefined;
    while (p.policy && current(p) && !read.aborted && p.candidates.length <= limit) {
      const page = await untilAborted(store.policyOrgs(p.inst.name, limit + 1, after), read);
      await collectStartupSamples(
        host,
        p,
        page.map((orgId) => ({ mode: "org", orgId, demand: { unary: 0, stream: 0 } })),
        seen,
        check,
        read,
        current,
      );
      if (page.length <= limit || page.at(-1) === after) break;
      after = page.at(-1);
    }
  } catch {
    p.failed = true;
  }
}

function allocateStartupLanes(
  host: HostRuntime,
  plans: WarmPlan[],
  limit: number,
  budget: AbortSignal,
  current: (plan: WarmPlan) => boolean,
) {
  let spare = limit;
  for (const [inst, prior] of host.startupReports ?? []) {
    if (host.registry.current(inst.name) === inst) spare -= prior.ready();
  }
  // Stable revision order breaks ties. Each revision gets one group per turn in
  // each policy tier. Deployment demand competes by load with all ordinary groups.
  const ordered = (["recent", "seed", "ordinary"] as const).flatMap((tier) =>
    plans
      .flatMap((p) =>
        p.candidates
          .filter((c) => c.tier === tier)
          .map(({ target: t, load }, turn) => ({ p, t, slot: { ...t, count: 0 }, turn, load })),
      )
      .sort((a, b) => (tier === "ordinary" ? b.load - a.load : a.turn - b.turn)),
  );
  for (let round = 0; spare > 0 && round < limit; round++) {
    for (const { p, t, slot } of ordered) {
      if (!spare || budget.aborted) break;
      if (!current(p) || round >= t.count) continue;
      if (!slot.count) p.allocated.push(slot);
      slot.count++;
      spare--;
    }
  }
  return ordered;
}

function reportStartupPlans(
  host: HostRuntime,
  plans: WarmPlan[],
  budget: AbortSignal,
  readExpired: boolean,
  started: number,
  current: (plan: WarmPlan) => boolean,
): void {
  for (const p of plans) {
    if (!current(p)) continue;
    const { inst, lanes, requested, skipped, allocated } = p;
    const timeout = budget.aborted;
    const failed = p.failed || readExpired;
    const count = () => lanes.warmStatus(allocated);
    const report = () => {
      if (!current(p)) return;
      const ready = count();
      const reason = startupWarmReason(timeout, failed, ready, requested);
      new IsolationObserver(inst.name, inst.revisionKey, host.orgLabels.label).startupWarmup(
        reason,
      );
      if (reason !== "ready" || skipped)
        host.log.warn(
          reason === "ready"
            ? "Isolated startup groups skipped"
            : "Isolated startup prewarm degraded",
          {
            plugin: inst.name,
            reason,
            requested,
            ready,
            skipped,
            groups: allocated.length,
            omittedGroups: p.candidates.length - allocated.length,
            elapsedMs: Math.round(performance.now() - started),
          },
        );
    };
    if (host.startupReports) host.startupReports.set(inst, { ready: count, report });
    else report();
  }
}

export async function prewarmAtStartup(
  host: HostRuntime,
  instances: ExtensionInstance[],
  budget: AbortSignal,
): Promise<void> {
  const store = host.laneDemand;
  if (!store) return;
  const started = performance.now();
  // abort-any(rare): one advisory deadline across revisions, including admission checks
  const read = AbortSignal.any([
    budget,
    host.abort.signal,
    AbortSignal.timeout(STARTUP_LANE_WARMUP_MS),
  ]);
  const plans: WarmPlan[] = [];
  for (const inst of instances) {
    const lanes = host.isolatedLanes.get(inst);
    if (lanes && host.registry.current(inst.name) === inst)
      plans.push({
        inst,
        lanes,
        policy: inst.hooks?.some((h) => h.mode === "policy") ?? false,
        requested: 0,
        skipped: 0,
        failed: false,
        candidates: [],
        allocated: [],
      });
  }
  plans.sort(
    (a, b) => Number(b.policy) - Number(a.policy) || a.inst.name.localeCompare(b.inst.name),
  );
  const limit = host.capacity().servingLanes;
  const current = (p: WarmPlan) =>
    !host.closed &&
    !host.stopping &&
    !p.inst.signal.aborted &&
    host.registry.current(p.inst.name) === p.inst;
  // This replica's serving status commit advances the epoch (0244). A cached
  // read can predate it and let the next poll invalidate our own launch check.
  const refresh = Promise.all([
    host.refreshDemandReplicaCount(),
    host.grantEpoch.refreshAfterCommit(),
  ]);
  const epoch = await untilAborted(refresh, read).then(
    ([, value]) => value,
    () => undefined,
  );
  await warmBatch(plans, read, (p) =>
    collectStartupPlan(host, p, store, epoch, limit, read, current),
  );
  const readExpired = read.aborted;
  const ordered = allocateStartupLanes(host, plans, limit, budget, current);
  await warmBatch(ordered, budget, async ({ p, slot }) => {
    if (!slot.count || !current(p)) return;
    // abort-any(rare): one lifetime per allocated startup group
    const signal = AbortSignal.any([budget, p.inst.signal, host.abort.signal]);
    await p.lanes.prewarm([slot], signal, "prewarm").catch(() => false);
  });
  reportStartupPlans(host, plans, budget, readExpired, started, current);
}
