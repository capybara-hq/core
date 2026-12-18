import { z } from "zod";
import { MIX_NAMES, type Mix } from "./load-model.js";

/**
 * A load profile is data: the topology, the synthetic orgs, the phases and the budgets. The runner
 * (`run.ts`) executes the shapes it supports and refuses the rest by name, so a larger profile can
 * be declared and validated before its runner exists.
 */

const positiveInt = z.number().int().positive();
const milliseconds = z.number().int().nonnegative();

const OrgSchema = z.strictObject({
  /** A label used in the report. */
  name: z.string().min(1),
  /** Members of the org: they size the §1 rates and the Zipf population. */
  members: positiveInt,
  /** Principals outside the Zipf population that run at a fixed high concurrency (automations). */
  heavyPrincipals: z.number().int().nonnegative(),
});

const DeploymentSchema = z.strictObject({
  name: z.string().min(1),
  orgs: z.array(OrgSchema).min(1),
});

/** The D3 budgets (isolation capacity spec §1) the report compares with. */
export const BudgetsSchema = z.strictObject({
  warmP95Ms: z.number().positive(),
  warmP99Ms: z.number().positive(),
  coldP95Ms: z.number().positive(),
  coldP99Ms: z.number().positive(),
  /** `overloaded` rejections allowed at target load. */
  rejections: z.number().int().nonnegative(),
  /** Allowed rise of other members' p95 while the heavy principal runs, as a fraction. */
  heavyPrincipalP95Rise: z.number().nonnegative(),
  revocationMs: z.number().positive(),
  /** Share of invocations that may wait on a lane cold start. */
  coldWaitRatio: z.number().nonnegative(),
  laneStartP95Ms: z.number().positive(),
  laneStartP99Ms: z.number().positive(),
  modelFirstDeltaP95Ms: z.number().positive(),
  /** Model stream throughput loss allowed, as a fraction. */
  modelThroughputLoss: z.number().nonnegative(),
});

export const ProfileSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  description: z.string().min(1),
  /**
   * Judge correctness only (the `smoke` profile): every budget is recorded as SKIPPED, and the
   * run fails on any failed call, a missing arm or a sibling replica that never refused the
   * revoked grant. Without it the budgets are advisory and only missing data fails the run.
   */
  correctnessOnly: z.literal(true).optional(),
  /** Replica counts to run, each a separate pass. */
  replicas: z.array(z.number().int().min(1)).min(1),
  deployments: z.array(DeploymentSchema).min(1),
  /** Steady measurement per arm: the first half without, the second half with the heavy principals. */
  durationMs: z.number().int().min(2_000),
  warmupMs: milliseconds,
  /**
   * Ramp mode (capacity spec §8, plan 2.7a): steps of growing members per workload mix, each a
   * steady window at the 2% load and a burst at 3%, until a §1 budget misses. `durationMs` and the
   * org's heavy principals then size the fairness phase at the sustainable load.
   */
  ramp: z
    .strictObject({
      startMembers: positiveInt,
      growth: z.number().gt(1),
      maxSteps: positiveInt,
      bisect: z.boolean(),
      steadyMs: positiveInt,
      burstMs: positiveInt,
      mixes: z.array(z.enum(MIX_NAMES as [Mix, ...Mix[]])).min(1),
    })
    .optional(),
  scenarios: z.strictObject({
    /** Replace replicas one by one during the run. */
    rollingUpgrade: z.boolean(),
    /** Move the fixtures to a new revision during the run. */
    revisionCutover: z.boolean(),
  }),
  load: z.strictObject({
    zipfExponent: z.number().positive(),
    model: z.strictObject({ tokensPerSecond: z.number().positive(), streamLength: positiveInt }),
    channel: z.strictObject({ updatesPerInbound: z.number().int().nonnegative() }),
    /**
     * Concurrent back-to-back connector calls of each heavy principal; with `fairnessRate`, the
     * most a heavy principal holds in flight while it sends at that fixed rate.
     */
    heavy: z.strictObject({
      concurrency: positiveInt,
      /**
       * A capacity fairness phase's heavy principal: a real heavy user at this fixed demand
       * (calls/s), not a closed loop that saturates the host (maintainer ruling 2026-12-18, #1519;
       * capacity design §3 "Fair queuing").
       */
      fairnessRate: z.number().positive().optional(),
    }),
    /** Cold-grant probes per replica: bursts of concurrent calls right after a grant fence. */
    cold: z.strictObject({ bursts: positiveInt, burstSize: positiveInt }),
  }),
  budgets: BudgetsSchema,
});

export type IsolationLoadProfile = z.infer<typeof ProfileSchema>;
export type Budgets = z.infer<typeof BudgetsSchema>;

/** Validates a profile's shape; throws with the zod issues otherwise. */
export function defineProfile(profile: IsolationLoadProfile): IsolationLoadProfile {
  return ProfileSchema.parse(profile);
}

/** The D3 budgets, shared by every profile. */
export const D3_BUDGETS: Budgets = {
  warmP95Ms: 8,
  warmP99Ms: 10,
  coldP95Ms: 40,
  coldP99Ms: 40,
  rejections: 0,
  heavyPrincipalP95Rise: 0.2,
  revocationMs: 5_000,
  coldWaitRatio: 0.001,
  laneStartP95Ms: 1_500,
  laneStartP99Ms: 3_000,
  modelFirstDeltaP95Ms: 10,
  modelThroughputLoss: 0.05,
};

/** Parses `90`, `90s`, `1500ms`, `5m` or `1h` into milliseconds. */
export function parseDuration(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!match) throw new Error(`Invalid duration "${text}": use e.g. 60s, 5m or 1500ms`);
  const value = Number(match[1]);
  const unit = match[2] ?? "s";
  const factor = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[unit] ?? 1_000;
  return Math.round(value * factor);
}
