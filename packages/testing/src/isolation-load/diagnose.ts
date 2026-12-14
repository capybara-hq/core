import { join } from "node:path";
import { mixLoad } from "./load-model.js";
import { defineProfile } from "./profile.js";
import { capacityProfile } from "./profiles/capacity.js";
import { runIsolationLoad } from "./run.js";

const mode = process.argv[2];
const mix = process.argv[3];
const laneClass = process.env.LANE_CLASS;
if (laneClass !== "standard" && laneClass !== "auto" && laneClass !== "stream")
  throw new Error("Missing lane class");
if (
  !process.env.OUT ||
  (mode !== "probed" && mode !== "unprobed") ||
  (mix !== "reference" && mix !== "channel-heavy")
)
  throw new Error("Missing diagnostic parameters");
const members = 500;
const load = mixLoad(members, mix);
const measured = mode === "probed";
const { report, broken } = await runIsolationLoad({
  profile: defineProfile({
    ...capacityProfile,
    ramp: undefined,
    durationMs: 120000,
    load: { ...capacityProfile.load, cold: { bursts: 28, burstSize: 8 } },
    deployments: [{ name: mix, orgs: [{ name: mix, members, heavyPrincipals: 0 }] }],
  }),
  capacity: { laneClass },
  seed: 1,
  diagnostics: measured,
  spans: measured && process.env.SPANS === "true",
  stall: measured,
  outDir: join(process.env.OUT, mode),
  step: {
    members,
    heavyPrincipals: 0,
    schedule: {
      offered: load.steady,
      steadyMs: 60000,
      burst: { offered: load.burst, durationMs: 60000 },
    },
  },
  log: console.log,
});
console.log(mix, mode, report.status, broken ?? "completed");
if (!report.windows || !report.arms.control || !report.arms.isolated || broken)
  process.exitCode = 1;
