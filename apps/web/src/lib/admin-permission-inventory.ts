import { apiFetch } from "./api";

// Fields used by the UI from the draft extension permissions schemas in core #1474.
interface Revision {
  version: string;
  sha512: string | null;
}

export type PermissionStatus =
  | "granted"
  | "partially_revoked"
  | "missing_grant"
  | "awaiting_acknowledgement"
  | "scope_exceeds_grant"
  | "realm_uncovered"
  | "missing_purposes"
  /** A live grant made by automatic approval, which does not count in production. */
  | "auto_refused"
  | "unknown_digest"
  | "unreadable";

type ExecutionRealm = "server" | "browser" | "device";

interface RevisionPlacement {
  replicaId: string;
  version: string;
  host: "available" | "not_configured" | "failing";
  placement:
    | "in_process"
    | "isolated"
    | "unavailable"
    | "pending_review"
    | "client_only"
    | "declarative";
  uncovered: Partial<Record<ExecutionRealm, string[]>>;
  hostReasonRetired: boolean;
}

export interface PermissionInventoryEntry {
  plugin: string;
  revision: Revision;
  source: string;
  catalogItemId: string | null;
  required: boolean;
  status: PermissionStatus;
  decision: {
    status: PermissionStatus;
    wouldServe: boolean;
    /** Keys without a bilingual purpose: the revision must be republished. */
    missingPurposes: string[];
    /** Per realm, the forcing keys its own grant does not cover. */
    uncoveredForcing?: Partial<Record<ExecutionRealm, string[]>>;
  };
  grant: { withdrawn: string[]; serving: string[] } | null;
  /** The install's approved revision when it is another one (an upgrade waiting for review). */
  approved: (Revision & { generation: number }) | null;
  candidate: (Revision & { unavailable?: "unreadable"; reviewAfterInstall?: true }) | null;
  placements: RevisionPlacement[];
}

export interface PermissionInventory {
  entries: PermissionInventoryEntry[];
  missingRequired: string[];
}

export const getPermissionInventory = () =>
  apiFetch<PermissionInventory>("/api/v1/admin/extension-permissions");

export const hasUnsupportedHost = (entry: PermissionInventoryEntry) =>
  entry.placements.some((execution) => execution.placement === "unavailable");

export const isPendingRevision = (entry: PermissionInventoryEntry) =>
  pendingCandidate(entry) !== null ||
  !entry.decision.wouldServe ||
  entry.placements.some(
    ({ placement }) => placement === "unavailable" || placement === "pending_review",
  );

export const inventoryPluginHref = (entry: PermissionInventoryEntry) =>
  entry.catalogItemId === null
    ? `/admin/plugins/extensions/${encodeURIComponent(entry.plugin)}`
    : `/admin/plugins/${encodeURIComponent(entry.catalogItemId)}`;

/** A held-back revision that cannot be confirmed: it must be republished with its purposes. */
export const needsRepublish = (entry: PermissionInventoryEntry) =>
  !reviewCandidate(entry) &&
  (entry.status === "missing_purposes" || entry.decision.missingPurposes.length > 0);

/**
 * Where a held-back revision is acted on (#1512): the confirm page, unless it cannot be confirmed
 * (missing purposes), then the plugin's page.
 */
export const inventoryActionHref = (entry: PermissionInventoryEntry) =>
  needsRepublish(entry)
    ? inventoryPluginHref(entry)
    : `/admin/plugins/extensions/${encodeURIComponent(entry.plugin)}/permissions`;

/** The realms whose full access the revision still needs confirmed (from its admission decision). */
export const pendingFullAccessRealms = (entry: PermissionInventoryEntry): ExecutionRealm[] =>
  (["server", "browser", "device"] as const).filter(
    (realm) => (entry.decision.uncoveredForcing?.[realm] ?? []).length > 0,
  );

/**
 * The candidate revision when it is another one than the revision the install runs: a candidate
 * equal to the running revision waits for nothing, so it is not shown as pending.
 */
export const pendingCandidate = (entry: PermissionInventoryEntry) =>
  entry.candidate !== null &&
  (entry.candidate.version !== entry.revision.version ||
    entry.candidate.sha512 !== entry.revision.sha512)
    ? entry.candidate
    : null;

/** The review endpoint addresses a blocked install before its staged update. */
export const reviewCandidate = (entry: PermissionInventoryEntry) =>
  entry.candidate?.reviewAfterInstall ? null : pendingCandidate(entry);

/** Every replica of every entry lacks an isolation supervisor: a condition of the host, not a row. */
export const hostWithoutSupervisor = (entries: PermissionInventoryEntry[]) => {
  const placements = entries.flatMap((e) => e.placements);
  return placements.length > 0 && placements.every((p) => p.host === "not_configured");
};

/** Only move routine replica lines into revision details. Keep disagreements and warnings inline. */
export function canSummarizePlacements(row: PermissionInventoryEntry, hostWide: boolean): boolean {
  const first = row.placements[0];
  return (
    !!first &&
    row.status === "granted" &&
    row.decision.status === "granted" &&
    row.decision.wouldServe &&
    !pendingCandidate(row) &&
    !row.grant?.withdrawn.length &&
    !row.decision.missingPurposes.length &&
    !Object.keys(row.decision.uncoveredForcing ?? {}).length &&
    row.placements.every(
      (item) =>
        item.version === row.revision.version &&
        item.placement === first.placement &&
        item.placement !== "pending_review" &&
        item.placement !== "unavailable" &&
        !item.hostReasonRetired &&
        !Object.keys(item.uncovered).length &&
        (item.host === "available" || (hostWide && item.host === "not_configured")),
    )
  );
}
