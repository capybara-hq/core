import { ApiClientError } from "../api";
import type { Owner } from "../components";

/** One skill of a `plugin.skill_conflict` error: the org's own skill, or another plugin's. */
export type SkillConflict = {
  skill: string;
  source: { kind: "org" } | { kind: "plugin"; name: string; version: string };
};

/** The skills a `plugin.skill_conflict` error names (its envelope details), else empty. */
export function skillConflictsOfError(e: unknown): SkillConflict[] {
  if (!(e instanceof ApiClientError) || e.code !== "plugin.skill_conflict") return [];
  return e.rawDetails.flatMap((d): SkillConflict[] => {
    if (typeof d !== "object" || d === null) return [];
    const { skill, source } = d as Record<string, unknown>;
    if (typeof skill !== "string" || typeof source !== "object" || source === null) return [];
    const s = source as Record<string, unknown>;
    if (s.kind === "plugin" && typeof s.name === "string") {
      const version = typeof s.version === "string" ? s.version : "";
      return [{ skill, source: { kind: "plugin", name: s.name, version } }];
    }
    return [{ skill, source: { kind: "org" } }];
  });
}

/**
 * The owner a `plugin.name_taken` or `extension.name_conflict` error names (its envelope details
 * `[{ owner }]`, ruling P3-14), else null.
 */
export function ownerOfError(e: unknown): Owner | null {
  if (!(e instanceof ApiClientError)) return null;
  if (e.code !== "plugin.name_taken" && e.code !== "extension.name_conflict") return null;
  for (const d of e.rawDetails) {
    if (typeof d !== "object" || d === null) continue;
    const o = (d as Record<string, unknown>).owner;
    if (typeof o !== "object" || o === null) continue;
    const x = o as Record<string, unknown>;
    if (x.kind === "platform") return { kind: "platform" };
    if (x.kind === "org" && typeof x.orgId === "string" && typeof x.name === "string") {
      return { kind: "org", orgId: x.orgId, name: x.name };
    }
  }
  return null;
}

/**
 * Codes whose envelope details name what the copy cannot (the host, repo, ref or commit, the
 * refused entry, why a version is not an upgrade target); rendered as localized detail lines.
 */
export const DETAILED_CODES = new Set([
  "marketplace.host_not_allowed",
  "marketplace.private_address",
  "marketplace.redirect",
  "marketplace.git_failed",
  "marketplace.git_too_large",
  "marketplace.git_unsupported_entry",
  "marketplace.path_unsupported",
  "plugin.upgrade_target_invalid",
]);

/** The string fields of the first envelope detail of a {@link DETAILED_CODES} error, else null. */
export function errorDetailOf(e: unknown): { code: string; detail: Record<string, string> } | null {
  if (!(e instanceof ApiClientError) || !DETAILED_CODES.has(e.code)) return null;
  const d = e.rawDetails[0];
  if (typeof d !== "object" || d === null) return null;
  const detail: Record<string, string> = {};
  for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
    if (typeof v === "string") detail[k] = v;
  }
  return { code: e.code, detail };
}

/**
 * The dependency a `catalog.dependency_*` error names (its envelope details carry no `message`, so
 * `issueLines` drops them): `{ dependency, range }` / `{ dependency }`, or the `cycle`.
 */
export function dependencyOfError(e: unknown): { dependency: string } | { cycle: string } | null {
  if (!(e instanceof ApiClientError) || !e.code.startsWith("catalog.dependency_")) return null;
  const d = e.rawDetails[0];
  if (typeof d !== "object" || d === null) return null;
  const { dependency, range, cycle } = d as Record<string, unknown>;
  if (typeof dependency === "string") {
    return { dependency: typeof range === "string" ? `${dependency} ${range}` : dependency };
  }
  if (Array.isArray(cycle) && cycle.every((x) => typeof x === "string")) {
    return { cycle: cycle.join(" → ") };
  }
  return null;
}
