import type { E2bBuildPhase } from "./types.js";

/** A finished build may still require a different super admin to apply it. */
export function templateState(
  alias: string | null,
  latest: E2bBuildPhase | undefined,
  current: boolean | undefined,
) {
  switch (latest) {
    case "requested":
    case "submitted":
    case "building":
      return "building";
    case "failed":
      return "failed";
    case "ready":
      return "awaiting_apply";
  }
  if (!alias) return "not_built";
  if (current === undefined) return "manual";
  return current ? "ready" : "outdated";
}
