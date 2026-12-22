import { createHash } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { PLUGIN_MANIFEST_FILE, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import type { PlatformReview } from "../net/platform-routes.js";
import { unpackPackageTgz } from "../packages/tgz.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { ExtensionBlobs } from "./blobs.js";
import type { MergedBootstrapEntry, MergedBootstrapManifest } from "./bootstrap-extra.js";
import { resolveBootstrapPackages, scanOfflineDir } from "./bootstrap-packages.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { ProfileStore } from "./deployment-profile.js";
import { type HostIsolation, placementHost } from "./execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "./isolated/admission.js";
import { readConfiguredExtensionPackage } from "./isolated/configured-package.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { uncoveredForcing, unreviewedForcing } from "./isolated/tier.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";
import {
  type ExtensionPackage,
  ExtensionPackageError,
  permissionSetOfPackage,
  readExtensionPackage,
} from "./package.js";
import {
  type PersonalStorageIdentity,
  profileKey,
  STORAGE_PLUGIN,
  verifyStorageArchive,
} from "./personal-storage.js";
import { readPlatformReview } from "./platform-route-review.js";
import { type ReviewDisplay, reviewDisplay, revisionReviewHash } from "./review-hash.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import {
  type ApprovalScope,
  type ExecutionRealm,
  ExtensionRevisionGrants,
  fullAccessKey,
  type GrantAuthority,
  isLive,
  type NewRevisionGrant,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";
import { StorageCleanupConsent } from "./storage-cleanup-consent.js";
import { CleanupFenceError } from "./storage-cleanup-policy.js";
import {
  type StorageCleanupReview,
  type StorageCleanupScope,
  storageCleanupReview,
} from "./storage-cleanup-review.js";

/**
 * The bootstrap review (extension permission model spec, "Bootstrap and offline installs"; plan
 * task 1.3c). One batch covers every bootstrap pin of the merged manifest (built-in and extra
 * entries, required, builtin and optional) and every config-declared extension (the archive the
 * `extensions` config list captures). Each revision with an extension gets the same reviewed
 * display as a catalog review (`review-hash.ts`: rows, purposes, realms and forcing keys, scope,
 * operator authority, pin-only publisher evidence, the previous approval), and the batch hash binds
 * the exact ordered batch, each revision's identity and display hash, and the host profile.
 *
 * - `capybara bootstrap review` shows it; `--print-review` prints the hash and the
 *   `bootstrap.approvedReviews` entry an operator can preseed.
 * - `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in
 *   one transaction (source `operator_cli`, a fresh human review: it may reopen a revoked or retired
 *   revision). A hash that no longer matches the recomputed review is refused as stale.
 * - A matching `bootstrap.approvedReviews` preseed does the same with source `operator_config`
 *   (never reviving a revoked or retired revision), from `capybara bootstrap approve` without a hash
 *   and from the kernel start; audited as operator (config).
 * - `extensionPermissions.autoApprove` (outside production only, `config/auto-approve.ts`) grants
 *   the batch at start with source `auto`, logging a banner that names the revisions and realms.
 * - The start gate computes "missing required approval" (a required pin, a config-declared
 *   extension or a required install without a serving grant of its own; a live `auto` grant does
 *   not count in an official image or with NODE_ENV=production) and refuses to serve, naming the
 *   revisions, the batch hash and the approve command (plan task 1.5a).
 *
 * The batch hash is deployment-specific where approvals exist: each display binds its previous
 * approval (the live grant of the install's approved revision, else of another revision of the
 * plugin). A preseed hash published
 * for a release (plan task 1.3f) therefore matches deployments without such a grant (fresh
 * installs); an existing deployment recomputes it (`--print-review`, the P1.4 runbook).
 *
 * The review reads static archives only: the package store in PostgreSQL, the offline directory,
 * then (the CLI only) npm or git, so it works without an object store and offline.
 */

/** Bump when the batch's shape or the meaning of a field changes. */
export const BOOTSTRAP_REVIEW_CONTRACT = 1;

export type BootstrapProfile = HostIsolation | "personal_storage";
/** Where a reviewed revision comes from. */
export type BootstrapRevisionOrigin = "manifest" | "extra" | "config";

/** A revision's archive as the review read it. */
export type BootstrapArtifact =
  | { kind: "extension"; pkg: ExtensionPackage; personalStorage?: PersonalStorageIdentity }
  | { kind: "declarative" }
  | { kind: "unavailable"; problem: string };

/** One revision of the batch before the grants are consulted. */
export interface BootstrapRevisionInput {
  name: string;
  version: string;
  origin: BootstrapRevisionOrigin;
  required: boolean;
  builtin: boolean;
  /** The org scope its grant is bounded by: `all` for required, builtin and config-declared. */
  scope: "all" | "optional";
  /** Lowercase hex sha512 of the archive (the pin's integrity for a pin). */
  sha512: string;
  artifact: BootstrapArtifact;
}

export type BootstrapEntryStatus =
  /** A live grant of its own. */
  | "granted"
  /** Approving the batch grants it. */
  | "approvable"
  /** Its grant was revoked or retired: only a fresh operator review (the CLI) restores it. */
  | "revoked"
  /** Declared keys without bilingual purposes: Republish with purposes. */
  | "missing_purposes"
  /** A key no catalog row matches: the review cannot be confirmed. */
  | "unconfirmable"
  /** No extension: nothing to grant. */
  | "declarative"
  /** The archive could not be read here. */
  | "unavailable";

export interface BootstrapReviewEntry {
  name: string;
  version: string;
  sha512: string;
  origin: BootstrapRevisionOrigin;
  required: boolean;
  builtin: boolean;
  scope: "all" | "optional";
  status: BootstrapEntryStatus;
  display?: ReviewDisplay;
  reviewHash?: string;
  /** The live grant's generation, when granted. */
  generation?: number;
  /** The live grant's authority, when granted (an `auto` one is refused in production). */
  authority?: GrantAuthority;
  /**
   * The generation of a live grant this revision's approval replaces: its grant never reviewed a
   * full-access realm this host forces now (isolation lost, a host reason retired) or a key this
   * review shows, so it is approvable again. Only the operator's CLI review replaces it, never a
   * preseed or automatic approval; its revocations carry over.
   */
  replaces?: number;
  /** Why it is replaced: a key or realm the grant never reviewed, or a narrower scope. */
  replacesReason?: "review" | "scope";
  /** What the live grant withdrew (hashed with the batch). */
  revocations?: {
    disabledKeys: string[];
    retiredKeys: string[];
    retiredForcing: Partial<Record<ExecutionRealm, string[]>>;
  };
  /** A granted revision admission serves: its grant covers every realm it forces (none revoked). */
  serving?: boolean;
  /**
   * The newest grant when it is no longer live (revoked or retired): bound by the batch hash, so a
   * hash taken before a revocation cannot reopen the revision without a new review.
   */
  terminal?: { generation: number; state: string };
  problem?: string;
}

export interface BootstrapReview {
  cleanup?: StorageCleanupReview;
  cleanupEpoch?: string;
  /** `bootstrap:v<contract>:<sha256 hex>`. */
  hash: string;
  host: BootstrapProfile;
  entries: BootstrapReviewEntry[];
  /** Every archive was read: only a complete review can be approved. */
  complete: boolean;
}

/** The kernel's start gate: the kernel refuses to serve while `missingRequired` is not empty. */
export interface BootstrapStartGate {
  /** Required pins, config-declared extensions and required installs without a serving grant. */
  missingRequired: string[];
  /**
   * The granted entries among them that do not serve because keys of their grant were revoked
   * (a full-access realm): `--restore` on the approve command restores them.
   */
  revoked?: { name: string; version: string; keys: string[] }[];
  /** Pin names whose archives could not be read, when the review is incomplete. */
  unavailable?: string[];
  /** The batch hash to approve, when the review is complete. */
  hash?: string;
  /** The command that clears it. */
  command: string;
}

export type ApprovalVia = "cli" | "config" | "auto";

export interface BootstrapApproval {
  /** A new storage grant can unblock installation before cleanup can be approved. */
  cleanup?: "deferred" | "approved";
  hash: string;
  /** Revoked keys the operator restored (`--restore`), per entry. */
  restored?: { name: string; version: string; keys: string[] }[];
  /** Revisions granted now. */
  granted: { name: string; version: string; generation: number }[];
  /** Revisions left without a grant, with why. */
  skipped: { name: string; version: string; reason: string }[];
}

/** The start gate refuses to serve (a required revision has no serving grant). */
export class BootstrapStartGateError extends Error {
  constructor(readonly gate: BootstrapStartGate) {
    super(
      `The kernel does not serve: required extension revisions have no serving grant (${gate.missingRequired.join(", ")}). ${
        gate.hash !== undefined
          ? `Review the bootstrap batch ${gate.hash} with \`capybara bootstrap review\`, then run \`${gate.command}\``
          : `The review is incomplete${gate.unavailable?.length ? ` (unavailable: ${gate.unavailable.join(", ")})` : ""}; run \`${gate.command}\` and approve the batch it shows`
      }; a required install whose grant was revoked needs a new review in the admin console or \`capybara extensions approve <name> --review-hash <hash>\`.`,
    );
    this.name = "BootstrapStartGateError";
  }
}

export interface PreseedReviewReport {
  reason: "incomplete" | "stale";
  level: "warn" | "info";
  message: string;
  fields: {
    preseeded: readonly string[];
    hash?: string;
    unavailable?: string[];
    command: string;
  };
}

function unavailablePinNames(review: Pick<BootstrapReview, "entries">): string[] {
  return review.entries.filter((e) => e.status === "unavailable").map((e) => e.name);
}

/**
 * Diagnostic emitted by {@link BootstrapReviewService.atStart} when `bootstrap.approvedReviews`
 * is configured but cannot be applied: distinguishes an incomplete offline review (naming the
 * unavailable pins) from a genuine stale preseed whose complete batch hash does not match.
 */
export function preseedReviewReport(
  review: Pick<BootstrapReview, "complete" | "hash" | "entries">,
  preseeded: readonly string[],
  state: { pending: boolean; missingRequired: boolean },
): PreseedReviewReport | undefined {
  if (preseeded.length === 0) return undefined;
  const level = state.pending || state.missingRequired ? "warn" : "info";
  if (!review.complete) {
    const unavailable = unavailablePinNames(review);
    const listed = unavailable.length > 0 ? ` (unavailable: ${unavailable.join(", ")})` : "";
    return {
      reason: "incomplete",
      level,
      message: `bootstrap review: the start-time review is incomplete${listed}; bootstrap.approvedReviews could not be checked and nothing was approved from it`,
      fields: {
        preseeded,
        unavailable,
        command: "capybara bootstrap review",
      },
    };
  }
  if (!preseeded.includes(review.hash)) {
    return {
      reason: "stale",
      level,
      message:
        "bootstrap review: no hash in bootstrap.approvedReviews matches this deployment's review; the preseed is stale and nothing was approved from it",
      fields: {
        preseeded,
        hash: review.hash,
        command: `capybara bootstrap approve --review-hash ${review.hash}`,
      },
    };
  }
  return undefined;
}

export class BootstrapReviewError extends Error {
  constructor(
    readonly code: "stale" | "incomplete" | "restore",
    message: string,
  ) {
    super(message);
    this.name = "BootstrapReviewError";
  }
}

const SOURCE: Record<ApprovalVia, NewRevisionGrant["source"]> = {
  cli: "operator_cli",
  config: "operator_config",
  auto: "auto",
};

/** `sha512-<base64>` (a pin's integrity) as lowercase hex. */
export function integrityHex(integrity: string): string {
  return Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
}

/** The approval scope of a batch revision's grant. */
function scopeOf(input: Pick<BootstrapRevisionInput, "scope">): ApprovalScope {
  return { mode: input.scope };
}

/** The reviewed display of one revision with an extension, under the given authority. */
export function bootstrapRevisionDisplay(
  input: BootstrapRevisionInput & { artifact: { kind: "extension" } },
  o: {
    host: BootstrapProfile;
    origins?: PlatformReview;
    authority: GrantAuthority;
    previous: RevisionGrant | undefined;
    /** The scope the grant records, when narrower than the entry's (a `named` grant). */
    approvalScope?: ApprovalScope;
    /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
    testIsolatedPoints?: readonly string[] | undefined;
  },
): ReviewDisplay {
  const { section } = input.artifact.pkg;
  const identity = input.artifact.personalStorage;
  const personalStorage =
    o.host === "personal_storage" &&
    input.origin === "manifest" &&
    input.required &&
    input.name === STORAGE_PLUGIN &&
    identity?.version === input.version &&
    identity.sha256 === input.artifact.pkg.sha256 &&
    identity.entry === section.entry &&
    integrityHex(identity.integrity) === input.sha512
      ? identity
      : undefined;
  return reviewDisplay({
    revision: { plugin: input.name, version: input.version, sha512: input.sha512 },
    set: permissionSetOfPackage(input.artifact.pkg),
    host: placementHost(o.host, personalStorage),
    personalStorage,
    ...o.origins,
    server: true,
    client: section.client !== undefined ? {} : undefined,
    configSchemaIsolatable: deploymentConfigIsolatable(section),
    unbrokeredSecrets: unbrokeredSecretFields(section),
    ...(o.testIsolatedPoints !== undefined && { testIsolatedPoints: o.testIsolatedPoints }),
    approvalScope: o.approvalScope ?? scopeOf(input),
    authority: o.authority,
    // A pin is checked against its sha512 offline; a config archive has no publisher at all
    publisher: { evidence: input.origin === "config" ? "none" : "pin_only" },
    previous: o.previous,
  });
}

/** The batch inputs of the manifest's pins, from what was read of each (by name). */
function pinInputs(
  pins: readonly MergedBootstrapEntry[],
  extra: ReadonlySet<string>,
  read: ReadonlyMap<string, BootstrapArtifact>,
  missingProblem: string,
): BootstrapRevisionInput[] {
  return pins.map((e) => ({
    name: e.name,
    version: e.version,
    origin: extra.has(e.name) ? "extra" : "manifest",
    required: e.required,
    builtin: e.required || e.builtin === true,
    scope: e.required || e.builtin === true ? "all" : (e.scope ?? "optional"),
    sha512: integrityHex(e.integrity),
    artifact: read.get(e.name) ?? { kind: "unavailable", problem: missingProblem },
  }));
}

/**
 * The batch inputs of a manifest's pins from their archives (by entry name), without a database:
 * what a fresh deployment's review reads (plan task 1.3f, the release-time preseed). An archive
 * whose sha512 is not its pin's is refused like a missing one.
 */
export async function bootstrapPinInputs(
  manifest: MergedBootstrapManifest,
  archives: ReadonlyMap<string, Uint8Array>,
  maxBytes: number,
): Promise<BootstrapRevisionInput[]> {
  const read = new Map<string, BootstrapArtifact>();
  for (const e of manifest.plugins) {
    const bytes = archives.get(e.name);
    if (!bytes) continue;
    read.set(
      e.name,
      createHash("sha512").update(bytes).digest("hex") === integrityHex(e.integrity)
        ? await classifyBootstrapArchive(e, bytes, maxBytes)
        : { kind: "unavailable", problem: "the archive does not match its pinned sha512" },
    );
  }
  return pinInputs(
    manifest.plugins,
    new Set(manifest.extra?.plugins),
    read,
    "the archive was not given",
  );
}

/**
 * The review of a fresh deployment (no grants, no previous approval), without a database: its
 * hash is the one {@link BootstrapReviewService.review} computes for the same inputs and host on
 * a deployment where no pinned plugin has a live grant on another revision. The
 * personal_storage profile requires the explicit cleanup scope of the deployment. The
 * release publishes it as the quickstart's `bootstrap.approvedReviews` preseed (plan task 1.3f).
 */
export function freshBootstrapReview(
  inputs: readonly BootstrapRevisionInput[],
  host: BootstrapProfile,
  scope?: StorageCleanupScope,
): BootstrapReview {
  const entries: BootstrapReviewEntry[] = inputs.map((input) => {
    const base = {
      name: input.name,
      version: input.version,
      sha512: input.sha512,
      origin: input.origin,
      required: input.required,
      builtin: input.builtin,
      scope: input.scope,
    };
    const { artifact } = input;
    if (artifact.kind === "declarative") return { ...base, status: "declarative" };
    if (artifact.kind === "unavailable") {
      return { ...base, status: "unavailable", problem: artifact.problem };
    }
    const display = bootstrapRevisionDisplay(
      { ...input, artifact },
      { host, authority: "operator", previous: undefined },
    );
    const status = ungrantedStatus(display);
    return { ...base, status, display, reviewHash: revisionReviewHash(display) };
  });
  return reviewedBatch(host, entries, scope);
}

function reviewedBatch(
  host: BootstrapProfile,
  entries: BootstrapReviewEntry[],
  scope?: StorageCleanupScope,
): BootstrapReview {
  const cleanup = scope && storageCleanupReview(scope);
  return {
    hash: bootstrapBatchHash(host, entries, cleanup),
    host,
    entries,
    ...(cleanup && { cleanup }),
    complete: validProfile(host, entries) && entries.every((e) => e.status !== "unavailable"),
  };
}

/** Personal batches must have exactly one verified required store. */
function validProfile(host: BootstrapProfile, entries: BootstrapReviewEntry[]) {
  if (host !== "personal_storage") return true;
  const stores = entries.filter((e) => e.name === STORAGE_PLUGIN);
  const store = stores[0];
  return (
    stores.length === 1 &&
    !!store?.display?.personalStorage &&
    store.origin === "manifest" &&
    store.required &&
    store.display.execution.server === "isolated" &&
    store.display.execution.confirmable &&
    !Object.keys(store.display.execution.realms).length
  );
}

/** The status of a reviewed revision without a grant of its own (the live and fresh reviews share it). */
function ungrantedStatus(display: ReviewDisplay): BootstrapEntryStatus {
  return display.missingPurposes.length > 0
    ? "missing_purposes"
    : !display.execution.confirmable
      ? "unconfirmable"
      : "approvable";
}

/** The batch hash: the ordered batch, each revision's identity and display hash, the host. */
export function bootstrapBatchHash(
  host: BootstrapProfile,
  entries: readonly Pick<
    BootstrapReviewEntry,
    | "name"
    | "version"
    | "sha512"
    | "origin"
    | "required"
    | "builtin"
    | "scope"
    | "status"
    | "reviewHash"
    | "terminal"
    | "replaces"
    | "revocations"
  >[],
  cleanup?: StorageCleanupReview,
): string {
  if ((host === "personal_storage") !== !!cleanup)
    throw new Error("Only personal storage requires an explicit cleanup scope");
  const body = canonicalJson({
    contract: BOOTSTRAP_REVIEW_CONTRACT,
    host,
    entries: entries.map((e) => ({
      name: e.name,
      version: e.version,
      sha512: e.sha512,
      origin: e.origin,
      required: e.required,
      builtin: e.builtin,
      scope: e.scope,
      // what was read, never the grant state: approving does not change the batch
      kind:
        e.status === "declarative"
          ? "declarative"
          : e.status === "unavailable"
            ? "unavailable"
            : "extension",
      reviewHash: e.reviewHash ?? null,
      // a revoked or retired grant is part of what the operator reviews again
      terminal: e.terminal ?? null,
      // the live generation this approval replaces, and what the live grant withdrew
      replaces: e.replaces ?? null,
      revocations: e.revocations ?? null,
    })),
  });
  const digest = (text: string) =>
    `bootstrap:v${BOOTSTRAP_REVIEW_CONTRACT}:${createHash("sha256").update(text).digest("hex")}`;
  const batch = digest(body);
  // Domain-separate personal consent while keeping the ordinary batch contract unchanged.
  return cleanup ? digest(canonicalJson({ batch, cleanup })) : batch;
}

/** The pin's archive read as an extension, a declarative plugin, or unavailable. */
export async function classifyBootstrapArchive(
  e: Pick<MergedBootstrapEntry, "source"> & Partial<MergedBootstrapEntry>,
  bytes: Uint8Array,
  maxBytes: number,
): Promise<BootstrapArtifact> {
  try {
    const pkg = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
    if (
      e.name === STORAGE_PLUGIN &&
      e.required &&
      e.source === "npm" &&
      e.version &&
      e.integrity &&
      e.npm === pkg.packageJson.name
    ) {
      const identity = await verifyStorageArchive(
        {
          name: e.name,
          version: e.version,
          source: "bootstrap",
          required: true,
          sha256: pkg.sha256,
          sha512: integrityHex(e.integrity),
          section: pkg.section,
        },
        bytes,
        maxBytes,
      ).catch(() => undefined);
      if (identity) return { kind: "extension", pkg, personalStorage: identity };
    }
    return { kind: "extension", pkg };
  } catch (err) {
    if (err instanceof ExtensionPackageError && err.code === "extension.no_extension") {
      return { kind: "declarative" };
    }
    // A git tree without plugin.json (a Claude Code plugin) is translated on import and carries
    // no extension: extension code needs a plugin.json. Any other problem (a malformed manifest,
    // an incompatible SDK) leaves the revision unreviewable, never declarative.
    if (e.source === "git" && err instanceof ExtensionPackageError) {
      const files = await unpackPackageTgz(bytes, { maxBytes }).catch(() => undefined);
      if (files && !files.some((f) => f.path === PLUGIN_MANIFEST_FILE)) {
        return { kind: "declarative" };
      }
    }
    return { kind: "unavailable", problem: err instanceof Error ? err.message : String(err) };
  }
}

@Injectable()
export class BootstrapReviewService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionRevisionApprovals)
    private readonly approvals: Pick<ExtensionRevisionApprovals, "startGate">,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** A minted grant wants the extension's login active (enabled installs). */
    @Optional()
    @Inject(ExtensionDbLogins)
    private readonly dbLogins?: Pick<ExtensionDbLogins, "desireOnGrant">,
    /** The deployment's host profile (any live replica configured), as every permission review. */
    @Optional()
    @Inject(IsolationStatusReader)
    private readonly isolation?: Pick<IsolationStatusReader, "reviewProfile">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams,
    @Optional() @Inject(ProfileStore) private readonly profiles?: ProfileStore,
    @Inject(StorageCleanupConsent) private readonly consent?: StorageCleanupConsent,
  ) {}

  /**
   * The host profile the review is computed for: the deployment's ({@link
   * IsolationStatusReader.reviewProfile}: the isolation supervisor configured on any live replica),
   * as the permission reviews and the start gate read it; without the reader, this process's config.
   */
  async host(): Promise<BootstrapProfile> {
    if (this.config.get().extensionHost?.personalStorage) return "personal_storage";
    if (this.isolation) return this.isolation.reviewProfile();
    return this.config.get().extensionHost.isolation ? "available" : "not_configured";
  }

  /**
   * Reads the batch's archives: the bootstrap pins (the package store, then the offline `dir`,
   * then npm or git when `network`) and the config-declared archives (`declared`; resolved against
   * `resolveFrom`). Nothing is written; an archive that cannot be read is `unavailable`.
   */
  async collect(o: {
    manifest?: MergedBootstrapManifest | undefined;
    dir?: string | undefined;
    network: boolean;
    declared: boolean;
    resolveFrom?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<BootstrapRevisionInput[]> {
    const cfg = this.config.get();
    const maxBytes = cfg.packages.maxBytes;
    const declared: BootstrapRevisionInput[] = [];
    if (o.declared) {
      const from = resolvePath(o.resolveFrom ?? process.cwd());
      for (const spec of cfg.extensions) {
        try {
          const snapshot = await readConfiguredExtensionPackage(spec, from, maxBytes);
          declared.push({
            name: snapshot.review.section.name,
            version: snapshot.review.section.version,
            origin: "config",
            required: true,
            builtin: true,
            scope: "all",
            sha512: snapshot.sha512,
            artifact: { kind: "extension", pkg: snapshot.review },
          });
        } catch (err) {
          // Without the archive there is no revision to name: it stays in the batch as
          // unavailable (named by its config entry), so the review is incomplete and the gate
          // names it
          declared.push({
            name: spec,
            version: "?",
            origin: "config",
            required: true,
            builtin: true,
            scope: "all",
            sha512: "",
            artifact: {
              kind: "unavailable",
              problem: `the config-declared archive cannot be read: ${err instanceof Error ? err.message : String(err)}`,
            },
          });
        }
      }
    }
    const declaredNames = new Set(declared.map((d) => d.name));
    // A pin named like a config-declared extension is not installed: config wins
    const pins = (o.manifest?.plugins ?? []).filter((e) => !declaredNames.has(e.name));
    const extra = new Set(o.manifest?.extra?.plugins);
    const read = new Map<string, BootstrapArtifact>();
    const missing: MergedBootstrapEntry[] = [];
    const offline =
      o.dir !== undefined ? await scanOfflineDir(o.dir, maxBytes, this.log) : new Map();
    for (const e of pins) {
      const stored = await this.storedArtifact(e, maxBytes);
      if (stored) {
        read.set(e.name, stored);
        continue;
      }
      const bytes = offline.get(e.integrity) as Uint8Array | undefined;
      if (bytes) read.set(e.name, await classifyBootstrapArchive(e, bytes, maxBytes));
      else missing.push(e);
    }
    if (missing.length > 0 && o.network && o.manifest) {
      const failed = new Map<string, ApiError>();
      const got = await resolveBootstrapPackages(
        { ...o.manifest, plugins: missing },
        {
          config: cfg,
          log: this.log,
          ...(o.signal !== undefined && { signal: o.signal }),
          soft: () => true,
          failed,
        },
      );
      for (const e of missing) {
        const bytes = got.get(e.name);
        if (bytes) read.set(e.name, await classifyBootstrapArchive(e, bytes, maxBytes));
        else {
          read.set(e.name, {
            kind: "unavailable",
            problem: failed.get(e.name)?.message ?? "the package could not be obtained",
          });
        }
      }
    }
    const out = pinInputs(
      pins,
      extra,
      read,
      `not in the package store or the bootstrap directory${o.network ? "" : " (run capybara bootstrap review)"}`,
    );
    return [...out, ...declared];
  }

  /**
   * A pin already in PostgreSQL: an extension package stored with this sha512 (its bytes from the
   * package store), or a declarative catalog version imported with this integrity.
   */
  private async storedArtifact(
    e: MergedBootstrapEntry,
    maxBytes: number,
  ): Promise<BootstrapArtifact | undefined> {
    const db = this.kdb.db;
    const pkg = await db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("sha512", "=", integrityHex(e.integrity))
      .executeTakeFirst();
    if (pkg) {
      try {
        const bytes = await this.blobs.get(pkg.sha256);
        // the column is not trusted: the bytes must hash to the pin
        if (createHash("sha512").update(bytes).digest("hex") !== integrityHex(e.integrity)) {
          return undefined;
        }
        return await classifyBootstrapArchive(e, bytes, maxBytes);
      } catch {
        return undefined;
      }
    }
    // org-filter: deployment-wide: bootstrap pins are platform catalog versions.
    const version = await asPlatform("read the catalog version of a bootstrap pin", () =>
      db
        .selectFrom("catalog_item_versions as v")
        .innerJoin("catalog_items as i", "i.id", "v.item_id")
        .select("v.extension_sha256")
        .where("i.name", "=", e.name)
        .where("i.owner_org_id", "is", null)
        .where("v.version", "=", e.version)
        .where("v.integrity", "=", e.integrity)
        .executeTakeFirst(),
    );
    return version && version.extension_sha256 === null ? { kind: "declarative" } : undefined;
  }

  /** The review of the collected batch against the grants as they are now (reads only). */
  async review(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapReview> {
    const host = await this.host();
    const entries: BootstrapReviewEntry[] = [];
    for (const input of inputs) entries.push(await this.entry(input, host, "operator"));
    if (host !== "personal_storage") return reviewedBatch(host, entries);
    if (!this.consent)
      throw new BootstrapReviewError("incomplete", "Personal storage requires a cleanup review");
    const epoch = await this.consent.epoch();
    return {
      ...reviewedBatch(host, entries, await this.consent.scope(inputs)),
      ...(epoch && { cleanupEpoch: epoch }),
    };
  }

  private async entry(
    input: BootstrapRevisionInput,
    host: BootstrapProfile,
    authority: GrantAuthority,
  ): Promise<BootstrapReviewEntry> {
    const base = {
      name: input.name,
      version: input.version,
      sha512: input.sha512,
      origin: input.origin,
      required: input.required,
      builtin: input.builtin,
      scope: input.scope,
    };
    const { artifact } = input;
    if (artifact.kind === "declarative") return { ...base, status: "declarative" };
    if (artifact.kind === "unavailable") {
      return { ...base, status: "unavailable", problem: artifact.problem };
    }
    const revision = { plugin: input.name, version: input.version, sha512: input.sha512 };
    const display = bootstrapRevisionDisplay(
      { ...input, artifact },
      {
        host,
        authority,
        previous: await this.previous(revision),
        origins: await readPlatformReview(input.name, this.config.get(), () => this.kdb.db),
        testIsolatedPoints: testIsolatedPointsFor(
          this.appOptions,
          input.origin === "config" ? revision : input.name,
        ),
      },
    );
    const reviewHash = revisionReviewHash(display);
    const live = await this.grants.live(revision);
    // An automatic grant that does not count here (production, an official image) is no grant: the
    // operator's approval retires it. A live grant that no longer covers a forced realm is
    // replaced by a new approval.
    const autoRefused = live?.authority === "auto" && autoGrantRefusal() !== undefined;
    // the grant never reviewed what this review shows: a realm this host forces, or a key (one a
    // newer kernel derives from the same package)
    const reviewGap =
      live !== undefined &&
      (live.personalStorage !== display.personalStorage?.treeDigest ||
        Object.keys(unreviewedForcing({ fullAccess: display.execution.realms }, live)).length > 0 ||
        display.rows.some((row) => !live.keys.includes(row.key)));
    // a grant narrower than the scope of an entry that serves every org (a named grant of a plugin
    // now required, builtin or config-declared): reviewed again for every org. Such an entry
    // serves every org whatever the grant's scope, so an `optional` grant covers it as `all` does:
    // only a `named` grant is narrower. An optional pin's scope follows its catalog item, which a
    // super admin may narrow: never compared here
    const servesEveryOrg = input.required || input.builtin || input.origin === "config";
    const narrower = live !== undefined && servesEveryOrg && live.approvalScope.mode === "named";
    const unreviewed = reviewGap || narrower;
    // what the live grant withdrew: part of what the operator reviews, so a preseed taken before a
    // revocation never matches after it
    const withdrawn = live &&
      (live.disabledKeys.length > 0 ||
        live.retiredKeys.length > 0 ||
        Object.keys(live.retiredForcing).length > 0) && {
        revocations: {
          disabledKeys: [...live.disabledKeys].sort(),
          retiredKeys: [...live.retiredKeys].sort(),
          retiredForcing: live.retiredForcing,
        },
      };
    if (live && !autoRefused && !unreviewed) {
      return {
        ...base,
        status: "granted",
        display,
        reviewHash,
        generation: live.generation,
        authority: live.authority,
        ...withdrawn,
        // admission serves it only while it covers every forced realm (none revoked)
        serving:
          (!display.personalStorage ||
            (live.state === "approved" && !Object.keys(live.realms).length)) &&
          Object.keys(uncoveredForcing({ fullAccess: display.execution.realms }, live)).length ===
            0,
      };
    }
    if (live) {
      return {
        ...base,
        status: ungrantedStatus(display),
        display,
        reviewHash,
        ...withdrawn,
        ...(unreviewed &&
          !autoRefused && {
            replaces: live.generation,
            replacesReason: reviewGap ? ("review" as const) : ("scope" as const),
          }),
      };
    }
    const newest = await this.grants.get(revision);
    if (newest) {
      return {
        ...base,
        status: "revoked",
        display,
        reviewHash,
        terminal: { generation: newest.generation, state: newest.state },
        // every key revoked one by one: what a reopened review keeps revoked (--restore lifts it)
        ...(newest.state === "revoked" &&
          newest.disabledKeys.length > 0 && {
            revocations: {
              disabledKeys: [...newest.disabledKeys].sort(),
              retiredKeys: [...newest.retiredKeys].sort(),
              retiredForcing: newest.retiredForcing,
            },
          }),
      };
    }
    const status = ungrantedStatus(display);
    return { ...base, status, display, reviewHash };
  }

  /**
   * A granted revision the install already runs becomes its approved one and stops being its
   * candidate, as an approval in the admin console does (#1728). A pin not installed yet is
   * promoted when the start installs it (`promoteInstalled`). The caller holds the install row
   * lock, then the grant's: the lock order every grant writer keeps.
   */
  private async promoteIfRunning(revision: RevisionIdentity): Promise<void> {
    const running = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select("i.name")
      .where("i.name", "=", revision.plugin)
      .where("i.version", "=", revision.version)
      .where("p.sha512", "=", revision.sha512)
      .executeTakeFirst();
    if (running) await this.grants.promote(revision);
  }

  /**
   * The previous approval a revision's display binds: the live grant of the install's approved
   * revision when that is another revision, else the newest live grant of another revision of the
   * plugin. A bootstrap pin not installed yet is granted without being promoted (and installs from
   * before the grant store have no approved revision), so without the fallback an upgraded pin would review like a
   * fresh one and match the release's fresh-deployment preseed (plan task 1.3f).
   */
  private async previous(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const isThis = (r: { version: string; sha512: string }) =>
      r.version === revision.version && r.sha512 === revision.sha512;
    const row = await this.kdb.db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512"])
      .where("name", "=", revision.plugin)
      .executeTakeFirst();
    if (row?.approved_version && row.approved_sha512) {
      const approved = { version: row.approved_version, sha512: row.approved_sha512 };
      if (!isThis(approved)) {
        const live = await this.grants.live({ plugin: revision.plugin, ...approved });
        if (live) return live;
      }
    }
    // newest approval first
    return (await this.grants.forPlugin(revision.plugin)).find(
      (g) => isLive(g.state) && !isThis(g.revision),
    );
  }

  /**
   * Exchanges the batch hash for the revision grants, in one transaction: the review is computed
   * again inside it (the grants and previous approvals as they are now), a hash that differs is
   * refused as stale, and every approvable revision is granted and audited
   * (`extension.permissions_approved`, actor operator). `cli` may reopen a revoked or retired
   * revision (a fresh human review); `config` (a preseed) never does.
   */
  @Transactional()
  async approve(
    inputs: readonly BootstrapRevisionInput[],
    hash: string,
    via: "cli" | "config",
    /**
     * The operator's explicit restore (`--restore <plugin>[,…]`, the CLI only): the revoked keys of
     * the named entries' grants serve again. Each name must be an entry the review shows with
     * revoked keys; the batch hash binds what is revoked.
     */
    opts: { restore?: readonly string[]; cleanupEpoch?: string } = {},
  ): Promise<BootstrapApproval> {
    // One batch approval at a time: replicas applying the same preseed do not audit twice
    await this.xactLock.lock("capybara.bootstrap-approve");
    if ((await this.host()) === "personal_storage") {
      if (!this.consent)
        throw new BootstrapReviewError("incomplete", "Missing personal storage consent service");
      await this.consent.lockBatch(inputs);
    }
    const review = await this.review(inputs);
    if (!validProfile(review.host, review.entries))
      throw new BootstrapReviewError(
        "incomplete",
        "Personal storage requires the verified built-in storage pin and an isolated contract",
      );
    if (!review.complete) {
      throw new BootstrapReviewError(
        "incomplete",
        `Some archives could not be read (${unavailablePinNames(review).join(", ")}): put them in the bootstrap directory (bootstrap.dir) and review again`,
      );
    }
    if (review.hash !== hash) {
      throw new BootstrapReviewError(
        "stale",
        `The review hash ${hash} is stale: the bootstrap review is now ${review.hash}. Run \`capybara bootstrap review\` and approve what it shows`,
      );
    }
    const restore = [...new Set(opts.restore ?? [])];
    if (restore.length > 0 && via !== "cli") {
      throw new Error("Only the operator's CLI review restores revoked keys");
    }
    // each named entry must show revoked keys in the review the operator approved
    const restorable = new Map(
      review.entries
        .filter((e) => (e.revocations?.disabledKeys.length ?? 0) > 0)
        .map((e) => [e.name, e] as const),
    );
    const unknown = restore.filter((name) => !restorable.has(name));
    if (unknown.length > 0) {
      throw new BootstrapReviewError(
        "restore",
        `--restore names ${unknown.join(", ")}, which the review shows with no revoked key; restorable: ${[...restorable.keys()].join(", ") || "none"}`,
      );
    }
    if (
      opts.cleanupEpoch !== undefined &&
      (via !== "cli" || !review.cleanup || review.cleanupEpoch !== opts.cleanupEpoch)
    )
      throw new BootstrapReviewError(
        "stale",
        "Read the current personal cleanup epoch and review again",
      );
    const { reopened, ...done } = await this.grantAll(review, inputs, via, restore);
    const finish = async () => {
      const store = review.entries.find(
        (e) => e.name === STORAGE_PLUGIN && e.origin === "manifest" && e.required,
      );
      if (
        this.profiles &&
        store &&
        (via === "cli" || done.granted.some((g) => g.name === STORAGE_PLUGIN))
      ) {
        await this.profiles.approve(await profileKey(review.host), review.hash);
      }
      if (review.host === "personal_storage") {
        // A key restore is never implicit cleanup consent. Its queued changes
        // invalidate the former authority even when the revision stays live.
        if (restore.length && opts.cleanupEpoch === undefined) return;
        if (!this.consent || !this.profiles || !review.cleanup || !store?.display?.personalStorage)
          throw new BootstrapReviewError(
            "incomplete",
            "Missing personal storage approval evidence",
          );
        done.cleanup = await this.consent.approve(
          inputs,
          store.display.personalStorage,
          review.cleanup,
          review.hash,
          via,
          done.granted.find((g) => g.name === STORAGE_PLUGIN)?.generation,
          opts.cleanupEpoch,
        );
      }
    };
    if (restore.length === 0) {
      await finish();
      return done;
    }
    // read again: a generation this approval just opened carries the revocations it restores
    const after = new Map((await this.review(inputs)).entries.map((e) => [e.name, e] as const));
    const restored: NonNullable<BootstrapApproval["restored"]> = [];
    const granted = [...done.granted];
    // in name order, the order grantAll locked their install rows in
    for (const name of [...restore].sort()) {
      const e = after.get(name);
      const reviewed = restorable.get(name)?.revocations?.disabledKeys ?? [];
      const keys = (e?.revocations?.disabledKeys ?? []).filter((key) => reviewed.includes(key));
      if (!e || keys.length === 0) continue;
      const revision = { plugin: e.name, version: e.version, sha512: e.sha512 };
      const generation = e.generation ?? e.terminal?.generation;
      // the generation the operator reviewed, or the one this approval opened for it
      const reviewedEntry = restorable.get(name);
      const expected =
        done.granted.find((g) => g.name === name)?.generation ??
        reopened.get(name) ??
        reviewedEntry?.generation ??
        reviewedEntry?.terminal?.generation;
      if (generation !== expected) {
        throw new BootstrapReviewError(
          "stale",
          `The grant of ${name} changed since it was reviewed: run \`capybara bootstrap review\` and approve what it shows`,
        );
      }
      // its install row is locked (grantAll), then the grant: the lock order every grant writer
      // keeps. Bound to the generation and revocations read: one revoked since is never restored
      const grant = await this.grants.restoreKeys(revision, keys, null, {
        generation: generation as number,
        disabledKeys: e.revocations?.disabledKeys ?? [],
      });
      // the full-access realms the restore gives back: copied into every org the grant reaches
      const realms = Object.fromEntries(
        (Object.entries(grant.realms) as [ExecutionRealm, string[]][]).filter(([realm]) =>
          keys.includes(fullAccessKey(realm)),
        ),
      );
      await audit(this.kdb.db, {
        action: "extension.permission_keys_restored",
        target: e.name,
        detail: {
          plugin: e.name,
          version: e.version,
          sha512: e.sha512,
          generation: grant.generation,
          restored: keys,
          realms,
          actor: "operator (cli)",
          batchHash: review.hash,
        },
      });
      restored.push({ name: e.name, version: e.version, keys });
      if (reopened.has(name) && isLive(grant.state)) {
        // the generation this approval opened born revoked serves now: it is granted like the
        // rest of the batch (its login wanted active, the approval audited)
        await this.dbLogins?.desireOnGrant(e.name, { declared: e.origin === "config" });
        await audit(this.kdb.db, {
          action: "extension.permissions_approved",
          target: e.name,
          detail: {
            version: e.version,
            sha512: e.sha512,
            generation: grant.generation,
            source: grant.source,
            authority: grant.authority,
            actor: "operator (cli)",
            batchHash: review.hash,
            reviewHash: reviewedEntry?.reviewHash ?? null,
            realms: grant.realms,
            keys: grant.keys,
          },
        });
        granted.push({ name: e.name, version: e.version, generation: grant.generation });
        await this.promoteIfRunning(revision);
      }
    }
    await finish();
    // an entry restored here is not also reported as left revoked
    const back = new Set(restored.map((r) => r.name));
    return {
      ...done,
      granted,
      skipped: done.skipped.filter((s) => !back.has(s.name)),
      restored,
    };
  }

  /**
   * `extensionPermissions.autoApprove` (outside production only): grants every grantable revision
   * of the batch with source `auto`, each with its own display under the `auto` authority, in one
   * transaction.
   */
  @Transactional()
  async autoApprove(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapApproval> {
    await this.xactLock.lock("capybara.bootstrap-approve");
    const host = await this.host();
    const entries: BootstrapReviewEntry[] = [];
    for (const input of inputs) entries.push(await this.entry(input, host, "auto"));
    if (host === "personal_storage")
      throw new BootstrapReviewError("incomplete", "Personal storage requires operator approval");
    const review = { hash: bootstrapBatchHash(host, entries), host, entries, complete: true };
    const { reopened: _reopened, ...done } = await this.grantAll(review, inputs, "auto");
    return done;
  }

  @Transactional({ propagation: "mandatory" })
  private async grantAll(
    review: BootstrapReview,
    inputs: readonly BootstrapRevisionInput[],
    via: ApprovalVia,
    /** The entries the operator restores in this approval (`--restore`). */
    restore: readonly string[] = [],
  ): Promise<BootstrapApproval & { reopened: Map<string, number> }> {
    const granted: BootstrapApproval["granted"] = [];
    /** Entries reopened born revoked (their revocations carried), restored by the caller. */
    const reopened = new Map<string, number>();
    const skipped: BootstrapApproval["skipped"] = [];
    const byName = new Map(inputs.map((i) => [`${i.origin}:${i.name}`, i]));
    const grantable = (entry: BootstrapReviewEntry) =>
      entry.status === "approvable" || (entry.status === "revoked" && via === "cli");
    if (
      review.entries.some(
        (entry) =>
          (grantable(entry) || restore.includes(entry.name)) &&
          entry.display?.rows.some((row) => row.platformCredential),
      )
    ) {
      throw new Error("Platform credential grants require a signed-in super admin");
    }
    // the entries to restore too: their install rows are locked here with the rest
    const names = [
      ...new Set([...review.entries.filter(grantable).map((entry) => entry.name), ...restore]),
    ];
    if (names.length > 0) {
      // A replacement or a restore can move an install's approved generation. Lock installs
      // before any grant rows, like replica promotion, and take the install locks in name order.
      await this.kdb.db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "in", names)
        .orderBy("name")
        .forNoKeyUpdate()
        .execute();
    }
    for (const e of review.entries) {
      const input = byName.get(`${e.origin}:${e.name}`);
      if (!grantable(e) || !input || !e.display || !e.reviewHash) {
        if (e.status !== "granted" && e.status !== "declarative") {
          skipped.push({ name: e.name, version: e.version, reason: skipReason(e, via) });
        }
        continue;
      }
      if (reopensWithoutServing(e) && !restore.includes(e.name)) {
        // reopening it would open a generation that never serves (born revoked, or without the
        // full access this host forces) and change the batch hash: only a restore brings it back
        skipped.push({
          name: e.name,
          version: e.version,
          reason: reopensRevoked(e)
            ? `every key of its grant stays revoked; restore with --restore ${e.name}`
            : `the full access this host forces stays revoked; restore with --restore ${e.name}`,
        });
        continue;
      }
      const revision = { plugin: e.name, version: e.version, sha512: e.sha512 };
      let grant: RevisionGrant;
      try {
        const record = {
          revision,
          purposes: e.display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
          realms: e.display.execution.realms,
          reviewHash: e.reviewHash,
          personalStorage: e.display.personalStorage?.treeDigest,
          approvalScope: scopeOf(input),
          source: SOURCE[via],
          publisher: { evidence: e.origin === "config" ? "none" : "pin_only" },
          approvedBy: null,
        } satisfies NewRevisionGrant;
        if (e.replaces !== undefined) {
          // the live grant never reviewed what this host forces now: replaced only by the
          // operator's own review (the CLI), never a preseed or automatic approval
          if (via !== "cli") {
            skipped.push({
              name: e.name,
              version: e.version,
              reason:
                e.replacesReason === "scope"
                  ? "its grant covers a narrower scope than every org, which this plugin serves; only `capybara bootstrap approve --review-hash` replaces it"
                  : "its grant does not cover what this host forces now; only `capybara bootstrap approve --review-hash` or the admin console replaces it",
            });
            continue;
          }
          const live = await this.grants.live(revision);
          if (live?.generation !== e.replaces) {
            throw new RevisionGrantError("conflict", "The live grant changed while reviewing it");
          }
          grant = await this.grants.replaceApprovalScope(record, live, undefined, { fresh: true });
        } else {
          grant = await this.grants.record(record);
        }
      } catch (err) {
        if (err instanceof RevisionGrantError && err.code !== "invalid") {
          skipped.push({ name: e.name, version: e.version, reason: err.message });
          continue;
        }
        throw err;
      }
      if (!isLive(grant.state)) {
        // reopened with its revocations, which cover every key: the caller restores it next
        reopened.set(e.name, grant.generation);
        continue;
      }
      await this.dbLogins?.desireOnGrant(e.name, { declared: e.origin === "config" });
      await audit(this.kdb.db, {
        action: "extension.permissions_approved",
        target: e.name,
        detail: {
          version: e.version,
          sha512: e.sha512,
          generation: grant.generation,
          source: grant.source,
          authority: grant.authority,
          // who approved: the operator through the CLI or the deployment config, or autoApprove
          actor: via === "auto" ? "auto" : `operator (${via})`,
          batchHash: review.hash,
          reviewHash: e.reviewHash,
          personalStorage: e.display.personalStorage?.treeDigest,
          realms: grant.realms,
          keys: grant.keys,
        },
      });
      granted.push({ name: e.name, version: e.version, generation: grant.generation });
      await this.promoteIfRunning(revision);
    }
    return { hash: review.hash, granted, skipped, reopened };
  }

  /**
   * The kernel start's step. Reads the batch without network, applies a matching
   * `bootstrap.approvedReviews` preseed (operator config), grants the batch when `autoApprove` is
   * on (with the banner), then computes the start gate. With `enforce` (the start's last pass,
   * before it serves) a missing required approval refuses the start
   * ({@link BootstrapStartGateError}: the revisions, the batch hash and the command), and so does a
   * gate that cannot be computed (fail closed); without it (the pass before the host loads, so a
   * preseed or `autoApprove` grant admits the config-declared extensions in this start) the gate
   * is only returned, and a failure only warns.
   */
  async atStart(o: {
    manifest?: MergedBootstrapManifest | undefined;
    dir?: string | undefined;
    declared: boolean;
    resolveFrom?: string | undefined;
    enforce?: boolean;
    /**
     * Fetch pins the package store and the offline directory lack (the CLI's bootstrap, as its
     * `bootstrap approve` does); a kernel start never does (offline).
     */
    network?: boolean;
  }): Promise<(BootstrapStartGate & { granted: number }) | undefined> {
    // The optional first review may warn on missing pins, but never on replica divergence.
    if (this.config.get().extensionHost?.personalStorage && !(await this.consent?.checkStartup()))
      throw new CleanupFenceError();
    let granted = 0;
    try {
      const inputs = await this.collect({ ...o, network: o.network ?? false });
      let review = await this.review(inputs);
      const cfg = this.config.get();
      const pending = () => review.entries.some((e) => e.status === "approvable");
      const preseeded = cfg.bootstrap.approvedReviews;
      if (review.complete && pending() && preseeded.includes(review.hash)) {
        const done = await asPlatform("apply the bootstrap review preseed", () =>
          this.approve(inputs, review.hash, "config"),
        );
        granted += done.granted.length;
        this.log.info("bootstrap review: preseeded approval applied (operator config)", {
          hash: review.hash,
          granted: done.granted.map((g) => `${g.name}@${g.version}`),
          ...(done.skipped.length > 0 && { skipped: done.skipped }),
        });
        // read again: a granted entry's serving follows its recorded grant
        review = await this.review(inputs);
      } else if (preseeded.length > 0 && (!review.complete || !preseeded.includes(review.hash))) {
        // A preseed that cannot be applied is never silent (plan task 1.3f): distinguish an
        // incomplete offline review from a stale preseed. Warn while something is pending or
        // required is missing, else log a note (nothing left to approve).
        const missingRequired = (await this.gate(review)).missingRequired.length > 0;
        const report = preseedReviewReport(review, preseeded, {
          pending: pending(),
          missingRequired,
        });
        if (report) {
          this.log[report.level](report.message, report.fields);
        }
      }
      const replacing = review.entries.filter((e) => e.replaces !== undefined);
      if (replacing.length > 0) {
        // a preseed or automatic approval never replaces a live grant: never silent either
        this.log.warn(
          "bootstrap review: live grants no longer cover what these revisions need; only the operator's review replaces them",
          {
            revisions: replacing.map(
              (e) =>
                `${e.name}@${e.version} (${e.replacesReason === "scope" ? "scope" : "review"})`,
            ),
            command: review.complete
              ? `capybara bootstrap approve --review-hash ${review.hash}`
              : "capybara bootstrap review",
          },
        );
      }
      if (cfg.extensionPermissions.autoApprove && pending()) {
        const done = await asPlatform("auto-approve the bootstrap batch", () =>
          this.autoApprove(inputs),
        );
        granted += done.granted.length;
        if (done.granted.length > 0) {
          this.log.warn(
            "extensionPermissions.autoApprove is ON: these revisions were granted without review, full access included; never enable this in production",
            {
              granted: done.granted.map((g) => {
                const realms = review.entries.find((e) => e.name === g.name)?.display?.execution
                  .realms;
                return `${g.name}@${g.version}${realms && Object.keys(realms).length > 0 ? ` (full access: ${Object.keys(realms).join(", ")})` : ""}`;
              }),
            },
          );
        }
        // read again: a granted entry's serving follows its recorded grant
        review = await this.review(inputs);
      }
      const gate = await this.gate(review);
      if (o.enforce && gate.missingRequired.length > 0) {
        this.log.error("missing required approval: the kernel refuses to serve", {
          missingRequired: gate.missingRequired,
          ...(gate.hash !== undefined && { hash: gate.hash }),
          ...(gate.unavailable !== undefined && { unavailable: gate.unavailable }),
          command: gate.command,
        });
        throw new BootstrapStartGateError(gate);
      }
      return { ...gate, granted };
    } catch (err) {
      if (err instanceof BootstrapStartGateError) throw err;
      if (o.enforce) {
        this.log.error(
          "bootstrap review: the start gate could not be computed; the kernel refuses to serve",
          { err },
        );
        throw new Error(
          `The start gate could not be computed, so the kernel does not serve: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      this.log.warn("bootstrap review: the start gate could not be computed", { err });
      return undefined;
    }
  }

  /**
   * The start gate's facts: the required revisions without a serving grant (a live `auto` grant
   * does not serve in an official image or with NODE_ENV=production).
   */
  async gate(review: BootstrapReview): Promise<BootstrapStartGate> {
    const autoRefused = autoGrantRefusal() !== undefined;
    const serving = (e: BootstrapReviewEntry) =>
      e.status === "granted" && e.serving !== false && !(autoRefused && e.authority === "auto");
    const missing = new Set(
      review.entries
        .filter(
          (e) => (e.required || e.origin === "config") && !serving(e) && e.status !== "declarative",
        )
        .map((e) => `${e.name}@${e.version}`),
    );
    if (!validProfile(review.host, review.entries)) missing.add(STORAGE_PLUGIN);
    const installs = await this.approvals.startGate();
    for (const d of installs.missingRequired) {
      missing.add(`${d.revision.plugin}@${d.revision.version}`);
    }
    // granted but not serving: revoked keys (a realm); or terminal with key-by-key revocations a
    // reopen keeps (every key, or a forced realm). Only an explicit restore brings them back
    const revoked = review.entries
      .filter(
        (e) =>
          (e.required || e.origin === "config") &&
          (e.revocations?.disabledKeys.length ?? 0) > 0 &&
          ((e.status === "granted" && e.serving === false) || reopensWithoutServing(e)),
      )
      .map((e) => ({
        name: e.name,
        version: e.version,
        keys: e.revocations?.disabledKeys ?? [],
      }));
    const unavailable = unavailablePinNames(review);
    // Direct a personal replacement to the review that explains the separate epoch decision.
    // the restore names exactly the entries it lists, never another plugin's revocations
    const command =
      review.complete && (!review.cleanupEpoch || revoked.length > 0)
        ? `capybara bootstrap approve --review-hash ${review.hash}${revoked.length > 0 ? ` --restore ${revoked.map((r) => r.name).join(",")}` : ""}`
        : "capybara bootstrap review";
    return {
      missingRequired: [...missing].sort(),
      ...(revoked.length > 0 && { revoked }),
      ...(!review.complete && unavailable.length > 0 && { unavailable }),
      ...(review.complete && { hash: review.hash }),
      command,
    };
  }
}

/**
 * A terminal entry whose key-by-key revocations cover every key it would grant: reopening it
 * opens a generation born revoked, so only an explicit `--restore` brings it back.
 */
function reopensRevoked(e: BootstrapReviewEntry): boolean {
  const disabled = e.revocations?.disabledKeys ?? [];
  const rows = e.display?.rows ?? [];
  return (
    e.status === "revoked" && rows.length > 0 && rows.every((row) => disabled.includes(row.key))
  );
}

/** A terminal entry a plain reopen would not serve: every key, or a forced realm, stays revoked. */
function reopensWithoutServing(e: BootstrapReviewEntry): boolean {
  const disabled = e.revocations?.disabledKeys ?? [];
  const realms = Object.keys(e.display?.execution.realms ?? {}) as ExecutionRealm[];
  return (
    reopensRevoked(e) ||
    (e.status === "revoked" && realms.some((realm) => disabled.includes(fullAccessKey(realm))))
  );
}

function skipReason(e: BootstrapReviewEntry, via: ApprovalVia): string {
  switch (e.status) {
    case "missing_purposes":
      return `Republish with purposes: ${e.display?.missingPurposes.join(", ")}`;
    case "unconfirmable":
      return `unknown permission keys: ${e.display?.unknownKeys.join(", ")}`;
    case "revoked":
      return via === "cli"
        ? "its grant was revoked or retired"
        : "its grant was revoked or retired; only `capybara bootstrap approve --review-hash` restores it";
    case "unavailable":
      return e.problem ?? "the archive could not be read";
    default:
      return e.status;
  }
}
