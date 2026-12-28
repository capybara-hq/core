import { fileURLToPath } from "node:url";

export interface AllowEntry {
  /** `<METHOD> <path>` of the kernel route. */
  route: string;
  field: string;
  rule: string;
  reason: string;
}

/** Absolute path to the file defining {@link WEB_API_PARITY_ALLOW}, reported for stale entries. */
export const ALLOW_FILE = fileURLToPath(import.meta.url);

/**
 * Accepted differences, each with its reason. Prefer fixing the type on the side that drifted; an
 * entry here is for a difference that is intended (an entry matching no finding fails).
 */
export const WEB_API_PARITY_ALLOW: readonly AllowEntry[] = [
  {
    route: "POST /api/v1/admin/ui/actions/:plugin/:id",
    field: "conversationId",
    rule: "web-api-body-field",
    reason:
      "`postUiAction` serves both scopes: the context ids are set only inside an org (a platform page has no conversation or agent), and the platform route drops unknown keys",
  },
  {
    route: "POST /api/v1/admin/ui/actions/:plugin/:id",
    field: "agentId",
    rule: "web-api-body-field",
    reason:
      "`postUiAction` serves both scopes: the context ids are set only inside an org (a platform page has no conversation or agent), and the platform route drops unknown keys",
  },
  // The results route answers full rows or, with `?view=light`, light rows (one union type); the
  // check drops query strings, and the web reads only the light view, which always has them.
  ...["verdict", "driftCount", "errorCode", "toolCallsMatch", "textSimilarity", "updatedAt"].map(
    (f): AllowEntry => ({
      route: "GET /api/v1/orgs/:orgId/eval-runs/:runId/results",
      field: `items[].${f}`,
      rule: "web-api-type",
      reason:
        "the web reads `?view=light` only (`EvalResultLight`, every field present); the route's declared return is the union with the full view, which lacks the light-only fields, and query strings are not compared",
    }),
  ),
];
