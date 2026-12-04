import { createHash } from "node:crypto";
import {
  PERMISSION_CATALOG_VERSION,
  type PermissionRisk,
  permissionCatalogMatches,
} from "@capybara-hq/plugin-sdk";
import type { PublisherEvidence } from "../catalog/provenance.js";
import { canonicalJson } from "../tools/canonical-json.js";
import type { ExecutionDecision } from "./execution-realm.js";
import type { PermissionSet } from "./permission-set.js";
import { purposeRowsOf } from "./revision-approvals.js";
import {
  type ApprovalScope,
  type ExecutionRealm,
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

/** The kernel-written purpose of full access in one realm. */
export function fullAccessPurpose(
  realm: ExecutionRealm,
  forcingKeys: readonly string[],
): PurposeRow {
  const keys = forcingKeys.join(", ");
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
  return {
    key: fullAccessKey(realm),
    zh: `${zh}（原因：${keys}）`,
    en: `${en} (forced by ${keys})`,
  };
}

/**
 * The purpose rows a grant for this revision records: the declared purposes, the kernel's rows of
 * migration warnings ({@link purposeRowsOf}) and one full-access row per realm of the decision.
 * `missing` lists declared keys without a purpose (the revision must be republished with them).
 */
export function grantPurposeRows(
  set: PermissionSet,
  decision: Pick<ExecutionDecision, "fullAccess">,
): { rows: PurposeRow[]; missing: string[] } {
  const { rows, missing } = purposeRowsOf(set);
  const realms = Object.entries(decision.fullAccess) as [ExecutionRealm, string[]][];
  const full = realms.map(([realm, forcing]) => fullAccessPurpose(realm, forcing));
  return {
    rows: [...rows, ...full].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    missing,
  };
}

export type RowChange = "added" | "retained" | "purpose_changed";

export interface ReviewRow extends PurposeRow {
  family: string | null;
  risk: PermissionRisk | null;
  /** Against the previous approval; `added` without one. */
  change: RowChange;
}

export interface ReviewInput {
  revision: RevisionIdentity;
  set: PermissionSet;
  execution: ExecutionDecision;
  approvalScope: ApprovalScope;
  authority: GrantAuthority;
  publisher: PublisherEvidence;
  /** The digest of the verified attestations, when there are some. */
  evidenceDigest?: string | undefined;
  /** The live grant of the install's approved revision, if any. */
  previous?: RevisionGrant | undefined;
}

export interface ReviewDisplay {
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
  };
  unknownKeys: string[];
  approvalScope: { mode: ApprovalScope["mode"]; orgs: string[] };
  authority: GrantAuthority;
  publisher: PublisherEvidence;
  evidenceDigest: string | null;
  previous: { revision: RevisionIdentity; generation: number; reviewHash: string } | null;
}

/** The canonical display of a review: what the approver sees, in a stable order. */
export function reviewDisplay(input: ReviewInput): ReviewDisplay {
  const { rows, missing } = grantPurposeRows(input.set, input.execution);
  const previous = input.previous;
  const before = new Map(previous?.purposes.map((row) => [row.key, row]) ?? []);
  const reviewRows: ReviewRow[] = rows.map((row) => {
    const [match] = permissionCatalogMatches(row.key);
    const old = before.get(row.key);
    const change: RowChange = !old
      ? "added"
      : old.zh === row.zh && old.en === row.en
        ? "retained"
        : "purpose_changed";
    return {
      ...row,
      family: match?.family ?? null,
      risk: match?.risk ?? null,
      change,
    };
  });
  const current = new Set(rows.map((row) => row.key));
  return {
    contract: REVIEW_CONTRACT_VERSION,
    catalog: PERMISSION_CATALOG_VERSION,
    revision: { ...input.revision },
    rows: reviewRows,
    missingPurposes: [...missing].sort(),
    removed: (previous?.keys ?? []).filter((key) => !current.has(key)).sort(),
    execution: {
      kind: input.execution.kind,
      server: input.execution.server.mode,
      browser: input.execution.browser.mode,
      device: input.execution.device.mode,
      realms: input.execution.fullAccess,
    },
    unknownKeys: [...input.execution.unknownKeys],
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
        }
      : null,
  };
}

/** `review:v<contract>:<sha256 hex of the canonical display>`. */
export function revisionReviewHash(display: ReviewDisplay): string {
  return `review:v${display.contract}:${createHash("sha256").update(canonicalJson(display)).digest("hex")}`;
}
