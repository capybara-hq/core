import type { IsolationLoadProfile } from "../profile.js";
import { ciProfile } from "./ci.js";
import { fullProfile } from "./full.js";

export { ciProfile, fullProfile };

export const PROFILES: Readonly<Record<string, IsolationLoadProfile>> = {
  ci: ciProfile,
  full: fullProfile,
};

export function profileNamed(name: string): IsolationLoadProfile {
  const profile = PROFILES[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}": use one of ${Object.keys(PROFILES).join(", ")}`);
  }
  return profile;
}
