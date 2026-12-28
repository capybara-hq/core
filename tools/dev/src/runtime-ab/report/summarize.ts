import type { RecordV1 } from "../contract.ts";
import { assessOccurrence, type Occurrence, type Scan } from "../occurrence.ts";
import type { Manifest } from "../trace.ts";
import { chat } from "./chat.ts";
import { collect, type ProducerState } from "./collect.ts";

export type { ProducerState };

import { plan } from "./plan.ts";
import type { Kind } from "./schema.ts";
import { type ChatStatItem, counts, stats, tails } from "./stats.ts";

type EffectEntry = Kind<"effect">["effect"];
type ScanClaim = Scan["acquired"][number];

function collectEffectDisputeReasons(
  r: Kind<"effect">,
  claim: ScanClaim | undefined,
  runs: Set<string>,
): string[] {
  const e = r.effect;
  const reasons: string[] = [];
  if (claim && (r.ms < claim.committedMs || (e.fireMs !== null && e.fireMs < claim.committedMs))) {
    reasons.push("before-commit");
  }
  if (e.consumer && (!e.messageSeq || e.admissionMs === null || e.fireMs === null)) {
    reasons.push("missing-link");
  }
  if (
    (e.fireMs ?? 0) > r.ms ||
    (e.admissionMs ?? 0) > r.ms ||
    (e.admissionMs !== null && (e.fireMs === null || e.admissionMs < e.fireMs))
  ) {
    reasons.push("fire-order");
  }
  if ((e.owningRunId && runs.has(e.owningRunId)) || (e.consumer && runs.has(e.consumer.runId))) {
    reasons.push("foreground-run");
  }
  return reasons;
}

function collectScansAndEffects(rows: RecordV1[], runs: Set<string>, invalid: Set<string>) {
  const scans = rows.flatMap((r) => (r.kind === "scan" ? [r.scan] : []));
  const effects: EffectEntry[] = [];
  const disputedEffects = new Set<number>();
  const disputes: { index: number; trackerSeq: number; reasons: string[] }[] = [];
  for (const r of rows) {
    if (
      r.kind === "scan" &&
      (r.scan.uncertaintyMs > 100 ||
        r.scan.cutoffMs > r.ms ||
        r.scan.acquired.some((a) => a.committedMs > r.ms))
    ) {
      invalid.add("scan-clock");
    }
    if (r.kind !== "effect") continue;
    const e = r.effect;
    const claim = scans
      .find((s) => s.invocationId === e.invocationId)
      ?.acquired.find((a) => a.taskRunId === e.taskRunId);
    const index = effects.push(e) - 1;
    const reasons = collectEffectDisputeReasons(r, claim, runs);
    if (reasons.length) {
      invalid.add("effect-binding");
      disputedEffects.add(index);
      disputes.push({ index, trackerSeq: r.seq, reasons });
    }
  }
  return { scans, effects, disputedEffects, disputes };
}

function buildScheduledSummary(
  assessment: ReturnType<typeof assessOccurrence> | null,
  scheduledOffers: Occurrence[],
  rows: RecordV1[],
  disputes: { index: number; trackerSeq: number; reasons: string[] }[],
) {
  const settlements = rows.flatMap((r) => (r.kind === "effect" ? [r.ms] : []));
  return {
    ...counts(assessment?.items ?? []),
    settlements,
    disputes,
    latency: tails(
      assessment?.items.map((i) => {
        const index = i.effectIndices[0];
        const due = scheduledOffers.find((s) => s.id === i.id)?.dueMs;
        const ms = index === undefined ? undefined : settlements[index];
        return i.useful && due !== undefined && ms !== undefined ? ms - due : null;
      }) ?? [],
    ),
  };
}

function assessQueueDepth(
  rows: RecordV1[],
  last: number,
  invalid: Set<string>,
  stops: Set<string>,
) {
  const depth = rows.filter((r) => r.kind === "depth");
  // Keep every observation. Repetition is invalid and disagreement
  // withholds only the decisions that depend on this timestamp.
  const samples = new Map<number, number | null>();
  for (const { ms, outstanding } of depth) {
    const prior = samples.get(ms);
    if (prior !== undefined) invalid.add("depth");
    samples.set(ms, prior === undefined || prior === outstanding ? outstanding : null);
  }
  let growth = 0;
  for (let t = 0; t <= last + 120000; t += 30000) {
    const n = samples.get(t);
    const prev = samples.get(t - 30000);
    if (n === undefined) invalid.add("depth");
    growth = n != null && prev != null && n - prev >= 5 ? growth + 1 : 0;
    if (growth >= 3) stops.add("growth");
  }
  const drain = samples.get(last + 120000);
  if (drain == null) invalid.add("drain");
  else if (drain) stops.add("backlog");
  return { depth, drain };
}

function buildCohorts(
  m: Manifest,
  clientItems: (ChatStatItem & { plannedMs: number })[],
  assessment: ReturnType<typeof assessOccurrence> | null,
  scheduledOffers: Occurrence[],
) {
  if (!("rate" in m)) return [];
  return [120000, 180000, 240000].map((delta) => {
    const tick = m.tickOriginMs + delta;
    return {
      tick,
      before: stats(
        clientItems.filter((i) => i.plannedMs >= tick - 30000 && i.plannedMs < tick),
        30000,
        tick - 30000,
      ),
      after: stats(
        clientItems.filter((i) => i.plannedMs >= tick && i.plannedMs < tick + 30000),
        30000,
        tick,
      ),
      scheduled: counts(
        assessment?.items.filter((i) =>
          scheduledOffers.some((s) => s.id === i.id && s.scheduledFor === tick),
        ) ?? [],
      ),
    };
  });
}

function computeExitCode(invalid: Set<string>, stops: Set<string>): number {
  if (invalid.size) return 2;
  return stops.size ? 1 : 0;
}

export function summarize(m: Manifest, records: Iterable<RecordV1 | null>) {
  const p = plan(m);
  const invalid = new Set<string>();
  const stops = new Set<string>();
  const { coverage, rows, complete, clientPrefix } = collect(m, records, p.endMs, invalid);
  if (p.exit) invalid.add("budget");
  const { runs, ...client } = chat(m, p.offers, rows, complete, clientPrefix, invalid, stops);
  if (
    client.observed.post.global > m.limits.postSlots ||
    client.observed.sse.global > m.limits.sseSlots
  ) {
    invalid.add("capacity");
  }
  const { scans, effects, disputedEffects, disputes } = collectScansAndEffects(rows, runs, invalid);
  const assessment =
    "rate" in m
      ? assessOccurrence(p.scheduled, scans, effects, {
          arm: m.arm,
          originMs: m.tickOriginMs,
          scansComplete: complete("scanner"),
          effectsComplete: complete("tracker"),
          disputedEffects,
        })
      : null;
  if (assessment) {
    if (assessment.exposure !== "valid") invalid.add("exposure");
    if (assessment.unassigned.length) invalid.add("unassigned");
    if (assessment.counts.duplicates || assessment.items.some((i) => i.incorrectAnswer)) {
      stops.add("integrity");
    }
  }
  const scheduled = buildScheduledSummary(assessment, p.scheduled, rows, disputes);
  const end = "rate" in m ? m.durationMs : m.horizonMs;
  const foreground = stats(client.items, end);
  if ((scheduled.percent ?? 0) > 1) stops.add("scheduled");
  if ((foreground.percent ?? 0) > 1) stops.add("chat");
  const { depth, drain } = assessQueueDepth(rows, p.last, invalid, stops);
  const cohorts = buildCohorts(m, client.items, assessment, p.scheduled);
  return {
    exit: computeExitCode(invalid, stops),
    invalid: [...invalid],
    stops: [...stops],
    window: m.window,
    arm: m.arm,
    host: m.host,
    scope: "shared contention only",
    candidateDigest: m.candidateDigest,
    fixtureDigest: m.fixtureDigest,
    layout: m.layout,
    roles: m.roles,
    endMs: p.endMs,
    drainAtMs: p.last + 120000,
    sessions: {
      planned: client.pairs.length,
      incomplete: client.pairs.filter((i) => !i.successfulPairs).length,
      successful: client.pairs.filter((i) => i.successfulPairs).length,
      blocked: client.pairs.filter((i) => i.blockedTurns).length,
      locked: client.pairs.filter((i) => i.lockedTurns).length,
    },
    coverage,
    peak: p.peak,
    ...client,
    foreground,
    orgs: ["A", "B"].map((org) => ({
      org,
      chat: stats(
        client.items.filter((i) => i.org === org),
        end,
      ),
      scheduled: org === "A" ? scheduled : counts([]),
    })),
    assessment,
    scheduled,
    cohorts,
    depth,
    drain,
  };
}
