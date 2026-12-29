import { createHash } from "node:crypto";
import type { Phase, Sample } from "./driver.js";
import type { HostSnapshot } from "./host-metrics.js";
import { poissonGapMs, seededRandom, zipfSampler } from "./load-model.js";
import { summarize } from "./stats.js";

export interface ChannelPlan {
  phase: Phase;
  start: number;
  end: number;
  scheduled: number;
  digest: string;
  rate: number;
  largestDueBatch?: number;
  stoppedLagMs?: number;
}

// The ordinal, routing and gap stream are independent of every closed loop and timer.
export function channelSchedule(seed: number, members: number, exponent: number, replicas: number) {
  const random = seededRandom(seed ^ 0x4348414e);
  const zipf = zipfSampler(members, exponent, random);
  let ordinal = 0;
  return (rate: number, duration: number) => {
    const offers = [];
    for (
      let offset = poissonGapMs(rate, random);
      offset < duration;
      offset += poissonGapMs(rate, random)
    ) {
      offers.push({
        offset,
        member: zipf(),
        chatId: `chat-${zipf()}`,
        replica: ordinal % replicas,
        key: `inbound-${++ordinal}`,
      });
    }
    return {
      rate,
      offers,
      digest: createHash("sha256").update(JSON.stringify(offers)).digest("hex"),
    };
  };
}

export function inChannelWindow(s: Sample, p: ChannelPlan) {
  return (
    s.phase === p.phase &&
    s.issuedAt >= p.start &&
    s.issuedAt < p.end &&
    s.replicaCompletedAt !== undefined &&
    s.replicaCompletedAt >= p.start &&
    s.replicaCompletedAt < p.end
  );
}

// One quarter of the mean interval for repeated lateness and half for any one stall.
// Bound the tolerances in both directions. See the measurement rationale in README.md.
export function pacingLimits(rate: number) {
  const p99 = Math.min(50, Math.max(5, 250 / rate));
  return { p99, max: p99 * 2 };
}

type Batch = ReturnType<ReturnType<typeof channelSchedule>>;
export function replayChannel(
  batch: Batch,
  plan: ChannelPlan,
  clock: () => number,
  active: () => boolean,
  send: (offer: Batch["offers"][number], dueAt: number) => void,
) {
  let index = 0;
  let timer: NodeJS.Timeout | undefined;
  const limit = pacingLimits(batch.rate).max;
  const next = () => {
    const offer = batch.offers[index];
    if (!offer || !active()) return;
    const dueAt = plan.start + offer.offset;
    const at = clock();
    if (at < dueAt) {
      timer = setTimeout(next, Math.ceil(dueAt - at));
      return;
    }
    let until = index + 1;
    while (
      until < batch.offers.length &&
      (batch.offers[until]?.offset ?? Infinity) <= at - plan.start
    )
      until++;
    plan.largestDueBatch = Math.max(plan.largestDueBatch ?? 0, until - index);
    if (at >= plan.end || at - dueAt > limit) {
      plan.stoppedLagMs = at - dueAt;
      return;
    }
    send(offer, dueAt);
    index++;
    // Never flush the overdue queue synchronously. Recheck lag on every timer turn.
    const following = batch.offers[index];
    if (following)
      timer = setTimeout(next, Math.max(1, Math.ceil(plan.start + following.offset - clock())));
  };
  next();
  return () => clearTimeout(timer);
}

const ageLimitMs = 1000;
const finish = (s: Sample) => s.replicaCompletedAt ?? s.endedAt;

function advancePressureCursors(
  arrivals: Sample[],
  exits: Sample[],
  at: number,
  state: { issued: number; departed: number; oldest: number; successes: number },
): void {
  while (state.issued < arrivals.length && (arrivals[state.issued]?.issuedAt ?? Infinity) < at) {
    state.issued++;
  }
  while (state.departed < exits.length) {
    const item = exits[state.departed];
    if (!item || finish(item) >= at) break;
    if (item.ok && item.channelUpdates !== undefined) state.successes++;
    state.departed++;
  }
  while (state.oldest < state.issued) {
    const item = arrivals[state.oldest];
    if (!item || finish(item) >= at) break;
    state.oldest++;
  }
}

// Walk each issue and settlement once. Carry-in contributes to outstanding work and
// departures but never inflates this phase's cohort completion count.
function pressure(all: Sample[], start: number, end: number) {
  const arrivals = all
    .filter((s) => s.issuedAt < end && finish(s) >= start)
    .sort((a, b) => a.issuedAt - b.issuedAt);
  const exits = [...arrivals].sort((a, b) => finish(a) - finish(b));
  const carryIn = arrivals.filter((s) => s.issuedAt < start).length;
  const count = Math.max(10, Math.ceil((end - start) / 1000));
  const checkpoints = [];
  const state = { issued: 0, departed: 0, oldest: 0, successes: 0 };
  let streak = 0;
  let persistent = false;
  for (let i = 1; i <= count; i++) {
    const at = i === count ? end : start + ((end - start) * i) / count;
    advancePressureCursors(arrivals, exits, at, state);
    const oldestMs =
      state.oldest < state.issued ? at - (arrivals[state.oldest]?.issuedAt ?? at) : 0;
    const deficit = state.issued - state.successes;
    streak = oldestMs > ageLimitMs && deficit > 0 ? streak + 1 : 0;
    if (streak >= 2) persistent = true;
    checkpoints.push({
      at,
      offered: state.issued - carryIn,
      completed: state.successes,
      deficit,
      oldestMs,
      pending: state.issued - state.departed,
    });
  }
  // A queue can start after the penultimate checkpoint. Follow its cohort through
  // drain, allowing one isolated slow crossing without crediting any late completion.
  const slowCrossings = arrivals.filter(
    (s) => finish(s) >= end && finish(s) - s.issuedAt > ageLimitMs,
  ).length;
  return {
    carryIn,
    checkpoints,
    slowCrossings,
    persistent: persistent || slowCrossings >= 2,
    drainMs: Math.max(0, (exits.at(-1)?.replicaCompletedAt ?? exits.at(-1)?.endedAt ?? end) - end),
  };
}

export function channelWindows(samples: Sample[], plans: ChannelPlan[]) {
  const all = samples.filter((s) => s.workload === "channel");
  return plans
    .filter((p) => p.phase !== "warmup")
    .map((plan) => {
      const { phase, start, end } = plan;
      const inside = (at: number | undefined) => at !== undefined && at >= start && at < end;
      const own = all.filter((s) => s.phase === phase);
      const issued = own.filter((s) => inside(s.issuedAt));
      const accepted = issued.filter((s) => inside(s.replicaAcceptedAt));
      const eventual = own.filter((s) => s.ok && s.channelUpdates !== undefined);
      const completed = eventual.filter((s) => inChannelWindow(s, plan));
      // Include outstanding work from earlier phases, even when its eventual reply is a failure.
      const outstanding = (at: number) =>
        all.filter((s) => s.issuedAt < at && (s.replicaCompletedAt ?? s.endedAt) >= at).length;
      const backlog = [
        outstanding(start),
        outstanding((start + end) / 2),
        outstanding(end),
      ] as const;
      const limits = pacingLimits(plan.rate);
      const lags = issued.flatMap((s) =>
        s.channelDueAt !== undefined && inside(s.channelDueAt) && s.channelDueAt <= s.issuedAt
          ? [s.issuedAt - s.channelDueAt]
          : [],
      );
      const lagMs = summarize(lags);
      const maxLagMs = Math.max(lagMs.max ?? 0, plan.stoppedLagMs ?? 0);
      const driverSaturated =
        plan.stoppedLagMs !== undefined ||
        issued.length !== plan.scheduled ||
        lagMs.count !== issued.length ||
        (lagMs.p99 ?? 0) > limits.p99 ||
        maxLagMs > limits.max;
      return {
        ...plan,
        issued: issued.length,
        missed: plan.scheduled - issued.length,
        accepted: accepted.length,
        completed: completed.length,
        eventual: eventual.length,
        updates: completed.reduce((n, s) => n + (s.channelUpdates ?? 0), 0),
        editCounts: [...new Set(eventual.map((s) => s.channelUpdates))],
        failed: own.filter((s) => !s.ok).length,
        backlog,
        completedPerSecond: (completed.length * 1000) / (end - start),
        pressure: pressure(all, start, end),
        lagMs,
        limits,
        maxLagMs,
        driverSaturated,
        lateFraction: lags.length
          ? lags.filter((lag) => lag > limits.p99).length / lags.length
          : null,
        dispatchMs: summarize(
          completed.flatMap((s) => (s.dispatchMs === undefined ? [] : [s.dispatchMs])),
        ),
        lastEditMs: summarize(completed.map((s) => s.latencyMs)),
      };
    });
}

export interface ChannelProbe {
  replica: number;
  dispatchMs: number;
  deliveryMs: number;
}

// A cold gateway can delay several events. Keep the first issue, even if another
// callback settles first. Only a single recorded start identifies an exact lane time.
export function channelColdStarts(
  replicas: number,
  samples: Sample[],
  snapshots: HostSnapshot[],
  probes: ChannelProbe[] = [],
) {
  const first = new Map<number, Sample>();
  for (const s of samples) {
    if (s.workload === "channel" && s.issuedAt < (first.get(s.replica)?.issuedAt ?? Infinity))
      first.set(s.replica, s);
  }
  return Array.from({ length: replicas }, (_, replica) => {
    const probe = probes.find((p) => p.replica === replica);
    const sample = first.get(replica);
    let laneStartMs: number | null = null;
    for (const snapshot of snapshots) {
      let count = 0;
      let seconds = 0;
      for (const { name, attributes, value } of snapshot.points) {
        if (
          name !== "capybara.isolation.lane_start_seconds" ||
          attributes.plugin !== "isolation-load-channel" ||
          attributes.reason !== "demand" ||
          attributes["harness.replica"] !== String(replica) ||
          typeof value === "number"
        )
          continue;
        count += value.count;
        seconds += value.sum;
      }
      if (count === 1) laneStartMs = seconds * 1000;
      if (count > 0) break;
    }
    return {
      replica,
      source: probe ? "beforeDrive" : (sample?.phase ?? "unobserved"),
      dispatchMs: probe?.dispatchMs ?? sample?.dispatchMs ?? null,
      deliveryMs: probe?.deliveryMs ?? (sample?.ok ? sample.latencyMs : null),
      laneStartMs,
    };
  });
}

export type ChannelColdStart = ReturnType<typeof channelColdStarts>[number];
export function renderChannelStart(arm: string, c: ChannelColdStart) {
  const ms = (v: number | null) => (v === null ? "n/a" : `${v.toFixed(2)} ms`);
  return `${arm} replica ${c.replica} (${c.source}) first dispatch ${ms(c.dispatchMs)}, last edit ${ms(c.deliveryMs)}, raw demand lane admission to initialize ${ms(c.laneStartMs)}`;
}
