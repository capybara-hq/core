import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { ExtensionBlobs } from "./blobs.js";
import { permissionSetOfPackage, readExtensionPackage } from "./package.js";
import { type PermissionSet, permissionKeys } from "./permission-set.js";
import { reviewPermissionRows } from "./permission-view.js";
import {
  continuityProblem,
  ExtensionRevisionGrants,
  effectiveKeys,
  type NewRevisionGrant,
  type PurposeRow,
  type RevisionGrant,
  type RevisionIdentity,
} from "./revision-grants.js";

/**
 * Revision approvals in shadow mode (extension permission model plan task 1.2b; the rollout fence
 * "shadow mode until 1.5a"). Every installed revision is resolved against its own revision grant,
 * never against the grant of an older or newer version (no `isOlder`): a rollback rechecks the
 * selected revision's own grant. The result sits next to the legacy snapshot decision, which keeps
 * governing admission: nothing here refuses a start, load or call.
 *
 * No grant is minted from a legacy snapshot approval: that consent never showed purposes, realms or
 * the full-access warning. First grants come from the review (plan task 1.3a) and the bootstrap
 * approval (1.3c); until then every revision resolves to `missing_grant`.
 */

/** How the enforcing path (plan task 1.5a) would treat one installed revision. */
export type ShadowGrantStatus =
  /** Its own live grant covers every current key. */
  | "granted"
  /** Its own live grant has revoked or retired some current keys; the rest would serve. */
  | "partially_revoked"
  /** No live grant of its own; it waits for review. */
  | "missing_grant"
  /** No live grant, and the manifest lacks bilingual purposes: Republish with purposes. */
  | "missing_purposes"
  /** The package sha512 is not recorded yet (the backfill job fills it); no grant can match. */
  | "unknown_digest";

export interface ShadowRevisionDecision {
  revision: { plugin: string; version: string; sha512: string | null };
  status: ShadowGrantStatus;
  /** The generation of the live grant it resolved to. */
  generation?: number;
  /** Current keys the grant does not serve (revoked, retired or never granted). */
  refusedKeys: string[];
  /** Keys without a bilingual purpose. */
  missingPurposes: string[];
  /** Why the approved revision's grant does not carry over as continuity, when there is one. */
  continuity?: string;
  /** A required bootstrap install (the start gate). */
  required: boolean;
  /** Whether the enforcing path would register and serve it ("register only after the grant"). */
  wouldServe: boolean;
}

export interface ShadowStartGate {
  /** Required installs the enforcing start gate would refuse. */
  missingRequired: ShadowRevisionDecision[];
  /** Every other install that would not serve (they would wait as pending). */
  pending: ShadowRevisionDecision[];
}

/** The reviewed purpose rows of a permission set, and the keys that lack one. */
export function purposeRowsOf(set: PermissionSet): { rows: PurposeRow[]; missing: string[] } {
  const { rows } = reviewPermissionRows(set);
  const purposes = new Map(rows.map((row) => [row.key, row.purpose]));
  const out: PurposeRow[] = [];
  const missing: string[] = [];
  for (const key of permissionKeys(set)) {
    const purpose = purposes.get(key);
    if (purpose) out.push({ key, zh: purpose.zh, en: purpose.en });
    else if (!key.startsWith("migration.warnings:")) missing.push(key);
  }
  return { rows: out, missing };
}

/**
 * The shadow decision for one installed revision: resolved against its own live grant. `approved`
 * is the live grant of the install's approved revision when that is another revision; it only
 * explains whether continuity could carry over (the publisher evidence is not known here, so it
 * never grants by itself).
 */
export function resolveRevisionGrant(input: {
  revision: { plugin: string; version: string; sha512: string | null };
  set: PermissionSet;
  required: boolean;
  own: RevisionGrant | undefined;
  approved: RevisionGrant | undefined;
}): ShadowRevisionDecision {
  const { revision, set, required, own, approved } = input;
  const { rows, missing } = purposeRowsOf(set);
  const base = { revision, refusedKeys: [], missingPurposes: missing, required };
  if (revision.sha512 === null) {
    return { ...base, status: "unknown_digest", wouldServe: false };
  }
  if (own) {
    const serving = new Set(effectiveKeys(own));
    const refusedKeys = permissionKeys(set).filter((key) => !serving.has(key));
    return {
      ...base,
      status: refusedKeys.length > 0 ? "partially_revoked" : "granted",
      generation: own.generation,
      refusedKeys,
      wouldServe: true,
    };
  }
  const continuity = approved
    ? (continuityProblem(approved, {
        purposes: rows,
        realms: {},
        approvalScope: approved.approvalScope,
        publisher: { evidence: "none" },
      }) ?? "continuity is recorded when the revision is promoted")
    : undefined;
  return {
    ...base,
    status: missing.length > 0 ? "missing_purposes" : "missing_grant",
    ...(continuity !== undefined && { continuity }),
    wouldServe: false,
  };
}

const SET_CACHE_ENTRIES = 512;

/** What a reviewed promotion carries besides the revision: its verified publisher evidence. */
export interface PromotionEvidence {
  publisher: NewRevisionGrant["publisher"];
}

export type PromotionOutcome =
  | { status: "promoted"; grant: RevisionGrant; continued: boolean }
  | { status: "pending"; reason: string };

/** The installed revisions' shadow decisions, and promotion with continuity. */
@Injectable()
export class ExtensionRevisionApprovals {
  /** Permission sets by package sha256: content-addressed, so a cached set never goes stale. */
  private readonly sets = new Map<string, PermissionSet>();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  /** The shadow decision of every install record, by name. */
  async decisions(): Promise<ShadowRevisionDecision[]> {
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
        "p.sha512",
      ])
      .orderBy("i.name")
      .execute();
    const out: ShadowRevisionDecision[] = [];
    for (const row of installs) {
      const revision = { plugin: row.name, version: row.version, sha512: row.sha512 };
      const own =
        row.sha512 === null
          ? undefined
          : await this.grants.live({ ...revision, sha512: row.sha512 });
      const approvedIsOther =
        row.approved_version !== null &&
        row.approved_sha512 !== null &&
        row.approved_sha512 !== row.sha512;
      const approved =
        !own && approvedIsOther
          ? await this.grants.live({
              plugin: row.name,
              version: row.approved_version as string,
              sha512: row.approved_sha512 as string,
            })
          : undefined;
      out.push(
        resolveRevisionGrant({
          revision,
          set: await this.setOf(row.sha256),
          required: row.required,
          own,
          approved,
        }),
      );
    }
    return out;
  }

  /** The facts the enforcing start gate would act on; computed and reported, never refused. */
  async startGate(): Promise<ShadowStartGate> {
    const all = await this.decisions();
    return {
      missingRequired: all.filter((d) => d.required && !d.wouldServe),
      pending: all.filter((d) => !d.required && !d.wouldServe),
    };
  }

  /**
   * Makes a revision the approved one of its install. A revision with its own live grant (a
   * rollback too) is promoted under it. Otherwise, when the install's approved revision has a live
   * grant and the candidate is a continuation of it (the store's rules), the continuity grant is
   * recorded in this same transaction before the promotion. Anything else leaves the revision as
   * the install's candidate, pending review.
   */
  @Transactional()
  async promote(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
  ): Promise<PromotionOutcome> {
    const own = await this.grants.live(candidate);
    if (own) {
      await this.grants.promote(candidate);
      return { status: "promoted", grant: own, continued: false };
    }
    const { approved } = await this.grants.installRevisions(candidate.plugin);
    const source = approved ? await this.grants.live(approved) : undefined;
    if (!approved || !source) {
      await this.grants.setCandidate(candidate.plugin, candidate);
      return { status: "pending", reason: "no live grant to continue" };
    }
    const sha256 = await this.sha256Of(candidate);
    const { rows, missing } = purposeRowsOf(await this.setOf(sha256));
    const problem =
      missing.length > 0
        ? `missing purposes: ${missing.join(", ")}`
        : continuityProblem(source, {
            purposes: rows,
            realms: {},
            approvalScope: source.approvalScope,
            publisher: evidence.publisher,
          });
    if (problem) {
      await this.grants.setCandidate(candidate.plugin, candidate);
      return { status: "pending", reason: problem };
    }
    const grant = await this.grants.record({
      revision: candidate,
      purposes: rows,
      reviewHash: continuityReviewHash(source, candidate, rows),
      approvalScope: source.approvalScope,
      source: "continuity",
      publisher: evidence.publisher,
      continuedFrom: source.revision,
      approvedBy: null,
    });
    await this.grants.promote(candidate);
    return { status: "promoted", grant, continued: true };
  }

  private async sha256Of(revision: RevisionIdentity): Promise<string> {
    const row = await this.kdb.db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("name", "=", revision.plugin)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .executeTakeFirst();
    if (!row) throw new Error(`No stored package for ${revision.plugin}@${revision.version}`);
    return row.sha256;
  }

  private async setOf(sha256: string): Promise<PermissionSet> {
    const cached = this.sets.get(sha256);
    if (cached) return cached;
    const pkg = await readExtensionPackage(await this.blobs.get(sha256), {
      maxBytes: this.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
    const set = permissionSetOfPackage(pkg);
    // a bound on memory only: a dropped entry is read again from the package store
    if (this.sets.size >= SET_CACHE_ENTRIES) this.sets.clear();
    this.sets.set(sha256, set);
    return set;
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
