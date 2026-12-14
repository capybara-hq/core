import { createHash } from "node:crypto";
import type { Phase, Sample } from "./driver.js";
import { poissonGapMs, seededRandom, zipfSampler } from "./load-model.js";
import { summarize } from "./stats.js";

export interface ChannelPlan {
  phase: Phase;
  start: number;
  end: number;
  scheduled: number;
  digest: string;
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
    return { offers, digest: createHash("sha256").update(JSON.stringify(offers)).digest("hex") };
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
        lagMs: summarize(
          issued.flatMap((s) =>
            s.channelDueAt === undefined ? [] : [Math.max(0, s.issuedAt - s.channelDueAt)],
          ),
        ),
        dispatchMs: summarize(
          completed.flatMap((s) => (s.dispatchMs === undefined ? [] : [s.dispatchMs])),
        ),
        lastEditMs: summarize(completed.map((s) => s.latencyMs)),
      };
    });
}
