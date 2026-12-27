import type {
  ExtensionManifest,
  LocalizedName,
  PluginExtensionSection,
  UiContribution,
  UiSlotSpec,
} from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelDeps } from "../../ctx/create-ctx.js";
import type { ExtensionDbIdentity } from "../../db/extension-db.js";
import { ApiError } from "../../errors.js";
import type { UiActionHandler, UiQueryHandler, UiRender } from "../../ui/registry.js";
import type { AdmissionGrant, ApprovalDecision, PendingExtension } from "../admission.js";
import type { InstallWarmPermit } from "../approved-permissions.js";
import type { DesiredExtension } from "../installs.js";
import type { ExtensionInstance } from "../instance.js";
import type { IsolatedSectionGrant } from "../isolated/admission.js";
import type { IsolatedLanes, WarmLaneTarget } from "../isolated/lanes.js";
import {
  deviceReviewDetail,
  type ExtensionTier,
  type RevisionPlacement,
} from "../isolated/tier.js";
import type { readMigrationSql } from "../package.js";
import type { PackageFileDigests } from "../package-files.js";
import type { PermissionSet } from "../permission-set.js";
import type { PersonalStorageIdentity } from "../personal-storage.js";
import type { RevisionFacts } from "../revision-approvals.js";
import { type AdmissionLeaseState, revisionLeaseKey } from "../revocation-leases.js";
import type { ExtensionSource, PendingReason } from "../sources.js";

/**
 * One item of `ExtensionHost.uiContributions`: a UI contribution from the manifest whose slot
 * resolved at load (dropped ones never appear), with its registered view / action (a view's or a
 * component's; embeds have none).
 */
export interface LoadedUiContribution {
  plugin: string;
  contribution: UiContribution;
  /** The catalog slot the contribution resolved to (from `slot`). */
  slot: UiSlotSpec;
  /** For a slot with anchors: the anchor it goes after (see `resolveUiSlots`). */
  after?: string;
  render?: UiRender;
  action?: UiActionHandler;
  /** A component's `ctx.ui.query` handler. */
  query?: UiQueryHandler;
}

/** One item of `ExtensionHost.inspect`. */
export interface InspectedExtension {
  isolated?: true;
  /** Always `config`: the startup config `extensions` list. */
  source: "config";
  manifest: ExtensionManifest;
  /** Directory containing the plugin module (`migrations` resolves relative to it). */
  dir: string;
  /** Normalized permission set, see `computePermissionSet`. */
  permissions: PermissionSet;
  /** The plugin.json `displayName` of the module's plugin directory, if any. */
  displayName: LocalizedName | null;
  /**
   * The revision its grant is keyed by and what its decision reads: the archive's sha512 and
   * section (the same identity the bootstrap review grants), or a fixture's
   * (`declaredRevisionFacts`).
   */
  facts: RevisionFacts;
}

/**
 * The load entry for install records (C13 / C16): the records desired enabled, syncing to local
 * disk (returns the entry URL) and migrating under the lock. Implemented by the kernel with
 * `ExtensionInstalls` + `syncPackage` + `ensureMigrated`; the host calls it only after the
 * config-declared extensions have loaded (the package may be in object storage, so the object-store
 * extension must be ready).
 */
export interface InstalledExtensionLoader {
  tier?(d: DesiredExtension, verifyBytes: boolean): Promise<ExtensionTier>;
  desired(): Promise<DesiredExtension[]>;
  sync(d: DesiredExtension): Promise<string>;
  /**
   * The file digests of the package `sha256` names, from its bytes verified against that digest
   * (never the unpacked cache): what an isolated start of the install checks its staged tree
   * against (`PackageFileDigests`).
   */
  packageFiles(d: { name: string; sha256: string }): Promise<PackageFileDigests>;
  /**
   * Runs migrations for this package (`dir` is the absolute path of reviewed `capybara.migrations`,
   * undefined when there are none): already migrated or migrated under lock by this replica ->
   * `migrated`; another replica is migrating -> `busy` (recorded as pending / migration until
   * `plugins.migrated` or the next cycle); throws on migration error. See `ensureMigrated`.
   * `signal` aborts when the host closes (ending the migration session).
   */
  migrate(
    d: DesiredExtension,
    dir: string | undefined,
    signal: AbortSignal,
  ): Promise<"migrated" | "busy">;
}

/**
 * Reasons an install record load can fail (written into the replica status row's `reason`, with
 * `detail` containing only the error message): sync failure, package byte digest mismatch, import
 * failure, module manifest mismatch against reviewed static manifest, setup failure, or migration
 * failure.
 */
export type InstallFailureReason =
  | "sync_failed"
  | "sha_mismatch"
  | "import_failed"
  | "manifest_mismatch"
  | "setup_failed"
  | "migration_failed";

/**
 * A pending status reason: the revision's grant could not be read (plan task 1.3b). It is retried
 * at the next convergence; a serving revision keeps its tier instead.
 */
export const GRANT_UNAVAILABLE = "grant_unavailable";

/** One item of `ExtensionHost.declaredPlugins`. */
export interface DeclaredExtensionInfo {
  name: string;
  source: "config";
  version: string;
  permissions: PermissionSet;
  /** Whether the manifest declares a deployment config schema. */
  configurable: boolean;
  /** Whether the deployment config in startup config validates against the schema (true if none). */
  configValid: boolean;
  /** The plugin.json `displayName` of the module's plugin directory, if any. */
  displayName: LocalizedName | null;
  /** The extension points the manifest provides, in declared order. */
  provides: string[];
  /** Its revision as its grant is keyed and decided (`declaredRevisionFacts`). */
  facts: RevisionFacts;
}

/** The extension sources of `ExtensionHost.load`, loaded in this order (see `ExtensionSource`). */
export interface ExtensionLoadPlan {
  /** The startup config `extensions` list. */
  config?: string[];
  /** Install records loader. */
  installs?: InstalledExtensionLoader;
}

export class CutoverAuthorityError extends Error {
  constructor(
    readonly reason: "epoch_changed" | "epoch_unavailable" | "authority" | "recheck_failed",
  ) {
    super(`Cannot confirm cutover authority (${reason})`);
  }
}

/** Only the local host can diagnose a shortfall in the serving quota shared by A and B. */
export class CutoverCapacityError extends Error {
  constructor(readonly missingWarmTargets: number) {
    super("Insufficient serving lanes for overlapping revisions");
  }
}

export const CLOSED_DURING_LOAD = "plugin host closed during load";
/** Upper bound when waiting on in-progress unload/reload at shutdown before forcibly closing. */
export const CLOSE_LIFECYCLE_WAIT_MS = 2_000;
export const STARTUP_LANE_WARMUP_MS = 3_000;
// Two normal setup windows give busy lanes time to drain without pinning the old generation.
export const CUTOVER_LANE_WARMUP_MS = 120_000;
/** TTL for cached deployment-known plugin names used by the 503/404 route gate across replicas. */
export const KNOWN_NAMES_TTL_MS = 5_000;
export const ISOLATION_DIAGNOSTIC_TTL_MS = 2_000;

/** Why an object store is refused outside the isolated tier (P5.2; test fixtures excepted). */
export const IN_PROCESS_STORE_REFUSAL =
  "Object storage runs only in the isolated extension tier, never in the kernel process; configure extensionHost.isolation";
export const IN_PROCESS_STORE_FULL_ACCESS =
  "Object storage runs only in the isolated extension tier, never in the kernel process; this revision needs full access, so it cannot run";

export const competingStoreRefusal = (name: string, required: string) =>
  `${name} provides object-store@1 beside the required plugin ${required}, which alone provides object storage`;

/** `extensionHost.isolation` when configured. */
export type IsolationConfig = NonNullable<KernelConfig["extensionHost"]["isolation"]>;

export type StorageStartup = {
  signal: AbortSignal;
  preparing: boolean;
  sameGrant: (identity: string) => boolean;
};

export type StorageWarmFence = {
  epoch: string | undefined;
  live(): boolean;
  claimRecheck(): boolean;
};

export type HostAdmission = AdmissionGrant & {
  unavailable?: true;
  lease?: AdmissionLeaseState | undefined;
};

export class StagedReloadInterrupted extends Error {}

export interface IsolatedCutover {
  previous: ExtensionInstance;
  stop: AbortController;
  targets: WarmLaneTarget[];
  withdrawnOrgs: Set<string>;
  cancelled: boolean;
  candidate?: ExtensionInstance;
}

export interface PreparedReload {
  spec: InstanceSpec;
  original: InstanceSpec;
  instance: ExtensionInstance;
  cutover: IsolatedCutover | undefined;
}

/** The load parameters of one extension (`ExtensionHost.reload` runs setup again with the same ones). */
export interface InstanceSpec {
  isolated?: IsolatedSource | undefined;
  manifest: ExtensionManifest;
  entryUrl: string;
  source: ExtensionSource;
  sha256: string | null;
  config: unknown;
  configHash: string;
  permissions: PermissionSet;
}

export type IsolatedSource = {
  personalStorage?: PersonalStorageIdentity | undefined;
  root: string;
  section: PluginExtensionSection;
  /** What the install's grant admits beside the isolated server (plan task 1.3b). */
  grant?: IsolatedSectionGrant;
  digest?: string;
  /** A config-declared archive's lowercase hex sha512: the identity its revision grant has. */
  sha512?: string;
  /**
   * A config-declared archive's file digests, from its reviewed snapshot bytes (an install's are
   * read from its verified package at each isolated start, `InstalledExtensionLoader`).
   */
  files?: PackageFileDigests;
  migrationSql?: Awaited<ReturnType<typeof readMigrationSql>>;
  displayName?: LocalizedName;
  npmName?: string;
};

export interface ImportedEntry {
  isolated?: IsolatedSource & { digest: string };
  manifest: ExtensionManifest;
  dir: string;
  url: string;
}

/** The load parameters of one extension (internal to `ExtensionHost`). */
export interface Activation {
  isolated?: IsolatedSource | undefined;
  manifest: ExtensionManifest;
  source: ExtensionSource;
  optionalBootstrap?: boolean;
  sha256: string | null;
  /** Module entrypoint (`file:` URL). */
  entryUrl: string;
  migrationsDir: string | undefined;
  set: PermissionSet;
  decision: ApprovalDecision;
  /**
   * Its admission by its own grant, as last decided (a retry of a pending config-declared
   * extension decides it again, `activatePendingNow`).
   */
  grant: HostAdmission;
  /** Config-declared plugins throw on failure (failing kernel boot); installs record failed only. */
  fatal: boolean;
  /** Install records: migrate under the lock (`InstalledExtensionLoader.migrate`) instead of directly. */
  migrate?: () => Promise<"migrated" | "busy">;
  /**
   * Install records: `manifest` is the reviewed static manifest (`manifestOfSection`); only after
   * the permission gate passes is this called to import the real module and verify it matches
   * (`ManifestMismatchError` on mismatch). No plugin code executes before approval.
   */
  importModule?: () => Promise<ExtensionManifest>;
}

/**
 * Prepared load candidate for an install record (after sync and computing permissions from the
 * static manifest and migration SQL; does not import the module; cached by sha).
 */
export interface InstallCandidate {
  d: DesiredExtension;
  manifest: ExtensionManifest;
  set: PermissionSet;
  entryUrl: string;
  /** Unpacked package root directory (`package/`). */
  root: string;
  migrationsDir: string | undefined;
}

export interface WarmPlan {
  inst: ExtensionInstance;
  lanes: IsolatedLanes;
  policy: boolean;
  requested: number;
  skipped: number;
  failed: boolean;
  candidates: { target: WarmLaneTarget; tier: "recent" | "seed" | "ordinary"; load: number }[];
  allocated: WarmLaneTarget[];
}

export interface InstallStage {
  permit: InstallWarmPermit;
  configHash: string;
  previous: ExtensionInstance | undefined;
  lanes: IsolatedLanes;
  policy: boolean;
  release: (published: boolean) => void;
  instance: Promise<ExtensionInstance>;
  resume?: () => void;
  frozen?: string;
  generation: number;
  remainingMs: number;
}

export interface PredecessorState {
  attemptId: string;
  generation: number;
  deadline: number;
  publishedSha?: string;
}

export interface PlacementDraft {
  host: import("../execution-realm.js").HostIsolation;
  placements: RevisionPlacement[];
  unavailable: ReadonlyMap<string, string>;
  awaitingReview: ReadonlyMap<string, string>;
  desired: readonly DesiredExtension[];
}

export interface StageInstallInput {
  plugin: string;
  id: string;
  target_sha: string;
  review_intent: { keys: string[]; realms: Record<string, string[]> } | null;
  target_version: string;
  previous_sha: string;
  previous_generation: number;
  config_hash: string;
  section: unknown;
  remaining: number;
  drain_seconds: number;
}

export type RequiredStorageState = { name: string; sha256: string | null; mayBeNew: boolean };
export type InitialStorageState = { name: string; sha256: string | null };
export type ColdStorageState = StorageStartup & { deadline: number; rechecked: boolean };
export type IsolatedWarmCheck = (orgId?: string, startup?: StorageStartup) => Promise<boolean>;
export type ImportedManifestEntry = { sha256: string; manifest: ExtensionManifest };
export type InstallRowEntry = { version: string; sha256: string };
export type DeclaredInfoEntry = {
  source: "config";
  manifest: ExtensionManifest;
  set: PermissionSet;
  facts: RevisionFacts;
};
export type SourceEntry = { source: ExtensionSource; sha256: string | null };
export type SilentToolWarningEntry = { revision: string; names: Set<string> };
export type StartupReportEntry = { ready: () => number; report: () => void };
export type RouteIsolationTarget = Pick<DesiredExtension, "sha256" | "version">;
export type RouteIsolationCheck = { expiresAt: number; authorized: Promise<boolean> };
export type InstalledCacheEntry = { at: number; names: Promise<Set<string>> };

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The refusal of a login that is not ready (`extension.db_login_not_ready`). */
export function isLoginNotReady(error: unknown): boolean {
  return error instanceof ApiError && error.code === "extension.db_login_not_ready";
}

export function hasHostServices(source: IsolatedSource): boolean {
  return (source.section.manifest.permissions?.deviceAccess?.hostServices?.length ?? 0) > 0;
}

export function archiveKey(
  manifest: { name: string; version: string },
  source: IsolatedSource,
): string {
  if (!source.sha512)
    throw new Error(`plugin ${manifest.name}: a host service archive requires a revision sha512`);
  return revisionLeaseKey(manifest.name, { version: manifest.version, sha512: source.sha512 });
}

/** The replica status reason of a pending extension (a grant that does not serve: `approval`). */
export function pendingReasonOf(p: PendingExtension): PendingReason {
  return p.reason === "dependency" || p.reason === "conflict" ? p.reason : "approval";
}

/** The pending detail of a revision whose grant does not cover what its realms force. */
export function pendingReviewDetail(placement: RevisionPlacement): string {
  const deviceDetail = deviceReviewDetail(placement);
  if (deviceDetail) return deviceDetail;
  const uncovered = Object.entries(placement.uncovered)
    .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
    .join(", ");
  return `Its grant does not cover full access for ${uncovered}; review the revision again`;
}

/** Logs a warning for a pending extension naming the plugin, reason, and blockers or conflicts. */
export function warnPending(log: KernelDeps["log"], p: PendingExtension): void {
  if (p.reason === "conflict") {
    log.warn(
      "extension not loaded: it provides a single-provider extension point another extension already provides (disable that one and this one loads, no restart)",
      { plugin: p.plugin, version: p.version, conflicts: p.conflicts },
    );
    return;
  }
  if (p.reason === "dependency") {
    const missing = (p.blockedBy ?? []).some((b) => b.providers.length === 0);
    log.warn(
      missing
        ? "extension not loaded: an extension point it needs has no provider (e.g. permissions.storage needs an object-store@1 extension such as object-store-s3)"
        : "extension not loaded: a required extension point is only provided by extensions awaiting permission approval",
      { plugin: p.plugin, version: p.version, blockedBy: p.blockedBy },
    );
    return;
  }
  log.warn(
    "extension not loaded: its revision has no serving grant (a super admin approves its permission review in the admin console, or run `capybara extensions review`, then the `capybara extensions approve <name> --review-hash <hash>` it prints; a config-declared extension or required bootstrap plugin is approved with `capybara bootstrap review` and `capybara bootstrap approve --review-hash <hash>`; running replicas load it without a restart)",
    { plugin: p.plugin, version: p.version, status: p.status, detail: p.detail },
  );
}

/**
 * The identity of a host built without dependency injection: extension logins need the kernel's
 * sealed rows (`ConfiguredExtensionDbIdentity`), so every use fails.
 */
export const missingIdentity: ExtensionDbIdentity = {
  login() {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
  resolve: async () => {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
  candidates: async () => {
    throw new Error("An extension host needs the kernel's ConfiguredExtensionDbIdentity");
  },
};

export async function warmBatch<T>(
  items: readonly T[],
  signal: AbortSignal,
  run: (item: T) => Promise<void>,
) {
  const pending = items.values();
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (!signal.aborted) {
        const item = pending.next();
        if (item.done) return;
        await run(item.value);
      }
    }),
  );
}

/** Resolves the execution tier from a server placement mode, falling back to `fallback`. */
export function resolvePlacedTier(
  serverMode: RevisionPlacement["decision"]["server"]["mode"],
  fallback: ExtensionTier,
): ExtensionTier {
  if (serverMode === "full-access") return "trusted";
  if (serverMode === "isolated") return "isolated";
  return fallback;
}
