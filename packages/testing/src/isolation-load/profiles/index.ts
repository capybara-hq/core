import type { IsolationLoadProfile } from "../profile.js";
import { capacityProfile } from "./capacity.js";
import { ciProfile } from "./ci.js";
import { scaleProfile } from "./scale.js";

export { capacityProfile, ciProfile, scaleProfile };

export const PROFILES: Readonly<Record<string, IsolationLoadProfile>> = {
  scale: scaleProfile,
  ci: ciProfile,
  capacity: capacityProfile,
};

export function profileNamed(name: string): IsolationLoadProfile {
  const profile = PROFILES[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}": use one of ${Object.keys(PROFILES).join(", ")}`);
  }
  return profile;
}
