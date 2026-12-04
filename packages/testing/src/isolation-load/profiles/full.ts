import { D3_BUDGETS, defineProfile } from "../profile.js";

/**
 * The `full` profile (isolation capacity spec §8), declared for tasks 4.1e and 4.3a: the 10k and
 * 100k orgs of §1 and the reference large deployment (one 100k org plus four 5k orgs) on 2, 4, 8
 * and 16 replicas, 30 minutes steady plus a burst, with a rolling upgrade and a revision cutover
 * during the run. Its shape is validated here; the runner refuses it until those tasks land.
 */
export const fullProfile = defineProfile({
  name: "full",
  description:
    "10k and 100k orgs and the reference large deployment on 2/4/8/16 replicas, 30 min steady plus a burst, rolling upgrade and revision cutover",
  replicas: [2, 4, 8, 16],
  deployments: [
    { name: "org-10k", orgs: [{ name: "org-10k", members: 10_000, heavyPrincipals: 4 }] },
    { name: "org-100k", orgs: [{ name: "org-100k", members: 100_000, heavyPrincipals: 16 }] },
    {
      name: "reference",
      orgs: [
        { name: "org-100k", members: 100_000, heavyPrincipals: 16 },
        { name: "org-5k-a", members: 5_000, heavyPrincipals: 1 },
        { name: "org-5k-b", members: 5_000, heavyPrincipals: 1 },
        { name: "org-5k-c", members: 5_000, heavyPrincipals: 1 },
        { name: "org-5k-d", members: 5_000, heavyPrincipals: 1 },
      ],
    },
  ],
  durationMs: 30 * 60_000,
  warmupMs: 60_000,
  burst: { durationMs: 5 * 60_000 },
  scenarios: { rollingUpgrade: true, revisionCutover: true },
  load: {
    zipfExponent: 1.1,
    model: { tokensPerSecond: 20, streamLength: 40 },
    channel: { updatesPerInbound: 2 },
    heavy: { concurrency: 16 },
    cold: { bursts: 200, burstSize: 8 },
  },
  budgets: D3_BUDGETS,
});
