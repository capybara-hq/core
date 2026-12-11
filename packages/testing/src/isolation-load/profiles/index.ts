import type { IsolationLoadProfile } from "../profile.js";
import { capacityProfile } from "./capacity.js";
import { ciProfile } from "./ci.js";

export { capacityProfile, ciProfile };

export const PROFILES: Readonly<Record<string, IsolationLoadProfile>> = {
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
