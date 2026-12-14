import { defineProfile } from "../profile.js";
import { capacityProfile } from "./capacity.js";

const ramp = capacityProfile.ramp;
if (!ramp) throw new Error("Missing capacity ramp");
export const scaleProfile = defineProfile({
  ...capacityProfile,
  name: "scale",
  description: "Synchronized reference ramp across two or three single-replica hosts",
  replicas: [2, 3],
  durationMs: 30 * 60_000,
  ramp: { ...ramp, mixes: ["reference"] },
  scenarios: { rollingUpgrade: true, revisionCutover: true },
});
