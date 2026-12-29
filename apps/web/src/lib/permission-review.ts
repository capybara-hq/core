import type { PersonalStorageStatus } from "./admin-isolation";
import { ApiClientError } from "./api";

// The web projection of the draft permission review contract in core #1474.
export type ReviewRealm = "server" | "browser" | "device";
export const REVIEW_REALMS = ["server", "browser", "device"] as const;

export type ReviewRisk = "informational" | "standard" | "sensitive" | "custodian" | "fullAccess";
export const REVIEW_RISKS = [
  "fullAccess",
  "custodian",
  "sensitive",
  "standard",
  "informational",
  "unknown",
] as const;

type Scope = { mode: "named" | "optional" | "all"; orgs: string[] };

export type TargetApprovalScope = { mode: "all" | "optional" } | { mode: "named"; orgs: string[] };
type PublisherIdentity = {
  issuer: string;
  identity: string;
  repository?: string;
  repositoryId?: string;
  ownerId?: string;
  workflow?: string;
  refClass?: string;
};
type Publisher = {
  evidence: "verified" | "pin_only" | "none";
  identity?: PublisherIdentity | null;
};

/** Where a realm runs: the kernel's execution decision mode. */
export type RealmPlacement = "none" | "isolated" | "full-access" | "unavailable";
export type ReviewPlacement = Record<ReviewRealm, RealmPlacement>;

export interface PermissionReviewRow {
  platformCredential?: true;
  key: string;
  zh: string;
  en: string;
  /** The permission catalog family of the key (null: no catalog row matched it). */
  family?: string | null;
  risk: ReviewRisk | null;
  reason: string | null;
  change: "added" | "retained" | "purpose_changed" | "regranted" | "broadened" | "withdrawn";
}

export interface RevisionPermissionReview {
  consent?: { kind: "review" | "granted" | "continuity" };
  hash: string;
  acknowledge: ReviewRealm[];
  blocked?: string;
  display: {
    rows: PermissionReviewRow[];
    missingPurposes: string[];
    unknownKeys: string[];
    removed: string[];
    execution: {
      realms: Partial<Record<ReviewRealm, string[]>>;
      /** The decision's modes on the host profile the review binds (configured or not). */
      server?: RealmPlacement;
      browser?: RealmPlacement;
      device?: RealmPlacement;
    };
    approvalScope: Scope;
    publisher: Publisher;
    previous: { approvalScope: Scope; publisher: Publisher } | null;
  };
}

export interface ExtensionPermissionReview {
  plugin: string;
  revision: { version: string; sha512: string };
  review: RevisionPermissionReview;
  confirmUrl: string;
  restoration?: ExtensionPermissionRestoration;
  scopeOrgNames?: string[];
  clientFiles?: { path: string; size: number }[];
  isolation: "not_configured" | "available" | "failing" | "unknown";
  personalStorage?: PersonalStorageStatus;
  /** Where each realm runs on the host now (live isolation; not bound by the review hash). */
  placement: ReviewPlacement;
  /** The private endpoint aliases as this deployment configures them (not bound by the hash). */
  privateEndpoints: PrivateEndpointReview;
}

/**
 * The private endpoint aliases beside a review (#1536): per alias the revision declares, the
 * origin the deployment configures for the plugin (null: not configured for it); the aliases that
 * list the plugin without a matching declaration. The kernel refuses requests through those
 * aliases. The review shows deployment config alongside the revision approval.
 */
export interface PrivateEndpointReview {
  declared: { alias: string; origin: string | null }[];
  undeclared: { alias: string; origin: string }[];
}

/** The permission family of a declared private endpoint alias. */
export const PRIVATE_ENDPOINT_FAMILY = "permissions.net.privateendpoints";

export interface ExtensionPermissionRestoration {
  hash: string;
  generation: number;
  disabledKeys: string[];
  choices: { key: string; realm?: ReviewRealm }[];
}

export interface ExtensionPermissionRestore {
  revision: ExtensionPermissionReview["revision"];
  reviewHash: string;
  generation: number;
  disabledKeys: string[];
  keys: string[];
  fullAccessAcknowledgement?: FullAccessAcknowledgement;
}

export interface ExtensionPermissionApproval {
  revision: ExtensionPermissionReview["revision"];
  reviewHash: string;
  approvalScope?: TargetApprovalScope;
  fullAccessAcknowledgement?: FullAccessAcknowledgement;
}

export type ExtensionPermissionApprovalResult = Pick<
  ExtensionPermissionReview,
  "plugin" | "revision"
> & {
  grant:
    | { status: "granted" | "kept"; generation: number }
    | { status: "continued"; generation: number; fullAccess: ReviewRealm[] }
    | { status: "skipped"; reason: string };
};

export function scopeReviewSearch(scope: TargetApprovalScope | undefined): string {
  if (scope === undefined) return "";
  const search = new URLSearchParams({ scope: scope.mode });
  if (scope.mode === "named") {
    for (const org of [...new Set(scope.orgs)].sort()) search.append("orgs", org);
  }
  return `?${search}`;
}

export function targetApprovalScope(
  search: Pick<URLSearchParams, "get" | "getAll">,
): TargetApprovalScope | undefined {
  const mode = search.get("scope");
  if (mode === "all" || mode === "optional") return { mode };
  const orgs = search.getAll("orgs");
  if (mode === "named" && orgs.length > 0) return { mode, orgs };
  return undefined;
}

export function scopeReviewRequired(
  error: unknown,
): { plugin: string; approvalScope: TargetApprovalScope } | undefined {
  if (
    !(error instanceof ApiClientError) ||
    error.status !== 409 ||
    error.code !== "plugin.scope_review_required"
  )
    return;
  const detail = error.rawDetails[0];
  if (
    typeof detail !== "object" ||
    detail === null ||
    !("plugin" in detail) ||
    typeof detail.plugin !== "string" ||
    detail.plugin === "" ||
    !("approvalScope" in detail)
  )
    return;
  const { plugin, approvalScope } = detail;
  if (typeof approvalScope !== "object" || approvalScope === null || !("mode" in approvalScope))
    return;
  const { mode } = approvalScope;
  if (mode === "all" || mode === "optional") return { plugin, approvalScope: { mode } };
  if (mode !== "named" || !("orgs" in approvalScope)) return;
  const { orgs } = approvalScope;
  if (
    Array.isArray(orgs) &&
    orgs.length > 0 &&
    orgs.every((org) => typeof org === "string" && org !== "")
  ) {
    return { plugin, approvalScope: { mode, orgs } };
  }
}

export function extensionPermissionConfirmHref(
  name: string,
  scope?: TargetApprovalScope,
  back?: string,
): string {
  const search = new URLSearchParams(scopeReviewSearch(scope));
  if (back !== undefined) search.set("back", back);
  return `/admin/plugins/extensions/${encodeURIComponent(name)}/permissions${search.size > 0 ? `?${search}` : ""}`;
}

export interface FullAccessAcknowledgement {
  platformCredentialKeys?: string[];
  reviewHash: string;
  realms: ReviewRealm[];
}

export function fullAccessAcknowledgement(
  review: RevisionPermissionReview | undefined,
  checked: FullAccessAcknowledgement | undefined,
): FullAccessAcknowledgement | undefined {
  if (
    review === undefined ||
    review.acknowledge.length === 0 ||
    checked?.reviewHash !== review.hash ||
    !review.acknowledge.every((realm) => checked.realms.includes(realm))
  ) {
    return undefined;
  }
  return { reviewHash: review.hash, realms: review.acknowledge };
}

const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;
const IDENTITY_FIELDS = [
  "issuer",
  "identity",
  "repository",
  "repositoryId",
  "ownerId",
  "workflow",
  "refClass",
] as const;

export function permissionUpgradeDiff(display: RevisionPermissionReview["display"]) {
  const before = display.previous;
  if (before === null) return undefined;
  const { publisher, approvalScope } = display;
  const oldIdentity = before.publisher.identity;
  const newIdentity = publisher.identity;
  return {
    broadened: display.rows.filter(
      ({ change }) => change === "added" || change === "broadened" || change === "regranted",
    ),
    publisherChanged:
      before.publisher.evidence !== publisher.evidence ||
      IDENTITY_FIELDS.some((field) => oldIdentity?.[field] !== newIdentity?.[field]),
    scopeWidened:
      SCOPE_BREADTH[approvalScope.mode] > SCOPE_BREADTH[before.approvalScope.mode] ||
      (approvalScope.mode === "named" &&
        before.approvalScope.mode === "named" &&
        approvalScope.orgs.some((org) => !before.approvalScope.orgs.includes(org))),
    changed: display.rows.filter(({ change }) => change === "purpose_changed"),
    withdrawn: display.rows.filter(({ change }) => change === "withdrawn"),
    removed: display.removed,
  };
}

export const ISOLATION_GUIDANCE =
  "https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#host-preflight";
export const ISOLATION_HOST_CHECK = "capybara doctor isolation";

// ---- the confirm page's view model (option A, #1512) -----------------------------------------

/** The kernel's own forcing keys, which name no declared permission. */
const HOST_NO_ISOLATION = "host.no-isolation";
const CONFIG_UNSUPPORTED = "execution.config.unsupported";
const IDENTITY_UNSUPPORTED = "execution.identity.unsupported";
const PROVIDER_UNSUPPORTED = "execution.provider.unsupported:";
const FULL_ACCESS_ROW = "execution.full-access:";
/** A declared host service: it runs on the person's device as them, outside the sandbox. */
const HOST_SERVICE = "permissions.deviceaccess.host:";

/** One reason a realm runs with full access: a family of forcing keys, counted. */
export type ForcingReason =
  | { kind: "family"; family: string; count: number }
  | { kind: "provider"; point: string }
  /** A host service, named: it runs as the device's owner, outside the device sandbox. */
  | { kind: "hostService"; service: string }
  | { kind: "host" }
  | { kind: "config" }
  | { kind: "identity" };

export interface RealmRow {
  realm: ReviewRealm;
  placement: RealmPlacement;
  /** Why the realm runs with full access (empty unless `full-access`). */
  reasons: ForcingReason[];
}

/** Rows of one family that share one purpose: one line on the page. */
export interface PurposeGroup {
  family: string | null;
  zh: string;
  en: string;
  reason: string | null;
  /** The keys without their family prefix (`browser_click`, `POST /ui/stream-ticket`). */
  keys: string[];
}

export interface RiskTier {
  risk: (typeof REVIEW_RISKS)[number];
  /** Rows in the tier. */
  count: number;
  /** Distinct purposes in the tier. */
  purposes: number;
  groups: PurposeGroup[];
}

export interface PermissionReviewModel {
  realms: RealmRow[];
  /** Full access, custodian, sensitive: open, they need reading. */
  attention: RiskTier[];
  /** Standard, informational, unknown keys: folded with their counts. */
  quiet: RiskTier[];
}

const ATTENTION = new Set<string>(["fullAccess", "custodian", "sensitive"]);

/** The part of a key after its family prefix: what the page shows in mono. */
export function shortKey(key: string): string {
  const colon = key.indexOf(":");
  return colon < 0 ? key : key.slice(colon + 1);
}

/** The family of a key: the kernel's row family, else the part before the first colon. */
const familyOf = (key: string, rows: Map<string, PermissionReviewRow>): string => {
  const family = rows.get(key)?.family;
  if (family) return family;
  const colon = key.indexOf(":");
  return colon < 0 ? key : key.slice(0, colon);
};

function collectForcingReasons(
  realm: ReviewRealm,
  forcing: readonly string[] | undefined,
  rows: Map<string, PermissionReviewRow>,
): ForcingReason[] {
  const reasons: ForcingReason[] = [];
  const families = new Map<string, number>();
  for (const key of forcing ?? []) {
    if (key === HOST_NO_ISOLATION) reasons.push({ kind: "host" });
    else if (key === CONFIG_UNSUPPORTED) reasons.push({ kind: "config" });
    else if (key === IDENTITY_UNSUPPORTED) reasons.push({ kind: "identity" });
    else if (key.startsWith(PROVIDER_UNSUPPORTED)) {
      reasons.push({ kind: "provider", point: key.slice(PROVIDER_UNSUPPORTED.length) });
    } else if (realm === "device" && key.startsWith(HOST_SERVICE)) {
      reasons.push({ kind: "hostService", service: key.slice(HOST_SERVICE.length) });
    } else {
      const family = familyOf(key, rows);
      families.set(family, (families.get(family) ?? 0) + 1);
    }
  }
  for (const [family, count] of families) reasons.push({ kind: "family", family, count });
  return reasons;
}

/**
 * Where each realm runs and why. `placement` is the live one (the review route's); without it
 * (the import review) the display's own modes. The server and the browser are always listed,
 * the device only with full access.
 */
export function realmRows(
  display: RevisionPermissionReview["display"],
  placement?: ReviewPlacement,
): RealmRow[] {
  const rows = new Map(display.rows.map((row) => [row.key, row]));
  const out: RealmRow[] = [];
  for (const realm of REVIEW_REALMS) {
    const forcing = display.execution.realms[realm];
    const withdrawn = rows.get(`execution.full-access:${realm}`)?.change === "withdrawn";
    const mode: RealmPlacement =
      (withdrawn ? "unavailable" : undefined) ??
      placement?.[realm] ??
      display.execution[realm] ??
      (forcing !== undefined ? "full-access" : "none");
    if (realm === "device" && mode !== "full-access") continue;
    const reasons = mode === "full-access" ? collectForcingReasons(realm, forcing, rows) : [];
    out.push({ realm, placement: mode, reasons });
  }
  return out;
}

/** The rows of one risk tier grouped by family, then by identical purpose. */
function tierOf(risk: RiskTier["risk"], rows: PermissionReviewRow[]): RiskTier {
  const groups = new Map<string, PurposeGroup>();
  for (const row of rows) {
    const family = row.family ?? null;
    const id = JSON.stringify([family, row.zh, row.en]);
    const group = groups.get(id);
    if (group) group.keys.push(shortKey(row.key));
    else {
      groups.set(id, {
        family,
        zh: row.zh,
        en: row.en,
        reason: row.reason,
        keys: [shortKey(row.key)],
      });
    }
  }
  const list = [...groups.values()].sort(
    (a, b) => (a.family ?? "").localeCompare(b.family ?? "") || b.keys.length - a.keys.length,
  );
  return {
    risk,
    count: rows.length,
    purposes: new Set(rows.map((row) => `${row.zh}\u0000${row.en}`)).size,
    groups: list,
  };
}

/**
 * The confirm page's model: realms with their reasons, then the risk tiers. The kernel-written
 * `execution.full-access:*` rows are left out of the tiers: the placement card shows them.
 */
export function permissionReviewModel(
  review: RevisionPermissionReview,
  placement?: ReviewPlacement,
): PermissionReviewModel {
  const rows = review.display.rows.filter(
    (row) => row.change !== "withdrawn" && !row.key.startsWith(FULL_ACCESS_ROW),
  );
  const attention: RiskTier[] = [];
  const quiet: RiskTier[] = [];
  for (const risk of REVIEW_RISKS) {
    const inTier = rows.filter((row) => (row.risk ?? "unknown") === risk);
    if (inTier.length === 0) continue;
    (ATTENTION.has(risk) ? attention : quiet).push(tierOf(risk, inTier));
  }
  return { realms: realmRows(review.display, placement), attention, quiet };
}

/** The family's i18n key under `catalog.admin.permissionReview.family` (dots are nesting there). */
export const familyMessageKey = (family: string) => family.replaceAll(".", "_");
