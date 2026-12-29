import { createHash } from "node:crypto";
import {
  credentialPlacementKey,
  PERMISSION_CATALOG_VERSION,
  type PermissionRisk,
  permissionCatalogMatches,
} from "@capybara-hq/plugin-sdk";
import type { PublisherEvidence } from "../catalog/provenance.js";
import {
  isPlatformOriginKey,
  type PlatformReview,
  platformPurposes,
} from "../net/platform-routes.js";
import { canonicalJson } from "../tools/canonical-json.js";
import {
  type ExecutionDecision,
  type ExecutionInput,
  executionDecision,
  type HostIsolation,
} from "./execution-realm.js";
import { type PermissionSet, permissionKeys } from "./permission-set.js";
import { purposeRowsOf } from "./revision-approvals.js";
import {
  type ApprovalScope,
  EXECUTION_REALMS,
  type ExecutionRealm,
  effectiveKeys,
  effectiveRealms,
  fullAccessKey,
  type GrantAuthority,
  type PurposeRow,
  type RevisionGrant,
  type RevisionIdentity,
} from "./revision-grants.js";

/**
 * The reviewed display and its hash (extension permission model spec, "Review, updates and
 * provenance" step 1; plan task 1.2e). Pure. A review binds everything the approver is shown: the
 * exact revision, every permission row with its risk and bilingual purpose (the kernel-written rows
 * of migration warnings and full access included), the execution realms and their forcing keys,
 * the org scope, the approver authority, the publisher evidence, the previous approval and the diff
 * against it, and the risk-contract version. Any change to one of them changes the hash, so a
 * confirmation made against an older display is refused (1.3a) and a bootstrap batch hash (1.3c)
 * covers each revision's display.
 */

/** Bump when the display's shape or the meaning of a field changes. */
export const REVIEW_CONTRACT_VERSION = 1;

/**
 * The kernel-written purpose of full access in one realm: one fixed sentence per realm. The forcing
 * keys are bound separately (the grant's `realms`, the display's `execution.realms`), so a
 * continuation whose forcing keys shrink keeps an identical purpose row.
 */
export function fullAccessPurpose(realm: ExecutionRealm): PurposeRow {
  const zh = {
    server: "在内核进程中运行，拥有内核的权限",
    browser: "在应用页面中运行，拥有查看者的浏览器会话",
    device: "在设备沙箱之外运行，拥有设备用户的权限",
  }[realm];
  const en = {
    server: "Runs in the kernel process with the kernel's privileges",
    browser: "Runs in the app page with the viewer's browser session",
    device: "Runs outside the device sandbox as the device user",
  }[realm];
  return { key: fullAccessKey(realm), zh, en };
}

/**
 * The purpose rows a grant for this revision records: the declared purposes, the kernel's rows of
 * migration warnings and signing templates ({@link purposeRowsOf}) and one full-access row per realm of the decision.
 * `missing` lists declared keys without a purpose (the revision must be republished with them).
 */
export function grantPurposeRows(
  set: PermissionSet,
  decision: Pick<ExecutionDecision, "fullAccess">,
  review?: PlatformReview & { revision: RevisionIdentity },
): { rows: PurposeRow[]; missing: string[] } {
  const { rows, missing } = purposeRowsOf(set);
  if (review) rows.push(...platformPurposes(review.revision.plugin, set.permissions, review));
  const realms = Object.entries(decision.fullAccess) as [ExecutionRealm, string[]][];
  const full = realms.map(([realm]) => fullAccessPurpose(realm));
  return {
    rows: [...rows, ...full].sort((a, b) => {
      if (a.key < b.key) return -1;
      return a.key > b.key ? 1 : 0;
    }),
    missing,
  };
}

/**
 * Against the previous approval: `added` (new, or no previous approval), `retained` (served by the
 * previous grant with the same purpose), `purpose_changed`, `regranted` (the previous grant had
 * the key but revoked or retired it: confirming grants it again), or `broadened` (a full-access
 * realm the previous grant still serves, now forced by a key it does not cover, such as a retired
 * `host.no-isolation` coming back), or `withdrawn` (a scope review preserves the withdrawal).
 */
export type RowChange =
  | "added"
  | "retained"
  | "purpose_changed"
  | "regranted"
  | "broadened"
  | "withdrawn";

export interface ReviewRow extends PurposeRow {
  platformCredential?: true;
  family: string | null;
  risk: PermissionRisk | null;
  /** The kernel's risk sentence for the family. */
  reason: string | null;
  /** Against the previous approval; `added` without one. */
  change: RowChange;
}

export interface ReviewInput extends PlatformReview {
  personalStorage?: import("./personal-storage.js").PersonalStorageIdentity | undefined;
  revision: RevisionIdentity;
  set: PermissionSet;
  /** Where the revision runs: computed here from the set, so it cannot disagree with it. */
  host: HostIsolation;
  server: boolean;
  client?: ExecutionInput["client"];
  configSchemaIsolatable?: boolean;
  /** {@link ExecutionInput.unbrokeredSecrets}: shown only through the decision it changes. */
  unbrokeredSecrets?: readonly string[];
  /**
   * TESTS ONLY ({@link ExecutionInput.testIsolatedPoints}, from `KERNEL_ISOLATION_TEST_SEAMS`):
   * only the decision it changes is displayed, never the list itself.
   */
  testIsolatedPoints?: readonly string[] | undefined;
  approvalScope: ApprovalScope;
  authority: GrantAuthority;
  publisher: PublisherEvidence;
  /** The digest of the verified attestations, when there are some. */
  evidenceDigest?: string | undefined;
  /** The live grant of the install's approved revision, if any. */
  previous?: RevisionGrant | undefined;
  /**
   * Replacing the live generation of the same revision restores nothing it withdrew: `true` keeps
   * its revocations and retirements (a wider scope), `"revocations"` its revocations only (a new
   * review of the realms this host forces consents to the host reasons again).
   */
  preserveWithdrawals?: boolean | "revocations";
}

export interface ReviewDisplay {
  personalStorage?: import("./personal-storage.js").PersonalStorageIdentity;
  contract: number;
  catalog: number;
  revision: RevisionIdentity;
  rows: ReviewRow[];
  /** Declared keys without a purpose: the review cannot be confirmed until republished. */
  missingPurposes: string[];
  /** Keys of the previous approval this revision no longer has. */
  removed: string[];
  execution: {
    kind: ExecutionDecision["kind"];
    server: ExecutionDecision["server"]["mode"];
    browser: ExecutionDecision["browser"]["mode"];
    device: ExecutionDecision["device"]["mode"];
    realms: Partial<Record<ExecutionRealm, string[]>>;
    /** False when a key matched no catalog row: the review cannot be confirmed. */
    confirmable: boolean;
  };
  unknownKeys: string[];
  approvalScope: { mode: ApprovalScope["mode"]; orgs: string[] };
  authority: GrantAuthority;
  publisher: PublisherEvidence;
  evidenceDigest: string | null;
  previous: {
    revision: RevisionIdentity;
    generation: number;
    reviewHash: string;
    state: RevisionGrant["state"];
    disabledKeys: string[];
    retiredKeys: string[];
    retiredForcing: Partial<Record<ExecutionRealm, string[]>>;
    /** The full-access realms the previous grant still covers, net of revocation and retirement. */
    realms: Partial<Record<ExecutionRealm, string[]>>;
    approvalScope: { mode: ApprovalScope["mode"]; orgs: string[] };
    publisher: {
      evidence: RevisionGrant["publisherEvidence"];
      identity: RevisionGrant["publisher"];
    };
  } | null;
}

const sortedRealms = (realms: Partial<Record<ExecutionRealm, readonly string[]>>) =>
  Object.fromEntries(
    EXECUTION_REALMS.filter((realm) => realms[realm] !== undefined).map((realm) => [
      realm,
      [...(realms[realm] ?? [])].sort(),
    ]),
  ) as Partial<Record<ExecutionRealm, string[]>>;

function resolveWithdrawals(
  preserveWithdrawals: ReviewInput["preserveWithdrawals"],
  previous: RevisionGrant | undefined,
): RevisionGrant | undefined {
  if (preserveWithdrawals === "revocations" && previous) {
    return { ...previous, retiredKeys: [], retiredForcing: {} };
  }
  return preserveWithdrawals ? previous : undefined;
}

function classifyRowChange(
  row: PurposeRow,
  old: PurposeRow | undefined,
  realm: ExecutionRealm | undefined,
  serving: ReadonlySet<string>,
  withdrawn: ReadonlySet<string>,
  realms: Partial<Record<ExecutionRealm, string[]>>,
  previousRealms: Partial<Record<ExecutionRealm, string[]>>,
): RowChange {
  if (withdrawn.has(row.key) || (realm !== undefined && realms[realm] === undefined)) {
    return "withdrawn";
  }
  if (!old) return "added";
  if (!serving.has(row.key)) return "regranted";
  const covered = new Set(realm ? (previousRealms[realm] ?? []) : []);
  const broadened =
    realm !== undefined && (realms[realm] ?? []).some((forcing) => !covered.has(forcing));
  if (broadened) return "broadened";
  return old.zh === row.zh && old.en === row.en ? "retained" : "purpose_changed";
}

/** The canonical display of a review: what the approver sees, in a stable order. */
export function reviewDisplay(input: ReviewInput): ReviewDisplay {
  const execution = executionDecision({
    plugin: input.revision.plugin,
    keys: permissionKeys(input.set),
    server: input.server,
    client: input.client,
    host: input.host,
    ...(input.configSchemaIsolatable !== undefined && {
      configSchemaIsolatable: input.configSchemaIsolatable,
    }),
    ...(input.unbrokeredSecrets !== undefined && { unbrokeredSecrets: input.unbrokeredSecrets }),
    ...(input.testIsolatedPoints !== undefined && { testIsolatedPoints: input.testIsolatedPoints }),
  });
  const { rows, missing } = grantPurposeRows(input.set, execution, input);
  const previous = input.previous;
  const before = new Map(previous?.purposes.map((row) => [row.key, row]) ?? []);
  const serving = new Set(previous ? effectiveKeys(previous) : []);
  const previousRealms = previous ? effectiveRealms(previous) : {};
  const fullAccessRealm = new Map(
    EXECUTION_REALMS.map((realm) => [fullAccessKey(realm), realm] as const),
  );
  const withdrawals = resolveWithdrawals(input.preserveWithdrawals, previous);
  const withdrawn = new Set([
    ...(withdrawals?.disabledKeys ?? []),
    ...(withdrawals?.retiredKeys ?? []),
  ]);
  const realms = withdrawals
    ? effectiveRealms({
        keys: rows.map(({ key }) => key),
        realms: execution.fullAccess,
        disabledKeys: withdrawals.disabledKeys,
        retiredKeys: withdrawals.retiredKeys,
        retiredForcing: withdrawals.retiredForcing,
      })
    : execution.fullAccess;
  const mode = (realm: ExecutionRealm) =>
    execution[realm].mode === "full-access" && realms[realm] === undefined
      ? "unavailable"
      : execution[realm].mode;
  const platformKeys = new Set(
    input.set.permissions.credentialPlacements
      ?.filter((item) => item.platformCredential)
      .map(credentialPlacementKey),
  );
  const reviewRows: ReviewRow[] = rows.map((row) => {
    const [match] = permissionCatalogMatches(row.key);
    const change = classifyRowChange(
      row,
      before.get(row.key),
      fullAccessRealm.get(row.key),
      serving,
      withdrawn,
      realms,
      previousRealms,
    );
    return {
      ...row,
      ...((platformKeys.has(row.key) || isPlatformOriginKey(row.key)) && {
        platformCredential: true as const,
      }),
      family: match?.family ?? null,
      risk: match?.risk ?? null,
      reason: match?.reason ?? null,
      change,
    };
  });
  const current = new Set(rows.map((row) => row.key));
  return {
    contract: REVIEW_CONTRACT_VERSION,
    ...(input.personalStorage && { personalStorage: input.personalStorage }),
    catalog: PERMISSION_CATALOG_VERSION,
    revision: { ...input.revision },
    rows: reviewRows,
    missingPurposes: [...missing].sort(),
    removed: (previous?.keys ?? []).filter((key) => !current.has(key)).sort(),
    execution: {
      kind: execution.kind,
      server: mode("server"),
      browser: mode("browser"),
      device: mode("device"),
      realms,
      confirmable: execution.confirmable,
    },
    unknownKeys: [...execution.unknownKeys],
    approvalScope: {
      mode: input.approvalScope.mode,
      orgs:
        input.approvalScope.mode === "named" ? [...new Set(input.approvalScope.orgs)].sort() : [],
    },
    authority: input.authority,
    publisher: input.publisher,
    evidenceDigest: input.evidenceDigest ?? null,
    previous: previous
      ? {
          revision: { ...previous.revision },
          generation: previous.generation,
          reviewHash: previous.reviewHash,
          state: previous.state,
          disabledKeys: [...previous.disabledKeys].sort(),
          retiredKeys: [...previous.retiredKeys].sort(),
          retiredForcing: sortedRealms(previous.retiredForcing),
          realms: sortedRealms(previousRealms),
          approvalScope: {
            mode: previous.approvalScope.mode,
            orgs:
              previous.approvalScope.mode === "named"
                ? [...new Set(previous.approvalScope.orgs)].sort()
                : [],
          },
          publisher: { evidence: previous.publisherEvidence, identity: previous.publisher },
        }
      : null,
  };
}

/** `review:v<contract>:<sha256 hex of the canonical display>`. */
export function revisionReviewHash(display: ReviewDisplay): string {
  return `review:v${display.contract}:${createHash("sha256").update(canonicalJson(display)).digest("hex")}`;
}
