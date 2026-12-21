import { createHash } from "node:crypto";
import {
  credentialPlacementKey,
  type PluginExtensionSection,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { revisionKey } from "./approved-permissions.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { ExtensionBlobs } from "./blobs.js";
import { executionDecision, type HostIsolation, placementHost } from "./execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "./isolated/admission.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { type ReviewedGrants, uncoveredForcing } from "./isolated/tier.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";
import { type ExtensionPackage, permissionSetOfPackage, readExtensionPackage } from "./package.js";
import { type PermissionSet, permissionKeys, WARNINGS_KEY_PREFIX } from "./permission-set.js";
import { reviewPermissionRows } from "./permission-view.js";
import { installedStorage, STORAGE_PLUGIN } from "./personal-storage.js";
import {
  type ApprovalScope,
  continuityProblem,
  type ExecutionRealm,
  ExtensionRevisionGrants,
  effectiveKeys,
  missingGrantRealms,
  type NewRevisionGrant,
  type PurposeRow,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";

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
    return decide(
      keys.length > 0 ? "partially_revoked" : widened ? "scope_exceeds_grant" : "granted",
      { generation: own.generation, refusedKeys, ungrantedKeys },
    );
  }
  const continuity = approved
    ? (continuityProblem(approved, {
        purposes: rows,
        realms: {},
        approvalScope: approved.approvalScope,
        publisher: { evidence: "none" },
      }) ?? "continuity is recorded when the revision is promoted")
    : undefined;
  const status: RevisionGrantStatus =
    missing.length > 0
      ? "missing_purposes"
      : input.fullAccess === true
        ? "awaiting_acknowledgement"
        : "missing_grant";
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
function revisionExecution(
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

/** Grant sources made by a person's review: they lift the official pin-only refusal (#1368). */
const REVIEWED_SOURCES: ReadonlySet<RevisionGrant["source"]> = new Set([
  "review",
  "operator_cli",
  "operator_config",
]);

const SET_CACHE_ENTRIES = 512;

/** What a reviewed promotion carries besides the revision: its verified publisher evidence. */
export interface PromotionEvidence {
  publisher: NewRevisionGrant["publisher"];
}

/**
 * An upgrade may continue the approved revision's grant; a rollback never does: it is served
 * only under the selected revision's own grant.
 */
export type PromotionKind = "upgrade" | "rollback";

/** The candidate's purpose rows, read before the promotion's transaction, or why they are missing. */
type PromotionPurposes =
  | { rows: PurposeRow[]; missing: string[]; keys: string[] }
  | "unknown_digest"
  | "unreadable";

function promotionPurposes(set: PermissionSet) {
  return { ...purposeRowsOf(set), keys: permissionKeys(set) };
}

export type PromotionOutcome =
  | { status: "promoted"; grant: RevisionGrant; continued: boolean }
  | { status: "pending"; reason: string };

/** The installed revisions' decisions, and promotion with continuity. */
@Injectable()
export class ExtensionRevisionApprovals implements ReviewedGrants {
  /** Permission sets by package sha256: content-addressed, so a cached set never goes stale. */
  private readonly sets = new Map<
    string,
    { set: PermissionSet; section: ExtensionPackage["section"] }
  >();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** The deployment-wide isolation state the decisions are computed for (1.4j). */
    @Optional()
    @Inject(IsolationStatusReader)
    private readonly isolation?: Pick<IsolationStatusReader, "hostIsolation">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams,
  ) {}

  /** TESTS ONLY: the plugin's isolatable fixture points from the isolation test seam, if named. */
  private testPoints(revision: RevisionFacts["revision"]): string[] | undefined {
    return testIsolatedPointsFor(this.appOptions, revision);
  }

  /** The host isolation the decisions are computed for: the deployment's, else the config's. */
  private async host(): Promise<HostIsolation> {
    if (this.config.get().extensionHost?.personalStorage) return "not_configured";
    return (
      (await this.isolation?.hostIsolation()) ??
      (this.config.get().extensionHost.isolation ? "failing" : "not_configured")
    );
  }

  /**
   * The decision of one revision (an install's or a config-declared one) against its own live
   * grant: the one rule admission, the start gate and the inventory share. `catalogItemId` gives
   * the scope its grant is compared with; `approved` is the install's approved revision (it only
   * explains continuity). A plain read; safe on every replica.
   */
  async decideRevision(
    facts: RevisionFacts,
    install?: {
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    },
  ): Promise<RevisionDecision> {
    return (await this.decideRevisionWithGrant(facts, install)).decision;
  }

  /** The admission decision and the exact revision grant it read, for seeding an instance lease. */
  async decideRevisionWithGrant(
    facts: RevisionFacts,
    install: {
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    } = {},
  ): Promise<{ decision: RevisionDecision; grant: RevisionGrant | undefined }> {
    const { revision } = facts;
    const own =
      revision.sha512 === null
        ? undefined
        : await this.grants.live({ ...revision, sha512: revision.sha512 });
    const approvedIsOther = install.approved != null && install.approved.sha512 !== revision.sha512;
    const approved =
      !own && approvedIsOther && install.approved
        ? await this.grants.live({ plugin: revision.plugin, ...install.approved })
        : undefined;
    const itemScope = own ? await this.itemScope(install.catalogItemId ?? null) : undefined;
    // Initial installation may still lack the required flag. During a cold upgrade
    // the installed bytes may still belong to the old release. Neither can serve,
    // but both must leave the incoming batch and the other installs reviewable.
    const config = this.config.get();
    const personal = revision.plugin === STORAGE_PLUGIN && config.extensionHost.personalStorage;
    const storage =
      personal && facts.required
        ? await installedStorage(this.kdb, this.blobs, config, revision).catch(() => undefined)
        : undefined;
    if (personal && !storage) {
      return {
        decision: {
          revision,
          status: "unreadable",
          required: true,
          wouldServe: false,
          refusedKeys: [],
          ungrantedKeys: [],
          missingPurposes: [],
        },
        grant: undefined,
      };
    }
    const covered =
      own?.personalStorage === storage?.treeDigest &&
      (!storage || (own?.state === "approved" && !Object.keys(own.realms).length));
    const decision = revisionDecision(
      facts,
      { own: covered ? own : undefined, approved, itemScope },
      placementHost(await this.host(), storage),
      autoGrantRefusal(),
      this.testPoints(revision),
    );
    return { decision, grant: covered ? own : undefined };
  }

  /** Decisions in subject order, with a bounded set of grant, scope, and host-profile reads. */
  async decideRevisions(
    subjects: readonly {
      facts: RevisionFacts;
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    }[],
  ): Promise<RevisionDecision[]> {
    if (subjects.length === 0) return [];
    // Verify the pinned archive only for the storage install. Keep all other reads batched.
    const storage = new Map<number, RevisionDecision>();
    if (this.config.get().extensionHost?.personalStorage) {
      for (const [index, { facts, ...install }] of subjects.entries()) {
        if (facts.revision.plugin === STORAGE_PLUGIN)
          storage.set(index, await this.decideRevision(facts, install));
      }
    }
    const inputs = subjects.map(({ facts, catalogItemId, approved }) => ({
      facts,
      catalogItemId,
      own:
        facts.revision.sha512 === null
          ? undefined
          : {
              ...facts.revision,
              sha512: facts.revision.sha512,
            },
      approved:
        approved != null && approved.sha512 !== facts.revision.sha512
          ? { ...approved, plugin: facts.revision.plugin }
          : undefined,
    }));
    const revisions = inputs.flatMap(({ own, approved }) =>
      [own, approved].filter((revision): revision is RevisionIdentity => revision !== undefined),
    );
    const itemIds = [
      ...new Set(
        inputs.flatMap(({ catalogItemId }) => (catalogItemId == null ? [] : [catalogItemId])),
      ),
    ];
    const [live, scopes, host] = await Promise.all([
      this.grants.liveMany(revisions),
      this.itemScopes(itemIds),
      this.host(),
    ]);
    const autoRefused = autoGrantRefusal();
    return inputs.map((input, index) => {
      const verified = storage.get(index);
      if (verified) return verified;
      const grant = input.own && live.get(revisionKey(input.own));
      const own = grant?.personalStorage ? undefined : grant;
      const approved = !own && input.approved ? live.get(revisionKey(input.approved)) : undefined;
      const itemScope =
        own && input.catalogItemId != null ? scopes.get(input.catalogItemId) : undefined;
      return revisionDecision(
        input.facts,
        { own, approved, itemScope },
        host,
        autoRefused,
        this.testPoints(input.facts.revision),
      );
    });
  }

  /**
   * The decision of every install record. A package that cannot be read is reported as
   * `unreadable` and never hides the others.
   */
  async decisions(plugin?: string): Promise<RevisionDecision[]> {
    const installs = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select([
        "i.name",
        "i.version",
        "i.sha256",
        "i.required",
        "i.approved_version",
        "i.approved_sha512",
        "i.catalog_item_id",
        "p.sha512",
      ])
      .$if(plugin !== undefined, (q) => q.where("i.name", "=", plugin as string))
      .orderBy("i.name")
      .execute();
    const out: RevisionDecision[] = [];
    for (const row of installs) {
      const revision = { plugin: row.name, version: row.version, sha512: row.sha512 };
      let set: PermissionSet;
      let section: ExtensionPackage["section"];
      try {
        ({ set, section } = await this.packageOf(row.sha256));
      } catch {
        out.push({
          revision,
          status: "unreadable",
          refusedKeys: [],
          ungrantedKeys: [],
          missingPurposes: [],
          required: row.required,
          wouldServe: false,
        });
        continue;
      }
      out.push(
        await this.decideRevision(
          { revision, set, section, required: row.required },
          {
            catalogItemId: row.catalog_item_id,
            approved:
              row.approved_version !== null && row.approved_sha512 !== null
                ? { version: row.approved_version, sha512: row.approved_sha512 }
                : null,
          },
        ),
      );
    }
    return out;
  }

  /**
   * The live grant (approved or partially_revoked) of exactly this revision when a person made it:
   * source review, operator_cli or operator_config, whatever its publisher evidence (pin_only and
   * none included). Undefined otherwise: no grant, a revoked or retired one, a continuity or auto
   * grant. Admission (plan task 1.3b, `isolated/tier.ts`) accepts an official revision without a
   * publisher proof when this returns a grant (#1368). A plain read; safe on every replica.
   */
  async reviewedGrant(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const grant = await this.grants.live(revision);
    return grant && REVIEWED_SOURCES.has(grant.source) ? grant : undefined;
  }

  /**
   * {@link promote} for an install that has just moved to `candidate` in the caller's transaction
   * (`ExtensionAdminOps.install`): the package was read before it, so its permission set is given
   * and no object storage call holds the transaction. A downgrade is a rollback.
   */
  @Transactional({ propagation: "mandatory" })
  async promoteInstalled(
    candidate: RevisionIdentity,
    set: PermissionSet,
    kind: PromotionKind,
    recordPending = true,
  ): Promise<PromotionOutcome> {
    return this.promoteIn(
      candidate,
      { publisher: { evidence: "none" } },
      kind,
      promotionPurposes(set),
      recordPending,
    );
  }

  /** The installs the start gate refuses (required) or holds back (the others). */
  async startGate(): Promise<RevisionStartGate> {
    const all = await this.decisions();
    return {
      missingRequired: all.filter((d) => d.required && !d.wouldServe),
      pending: all.filter((d) => !d.required && !d.wouldServe),
    };
  }

  /**
   * Makes a revision the approved one of its install. A revision with its own live grant is
   * promoted under it (an upgrade or a rollback). An upgrade without one continues the install's
   * approved revision when that has a live grant and the candidate is a continuation of it (the
   * store's rules): the continuity grant is recorded in the same transaction before the promotion.
   * Anything else leaves the revision as the install's candidate, pending review, with the reason;
   * it never throws for a refusal. A candidate requiring full access waits for review until promotion can carry
   * the covered realms and audit the continuation.
   *
   * The package is read before the transaction: no object storage call holds a connection.
   */
  async promote(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind = "upgrade",
  ): Promise<PromotionOutcome> {
    const sha256 = await this.sha256Of(candidate);
    let purposes: PromotionPurposes;
    if (sha256 === undefined) purposes = "unknown_digest";
    else {
      try {
        purposes = promotionPurposes(await this.setOf(sha256));
      } catch {
        // storage unavailable, the package too large or refused: a revision with its own grant
        // still promotes, anything else waits
        purposes = "unreadable";
      }
    }
    return this.promoteIn(candidate, evidence, kind, purposes);
  }

  /** The caller has verified the package and evidence. Keep the serving pointer on A.
   * Continuity is evidence for this attempt only. Only promotion can create a grant. */
  @Transactional({ propagation: "mandatory" })
  async prepareForCutover(
    candidate: RevisionIdentity,
    set: PermissionSet,
    evidence: PromotionEvidence,
    kind: PromotionKind,
  ) {
    return this.planPromotion(candidate, evidence, kind, promotionPurposes(set));
  }

  @Transactional()
  private async promoteIn(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
    recordPending = true,
  ): Promise<PromotionOutcome> {
    const result = await this.resolvePromotion(candidate, evidence, kind, purposes);
    if (result.status === "pending") {
      if (recordPending) await this.grants.setCandidate(candidate.plugin, candidate);
      return result;
    }
    try {
      await this.grants.promote(candidate);
    } catch (err) {
      if (
        !result.continued &&
        err instanceof RevisionGrantError &&
        (err.code === "not_found" || err.code === "terminal")
      ) {
        if (recordPending) await this.grants.setCandidate(candidate.plugin, candidate);
        return { status: "pending", reason: err.message };
      }
      throw err;
    }
    return { ...result, status: "promoted" };
  }

  private async planPromotion(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
  ) {
    const pending = (reason: string) => ({ status: "pending" as const, reason });
    // the install row first, then the grant: the lock order every grant writer keeps
    await this.kdb.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", candidate.plugin)
      .forNoKeyUpdate()
      .execute();
    const points = testIsolatedPointsFor(this.appOptions, candidate.plugin);
    const own = await this.grants.live(candidate);
    if (own) {
      const missing = missingGrantRealms(own.keys, own.realms, points, candidate.plugin);
      if (missing.length) return pending(`review missing full access for ${missing.join(", ")}`);
      return { status: "prepared" as const, grant: own, continued: false as const };
    }
    const newest = await this.grants.get(candidate);
    if (newest) return pending(`its grant is ${newest.state}; it needs a new review`);
    if (kind === "rollback") return pending("a rollback is served only under its own grant");
    if (purposes === "unknown_digest") return pending("the package digest is not recorded");
    if (purposes === "unreadable") return pending("the stored package cannot be read");
    if (purposes.missing.length > 0) {
      return pending(`missing purposes: ${purposes.missing.join(", ")}`);
    }
    const { approved } = await this.grants.installRevisions(candidate.plugin);
    const source = approved ? await this.grants.live(approved) : undefined;
    if (!approved || !source) return pending("no live grant to continue");
    // A required or builtin plugin serves every org: a narrower grant never continues to it
    if (source.approvalScope.mode !== "all" && (await this.servesEveryOrg(candidate.plugin))) {
      return pending(
        `the grant covers the ${source.approvalScope.mode} scope only; a required or builtin plugin is reviewed for every org`,
      );
    }
    // A continuity proposal records only permission rows. Never publish it without the
    // realms required by the candidate's code, config or the deployment's isolation state.
    const pkg = await this.kdb.db
      .selectFrom("extension_packages")
      .select("section")
      .where("name", "=", candidate.plugin)
      .where("version", "=", candidate.version)
      .where("sha512", "=", candidate.sha512)
      .executeTakeFirst();
    const section = pkg?.section as PluginExtensionSection | undefined;
    if (!section?.manifest?.config) return pending("the package section is unavailable for review");
    const decision = revisionExecution(
      candidate.plugin,
      purposes.keys,
      section,
      await this.host(),
      points,
    );
    const required = Object.keys(decision.fullAccess);
    if (required.length) return pending(`full access requires review for ${required.join(", ")}`);
    const problem = continuityProblem(source, {
      purposes: purposes.rows,
      realms: {},
      approvalScope: source.approvalScope,
      publisher: evidence.publisher,
    });
    if (problem) return pending(problem);
    return {
      status: "prepared" as const,
      continued: true as const,
      source,
      proposal: {
        revision: candidate,
        purposes: purposes.rows,
        reviewHash: continuityReviewHash(source, candidate, purposes.rows),
        approvalScope: source.approvalScope,
        source: "continuity",
        publisher: evidence.publisher,
        continuedFrom: source.revision,
        approvedBy: null,
      } satisfies NewRevisionGrant,
    };
  }

  private async resolvePromotion(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
  ) {
    const plan = await this.planPromotion(candidate, evidence, kind, purposes);
    if (plan.status === "pending" || !plan.continued) return plan;
    let grant: RevisionGrant;
    try {
      // Recheck continuity under the source share lock in the promotion transaction.
      grant = await this.grants.record(plan.proposal);
    } catch (err) {
      // The source was revoked meanwhile, or no longer continues: the candidate waits.
      if (
        err instanceof RevisionGrantError &&
        (err.code === "not_live" || err.code === "not_continuous" || err.code === "terminal")
      ) {
        return { status: "pending" as const, reason: err.message };
      }
      throw err;
    }
    return { status: "prepared" as const, grant, continued: true };
  }

  /** Whether the plugin serves every org: a required install, or a live builtin catalog item. */
  private async servesEveryOrg(plugin: string): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("extension_installs as i")
      .leftJoin("catalog_items as c", (join) =>
        join.onRef("c.id", "=", "i.catalog_item_id").on("c.deleted_at", "is", null),
      )
      .select(["i.required", "c.builtin"])
      .where("i.name", "=", plugin)
      .executeTakeFirst();
    return row !== undefined && (row.required || row.builtin === true);
  }

  /** The stored package of a revision, or undefined while its sha512 is not recorded. */
  private async sha256Of(revision: RevisionIdentity): Promise<string | undefined> {
    const row = await this.kdb.db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("name", "=", revision.plugin)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .executeTakeFirst();
    return row?.sha256;
  }

  private async setOf(sha256: string): Promise<PermissionSet> {
    return (await this.packageOf(sha256)).set;
  }

  /**
   * The install record's current revision as a grant needs it: identity, permission set, package
   * section, the approval scope (its catalog item's current scope, else `all`) and whether it is a
   * required (bootstrap) install. Undefined when the plugin has no install record or its package
   * digest is not recorded yet.
   */
  async installedRevision(plugin: string): Promise<
    | {
        revision: RevisionIdentity;
        set: PermissionSet;
        section: ExtensionPackage["section"];
        approvalScope: ApprovalScope;
        required: boolean;
        /** Where the install's package came from (`bootstrap`: the bootstrap step's pin). */
        source: "npm" | "file" | "catalog" | "bootstrap";
      }
    | undefined
  > {
    const row = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select(["i.version", "i.sha256", "i.catalog_item_id", "i.required", "i.source", "p.sha512"])
      .where("i.name", "=", plugin)
      .executeTakeFirst();
    if (row === undefined || row.sha512 === null) return undefined;
    const { set, section } = await this.packageOf(row.sha256);
    return {
      revision: { plugin, version: row.version, sha512: row.sha512 },
      set,
      section,
      approvalScope: (await this.itemScope(row.catalog_item_id)) ?? { mode: "all" },
      required: row.required,
      source: row.source,
    };
  }

  /**
   * Promotes `revision` under its own live grant, but only while the install still runs exactly
   * that revision (checked under the install's row lock), so an automatic promotion never moves an
   * install that a person changed meanwhile. Returns whether it promoted.
   */
  @Transactional()
  async promoteIfCurrent(revision: RevisionIdentity): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("extension_installs")
      .select(["version", "sha256"])
      .where("name", "=", revision.plugin)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined || row.version !== revision.version) return false;
    const pkg = await this.kdb.db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", row.sha256)
      .executeTakeFirst();
    if (pkg?.sha512 !== revision.sha512) return false;
    if ((await this.grants.live(revision)) === undefined) return false;
    await this.grants.promote(revision);
    return true;
  }

  /** A package's permission set and section, cached by sha256 (content-addressed, never stale). */
  private async packageOf(
    sha256: string,
  ): Promise<{ set: PermissionSet; section: ExtensionPackage["section"] }> {
    const cached = this.sets.get(sha256);
    if (cached) return cached;
    const pkg = await readExtensionPackage(await this.blobs.get(sha256), {
      maxBytes: this.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
    const entry = { set: permissionSetOfPackage(pkg), section: pkg.section };
    // a bound on memory only: a dropped entry is read again from the package store
    if (this.sets.size >= SET_CACHE_ENTRIES) this.sets.clear();
    this.sets.set(sha256, entry);
    return entry;
  }

  /** The current org scope of the catalog item an install comes from, if any. */
  private async itemScope(itemId: string | null): Promise<ApprovalScope | undefined> {
    return itemId === null ? undefined : (await this.itemScopes([itemId])).get(itemId);
  }

  private async itemScopes(itemIds: readonly string[]): Promise<Map<string, ApprovalScope>> {
    const scopes = new Map<string, ApprovalScope>();
    if (itemIds.length === 0) return scopes;
    const items = await this.kdb.db
      .selectFrom("catalog_items")
      .select(["id", "scope"])
      .where("id", "in", itemIds)
      .execute();
    const named = new Map<string, string[]>();
    for (const item of items) {
      if (item.scope === "named") {
        const orgs: string[] = [];
        named.set(item.id, orgs);
        scopes.set(item.id, { mode: "named", orgs });
      } else scopes.set(item.id, { mode: item.scope });
    }
    if (named.size > 0) {
      // org-filter: deployment-wide: each item's named scope spans organizations.
      const orgs = await asPlatform("read the named scopes of catalog items", () =>
        this.kdb.db
          .selectFrom("catalog_item_scope_orgs")
          .select(["item_id", "org_id"])
          .where("item_id", "in", [...named.keys()])
          .execute(),
      );
      for (const org of orgs) named.get(org.item_id)?.push(org.org_id);
    }
    return scopes;
  }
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
