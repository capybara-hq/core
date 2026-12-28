import { createHash } from "node:crypto";
import { credentialPlacementKey, type PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { autoGrantRefusal } from "../auto-grant.js";
import { executionDecision, type HostIsolation } from "../execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "../isolated/admission.js";
import { uncoveredForcing } from "../isolated/tier.js";
import { type PermissionSet, permissionKeys, WARNINGS_KEY_PREFIX } from "../permission-set.js";
import { reviewPermissionRows } from "../permission-view.js";
import {
  type ApprovalScope,
  continuityProblem,
  type ExecutionRealm,
  effectiveKeys,
  type PurposeRow,
  type RevisionGrant,
  type RevisionIdentity,
} from "../revision-grants.js";

/**
 * Revision approvals (extension permission model plan tasks 1.2b and 1.5a). Every revision is
 * admitted by its own live grant, never by the grant of an older or newer version (no `isOlder`): a
 * rollback is served only under the selected revision's own grant. {@link revisionDecision} is the
 * one rule: the host's admission (`planAdmission`), the start gate, the inventory, the CLI and the
 * catalog CLI all decide through it.
 *
 * No grant is minted from a legacy snapshot approval: that consent never showed purposes, realms or
 * the full-access warning. Grants come from a person's review (plan task 1.3a), the bootstrap
 * approval (1.3c), continuity, and `extensionPermissions.autoApprove` outside production.
 */

/** How admission treats one revision. */
export type RevisionGrantStatus =
  /** Its own live grant covers every current key. */
  | "granted"
  /**
   * Its own live grant does not serve some current keys; it is admitted, and the leases refuse the
   * withdrawn keys at runtime.
   */
  | "partially_revoked"
  /** No live grant of its own; it waits for review. */
  | "missing_grant"
  /**
   * No live grant of its own, and its review needs full access acknowledged per realm: a
   * confirmation without the acknowledgement (plan task 1.3d) records none. A revision that
   * continues its approved grant at promotion (verified publisher evidence, which this decision
   * does not have) needs no acknowledgement; `continuity` says why it would not.
   */
  | "awaiting_acknowledgement"
  /**
   * Its own live grant covers its keys, but its catalog item's org scope is wider than the grant's
   * approval scope. Admitted: refusing the added orgs is the catalog's (plan task 1.5a, PR7).
   */
  | "scope_exceeds_grant"
  /**
   * Its own live grant does not cover full access in a realm its execution decision needs (a
   * forcing key not reviewed, or retired, or the realm's key revoked): not admitted until a new
   * review (`uncoveredForcing` lists the keys).
   */
  | "realm_uncovered"
  /** No live grant, and the manifest lacks bilingual purposes: Republish with purposes. */
  | "missing_purposes"
  /**
   * Its live grant was made by `extensionPermissions.autoApprove` (authority `auto`), which is never
   * valid in an official image or with NODE_ENV=production: a person must approve it.
   */
  | "auto_refused"
  /** The package sha512 is not recorded yet (the backfill job fills it); no grant can match. */
  | "unknown_digest"
  /** The stored package could not be read (storage unavailable, too large, refused). */
  | "unreadable";

/** The statuses whose revision is admitted. */
export const SERVING_GRANT_STATUSES: ReadonlySet<RevisionGrantStatus> = new Set([
  "granted",
  "partially_revoked",
  "scope_exceeds_grant",
]);

export interface RevisionDecision {
  revision: { plugin: string; version: string; sha512: string | null };
  status: RevisionGrantStatus;
  /** The generation of the live grant it resolved to. */
  generation?: number;
  /** Current keys its grant revoked or retired. */
  refusedKeys: string[];
  /** Current keys its grant never had (a key set that changed since the review). */
  ungrantedKeys: string[];
  /** Keys without a bilingual purpose. */
  missingPurposes: string[];
  /** Per realm, the forcing keys its own grant does not cover (`realm_uncovered`). */
  uncoveredForcing?: Partial<Record<ExecutionRealm, string[]>>;
  /** Why the approved revision's grant does not carry over as continuity, when there is one. */
  continuity?: string;
  /** A required bootstrap install or a config-declared extension (the start gate). */
  required: boolean;
  /** Whether admission registers and serves it ("register only after the grant"). */
  wouldServe: boolean;
}

/** The declared keys a successfully admitted revision may serve. */
export function revisionServingKeys(set: PermissionSet, decision: RevisionDecision): Set<string> {
  if (!decision.wouldServe) return new Set();
  const refused = new Set([...decision.refusedKeys, ...decision.ungrantedKeys]);
  return new Set(permissionKeys(set).filter((key) => !refused.has(key)));
}

export interface RevisionStartGate {
  /** Required installs without a serving grant: the start gate refuses to serve. */
  missingRequired: RevisionDecision[];
  /** Every other install that is not admitted (it waits as pending). */
  pending: RevisionDecision[];
}

/**
 * The kernel-written purpose of a migration warnings digest key. The key carries the digest, so a
 * revision whose risky migration statements changed has a key its predecessor's grant lacks, and
 * continuity refuses it: the change goes to review.
 */
export function warningsPurpose(key: string): PurposeRow {
  const digest = key.slice(WARNINGS_KEY_PREFIX.length);
  return {
    key,
    zh: `迁移脚本含有需要审阅的语句（摘要 ${digest}）`,
    en: `The migration SQL contains statements that need review (digest ${digest})`,
  };
}

/**
 * The reviewed purpose rows of a permission set, and the keys that lack one. A migration warnings
 * digest key gets the kernel-written row of {@link warningsPurpose}: authors cannot write one, and
 * the grant must still bind the digest.
 */
export function purposeRowsOf(set: PermissionSet): { rows: PurposeRow[]; missing: string[] } {
  const { rows } = reviewPermissionRows(set);
  // The CLI and both web locales render the signed purposes, independently of risk reasons.
  const platform = new Map<string, string>();
  for (const item of set.permissions.credentialPlacements ?? []) {
    if (!item.platformCredential || item.destination.kind !== "config-url") continue;
    const inputs =
      item.scheme === "bearer"
        ? item.field
        : item.exchange.fields.map((f) => f.configField).join(", ");
    const destination = `config:${item.destination.field}`;
    const exchange =
      item.scheme === "credential-exchange" ? ` · POST ${destination}${item.exchange.path}` : "";
    platform.set(
      credentialPlacementKey(item),
      `${item.operation} · ${inputs}${exchange} · ${item.method} ${destination}${item.pathPrefix}`,
    );
  }
  const socket = set.permissions.channelCredentials?.find((item) => item.scheme === "slack-socket");
  const purposes = new Map(
    rows.map((row) => {
      const purpose = row.purpose;
      const policy = platform.get(row.key);
      if (policy && purpose)
        return [
          row.key,
          {
            en: `Organization calls use a platform credential · ${policy} · ${purpose.en}`,
            zh: `组织调用将使用平台凭据 · ${policy} · ${purpose.zh}`,
          },
        ] as const;
      if (
        purpose &&
        row.key.startsWith("permissions.net.credential-exchange:channel-v1:lark-socket:")
      ) {
        return [
          row.key,
          { en: `${purpose.en} · ${row.reason}`, zh: `${purpose.zh} · ${row.reason}` },
        ] as const;
      }
      if (
        !socket ||
        !purpose ||
        !row.key.startsWith("permissions.net.credential-exchange:channel-v1:slack-socket:")
      )
        return [row.key, purpose] as const;
      const p = socket.profile;
      return [
        row.key,
        {
          en: `${purpose.en} · ${row.reason}`,
          zh: `${purpose.zh} · Slack Socket Mode v${p.version} · ${p.method} ${p.discoveryOrigin}${p.discoveryPath} → ${p.selector} · ${p.protocol} 端口 ${p.port}，主机 ${p.hostPattern}，禁止重定向。每 ${p.pingIntervalMs} 毫秒发送 ping，初始容忍 ${p.initialMisses} 次未应答。仅控制帧重置期限，pong ${p.pongTimeoutMs} 毫秒，服务器 ping ${p.serverPingTimeoutMs} 毫秒。`,
        },
      ] as const;
    }),
  );
  const out: PurposeRow[] = [];
  const missing: string[] = [];
  for (const key of permissionKeys(set)) {
    const purpose = purposes.get(key);
    if (key.startsWith(WARNINGS_KEY_PREFIX)) out.push(warningsPurpose(key));
    else if (purpose) out.push({ key, zh: purpose.zh, en: purpose.en });
    else missing.push(key);
  }
  // A revision that changes a declared purpose requires a new review.
  return { rows: out, missing };
}

/**
 * The decision for one revision against its own live grant. `approved` is the live grant of the
 * install's approved revision when that is another revision; it only explains whether continuity
 * could carry over (the publisher evidence is not known here, so it never grants by itself).
 */
export function resolveRevisionGrant(input: {
  revision: { plugin: string; version: string; sha512: string | null };
  set: PermissionSet;
  required: boolean;
  own: RevisionGrant | undefined;
  approved: RevisionGrant | undefined;
  /** Its review needs full access acknowledged (the realms of its execution decision). */
  fullAccess?: boolean;
  /** Its catalog item's current org scope, when it is installed from a catalog item. */
  itemScope?: ApprovalScope | undefined;
  /**
   * Per realm of its execution decision, the forcing keys its own grant does not cover
   * (`isolated/tier.ts` `uncoveredForcing`, plan task 1.3b); empty or absent: covered.
   */
  uncovered?: Partial<Record<ExecutionRealm, string[]>> | undefined;
  /** Why an `auto` grant is not valid here ({@link autoGrantRefusal}); absent: it counts. */
  autoRefused?: string | undefined;
}): RevisionDecision {
  const { revision, set, required, own, approved } = input;
  const { rows, missing } = purposeRowsOf(set);
  const decide = (
    status: RevisionGrantStatus,
    extra: Partial<RevisionDecision> = {},
  ): RevisionDecision => ({
    revision,
    status,
    refusedKeys: [],
    ungrantedKeys: [],
    missingPurposes: missing,
    required,
    wouldServe: SERVING_GRANT_STATUSES.has(status),
    ...extra,
  });
  if (revision.sha512 === null) return decide("unknown_digest");
  if (own) {
    if (own.authority === "auto" && input.autoRefused !== undefined) {
      return decide("auto_refused", { generation: own.generation });
    }
    const serving = new Set(effectiveKeys(own));
    const granted = new Set(own.keys);
    const keys = permissionKeys(set).filter((key) => !serving.has(key));
    const refusedKeys = keys.filter((key) => granted.has(key));
    const ungrantedKeys = keys.filter((key) => !granted.has(key));
    const widened = input.itemScope !== undefined && scopeWider(input.itemScope, own.approvalScope);
    const uncovered = Object.fromEntries(
      Object.entries(input.uncovered ?? {}).filter(([, forcing]) => (forcing ?? []).length > 0),
    ) as Partial<Record<ExecutionRealm, string[]>>;
    if (ungrantedKeys.length > 0) {
      // a key this revision declares that its grant never reviewed: it waits for a new review
      // (only a revoked key, `refusedKeys`, lets the rest of the revision serve)
      return decide("missing_grant", { generation: own.generation, refusedKeys, ungrantedKeys });
    }
    if (Object.keys(uncovered).length > 0) {
      return decide("realm_uncovered", {
        generation: own.generation,
        refusedKeys,
        ungrantedKeys,
        uncoveredForcing: uncovered,
      });
    }
    let status: RevisionGrantStatus = "granted";
    if (keys.length > 0) status = "partially_revoked";
    else if (widened) status = "scope_exceeds_grant";
    return decide(status, { generation: own.generation, refusedKeys, ungrantedKeys });
  }
  const continuity = approved
    ? (continuityProblem(approved, {
        purposes: rows,
        realms: {},
        approvalScope: approved.approvalScope,
        publisher: { evidence: "none" },
      }) ?? "continuity is recorded when the revision is promoted")
    : undefined;
  let status: RevisionGrantStatus = "missing_grant";
  if (missing.length > 0) status = "missing_purposes";
  else if (input.fullAccess === true) status = "awaiting_acknowledgement";
  return decide(status, { ...(continuity !== undefined && { continuity }) });
}

/** What {@link revisionDecision} reads of a revision besides its grants. */
export interface RevisionFacts {
  revision: { plugin: string; version: string; sha512: string | null };
  set: PermissionSet;
  /** The reviewed extension section (whether it has a client entry, its config schema). */
  section: Pick<PluginExtensionSection, "client" | "configSchemas" | "manifest">;
  /** A required bootstrap install or a config-declared extension. */
  required: boolean;
}

/** Admission and automatic promotion must make the same placement decision. */
export function revisionExecution(
  plugin: string,
  keys: string[],
  section: RevisionFacts["section"],
  host: HostIsolation,
  testIsolatedPoints?: readonly string[],
) {
  return executionDecision({
    plugin,
    keys,
    server: true,
    client: section.client !== undefined ? {} : undefined,
    host,
    configSchemaIsolatable: deploymentConfigIsolatable(section as PluginExtensionSection),
    unbrokeredSecrets: unbrokeredSecretFields(section as PluginExtensionSection),
    ...(testIsolatedPoints !== undefined && { testIsolatedPoints }),
  });
}

/**
 * The decision for one revision with its execution decision on `host`: whether its review needs
 * full access acknowledged and which forcing keys its own grant leaves uncovered, then
 * {@link resolveRevisionGrant}. Pure; the callers read the grants.
 */
export function revisionDecision(
  facts: RevisionFacts,
  grants: {
    own: RevisionGrant | undefined;
    approved?: RevisionGrant | undefined;
    itemScope?: ApprovalScope | undefined;
  },
  host: HostIsolation,
  autoRefused: string | undefined,
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` of this revision's plugin. */
  testIsolatedPoints?: readonly string[],
): RevisionDecision {
  const decision = revisionExecution(
    facts.revision.plugin,
    permissionKeys(facts.set),
    facts.section,
    host,
    testIsolatedPoints,
  );
  // awaiting_acknowledgement only where a person's catalog review grants it: a required
  // (bootstrap or config-declared) revision is granted by the bootstrap approval (1.3c), and
  // unknown keys block any review
  const fullAccess =
    Object.keys(decision.fullAccess).length > 0 && decision.confirmable && !facts.required;
  return resolveRevisionGrant({
    revision: facts.revision,
    set: facts.set,
    required: facts.required,
    own: grants.own,
    approved: grants.approved,
    fullAccess,
    // 1.3b's one realm coverage rule: a realm whose forcing keys the grant does not cover does
    // not serve
    uncovered: grants.own ? uncoveredForcing(decision, grants.own) : undefined,
    itemScope: grants.own ? grants.itemScope : undefined,
    autoRefused,
  });
}

/** What a person or operator does about a revision that is not admitted, by status. */
export function revisionDecisionDetail(d: RevisionDecision): string {
  const at = `${d.revision.plugin}@${d.revision.version}`;
  switch (d.status) {
    case "missing_grant":
      return `${at} has no live grant of its own; a super admin approves its permission review`;
    case "awaiting_acknowledgement":
      return `${at} has no live grant of its own; its review needs full access acknowledged per realm`;
    case "missing_purposes":
      return `${at} declares permissions without bilingual purposes (${d.missingPurposes.join(", ")}): republish it with purposes`;
    case "realm_uncovered":
      return `the grant of ${at} does not cover full access for ${Object.entries(
        d.uncoveredForcing ?? {},
      )
        .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
        .join(", ")}; it needs a new review`;
    case "auto_refused":
      return `the grant of ${at} was made by extensionPermissions.autoApprove, which is not valid in production; a person must approve it`;
    case "unknown_digest":
      return `the package digest of ${at} is not recorded yet; it is retried after the backfill`;
    case "unreadable":
      return `the stored package of ${at} cannot be read`;
    default:
      return `${at}: ${d.status}`;
  }
}

const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;

/** Whether `scope` reaches orgs `granted` does not (`all` ⊇ `optional` ⊇ `named`, named subsets). */
export function scopeWider(scope: ApprovalScope, granted: ApprovalScope): boolean {
  if (SCOPE_BREADTH[scope.mode] !== SCOPE_BREADTH[granted.mode]) {
    return SCOPE_BREADTH[scope.mode] > SCOPE_BREADTH[granted.mode];
  }
  if (scope.mode !== "named" || granted.mode !== "named") return false;
  const allowed = new Set(granted.orgs);
  return scope.orgs.some((org) => !allowed.has(org));
}

/**
 * The review hash of a continuity grant: the kernel reviewed it against its source, so the hash
 * binds the candidate, its purpose rows and the exact source generation.
 */
export function continuityReviewHash(
  source: RevisionGrant,
  candidate: RevisionIdentity,
  rows: readonly PurposeRow[],
): string {
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        candidate,
        purposes: rows,
        source: { ...source.revision, generation: source.generation },
      }),
    )
    .digest("hex");
  return `continuity:${digest}`;
}
