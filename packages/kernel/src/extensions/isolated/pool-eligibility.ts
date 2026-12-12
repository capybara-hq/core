import { permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import type { CapacityLaneMode } from "../../config/capacity-presets.js";
import type { GrantAuthority } from "../revision-grants.js";
import type { WorkKind } from "./lane-groups.js";

/** Only after ordinary grant and org admission. Undefined denotes an unresolved source. */
export interface PoolEvidence {
  owners: readonly (string | null | undefined)[];
  scope: "all" | "optional" | "named";
  authority: GrantAuthority;
  reviewed: boolean;
  keys: readonly string[];
  realms: Readonly<Record<string, readonly string[]>>;
  isolated: boolean;
  workerSafe: boolean;
}

export function poolEligible(e: PoolEvidence): boolean {
  return (
    e.isolated &&
    e.workerSafe &&
    e.reviewed &&
    e.owners.length > 0 &&
    e.owners.every((owner) => owner === null) &&
    (e.scope === "all" || e.scope === "optional") &&
    (e.authority === "operator" || e.authority === "super_admin") &&
    Object.keys(e.realms).length === 0 &&
    e.keys.every((key) => {
      const [entry, ...others] = permissionCatalogMatches(key);
      return (
        entry !== undefined &&
        others.length === 0 &&
        entry.family !== "permissions.secrets.rawread" &&
        entry.family !== "execution.full-access"
      );
    })
  );
}

type Demand = Record<WorkKind, number>;
export function resolvePlacement(input: {
  mode: CapacityLaneMode;
  extension?: CapacityLaneMode | undefined;
  org?: "dedicated" | "inherit" | undefined;
  eligible: boolean;
  capacity: Demand;
  /** Supplied only for a complete, current per-org window. */
  p95?: Demand | undefined;
}): "pooled" | "dedicated" {
  if (!input.eligible || input.org === "dedicated") return "dedicated";
  const mode = input.extension ?? input.mode;
  if (mode !== "auto") return mode;
  const { p95, capacity } = input;
  if (!p95) return "dedicated";
  for (const work of ["unary", "stream"] as const) {
    if (!Number.isSafeInteger(p95[work]) || p95[work] < 0 || !(p95[work] * 10 < capacity[work] * 7))
      return "dedicated";
  }
  return "pooled";
}
