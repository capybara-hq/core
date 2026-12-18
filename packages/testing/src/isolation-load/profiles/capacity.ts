import { MIX_NAMES } from "../load-model.js";
import { D3_BUDGETS, defineProfile } from "../profile.js";
import { DEFAULT_RAMP } from "../ramp.js";

/**
 * The `capacity` profile (isolation capacity spec §8, plan 2.7a): one replica on one
 * reference-class host, a ramp per workload mix. Each step holds the 2% steady load for 5 minutes,
 * then the 3% burst for 1 minute, on both arms; the last step that meets every §1 budget is the
 * sustainable load. A fairness phase with one heavy principal follows at that load (5 minutes
 * without, 5 with), and again with the adaptive cap off, for the 2.2g–2.2i observations.
 */
export const capacityProfile = defineProfile({
  name: "capacity",
  description:
    "1 replica on one reference-class host, a ramp per workload mix until a §1 budget misses",
  replicas: [1],
  // The ramp sets each step's members; the heavy principal runs only in the fairness phase.
  deployments: [
    { name: "capacity", orgs: [{ name: "capacity", members: 1_000, heavyPrincipals: 1 }] },
  ],
  durationMs: 10 * 60_000,
  warmupMs: 30_000,
  ramp: { ...DEFAULT_RAMP, steadyMs: 5 * 60_000, burstMs: 60_000, mixes: MIX_NAMES },
  scenarios: { rollingUpgrade: false, revisionCutover: false },
  load: {
    zipfExponent: 1.1,
    model: { tokensPerSecond: 20, streamLength: 40 },
    channel: { updatesPerInbound: 2 },
    // 4.3 fairness: a fixed-demand heavy user (maintainer ruling 2026-12-18, #1519)
    heavy: { concurrency: 12, fairnessRate: 50 },
    cold: { bursts: 40, burstSize: 8 },
  },
  budgets: D3_BUDGETS,
});
