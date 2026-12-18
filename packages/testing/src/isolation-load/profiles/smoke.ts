import { D3_BUDGETS, defineProfile } from "../profile.js";

/**
 * The `smoke` profile: the `ci` topology and load (2 replicas, a 1k-member org plus one heavy
 * principal) for one minute of steady load per arm, judged for correctness only. Pull requests
 * that touch no performance path run it instead of `ci` (tools/ci/README.md); a CI runner cannot
 * judge the budgets anyway, so they are recorded and not judged.
 */
export const smokeProfile = defineProfile({
  name: "smoke",
  description: "smoke: correctness only; the ci topology and load, 1 min steady per arm",
  correctnessOnly: true,
  replicas: [2],
  deployments: [{ name: "smoke", orgs: [{ name: "org-1k", members: 1_000, heavyPrincipals: 1 }] }],
  durationMs: 60_000,
  warmupMs: 15_000,
  scenarios: { rollingUpgrade: false, revisionCutover: false },
  load: {
    zipfExponent: 1.1,
    model: { tokensPerSecond: 20, streamLength: 40 },
    channel: { updatesPerInbound: 2 },
    heavy: { concurrency: 12 },
    cold: { bursts: 8, burstSize: 8 },
  },
  budgets: D3_BUDGETS,
});
