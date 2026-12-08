import { D3_BUDGETS, defineProfile } from "../profile.js";

/**
 * The `ci` profile (isolation capacity spec §8): 2 replicas, one 1k-member org plus one heavy
 * principal, 10 minutes of steady load per arm. Today's isolated host limits are the baseline;
 * misses are advisory (ruled 2026-12-04).
 */
export const ciProfile = defineProfile({
  name: "ci",
  description: "2 replicas, a 1k-member org plus one heavy principal, 10 min steady per arm",
  replicas: [2],
  deployments: [{ name: "ci", orgs: [{ name: "org-1k", members: 1_000, heavyPrincipals: 1 }] }],
  durationMs: 10 * 60_000,
  warmupMs: 15_000,
  scenarios: { rollingUpgrade: false, revisionCutover: false },
  load: {
    zipfExponent: 1.1,
    // §1: 20 coalesced delta frames per stream per second; a 2 s answer.
    model: { tokensPerSecond: 20, streamLength: 40 },
    // §1: 3 sends and updates per inbound event (one send, two updates).
    channel: { updatesPerInbound: 2 },
    heavy: { concurrency: 12 },
    // 8 per burst stays within today's 8 preflights per org and extension (lanes.ts).
    cold: { bursts: 40, burstSize: 8 },
  },
  budgets: D3_BUDGETS,
});
