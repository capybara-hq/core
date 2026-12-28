import semver from "semver";
import { CONFIG_MARKETPLACE_PREFIX } from "../../catalog/marketplaces.service.js";
import type { PluginImport } from "../../catalog/plugin-import.js";
import type { PlatformPluginUpdater } from "../../catalog/plugin-upgrade.js";
import type { MergedBootstrapManifest } from "../bootstrap-extra.js";
import type { IncompatibleExtensionPoint } from "../incompatible-extension-point.js";
import type { SingleProviderNote } from "../single-provider.js";

/** Why a bootstrap entry was installed (or kept) disabled instead of enabled. */
export type BootstrapLeftDisabled =
  | IncompatibleExtensionPoint
  | SingleProviderNote
  | { code: "extension.admission_refused"; message: string };

/** What the bootstrap step did with one entry (or one install record that left the manifest). */
export interface BootstrapEntryResult {
  name: string;
  action: "refused" | "installed" | "upgraded" | "kept" | "imported" | "required_cleared";
  /** The version installed / imported now, or the version kept. */
  version: string;
  /**
   * An entry installed (or kept) disabled: either another enabled extension holds a
   * single-provider extension point it provides (for optional entries; required entries fail
   * instead), or trust admission refused enabling it (leaving the start gate to decide).
   */
  leftDisabled?: BootstrapLeftDisabled;
  /**
   * The entry came from the extra manifest (absent otherwise, and in rows written before this
   * flag): a later process without an extra manifest that finds it in the last run refuses to run
   * (ruling R17).
   */
  extra?: true;
}

export interface BootstrapResult {
  /** sha256 (hex) of the manifest (`bootstrapManifestSha256`). */
  manifestSha256: string;
  results: BootstrapEntryResult[];
}

/** One entry the bootstrap step could not complete. */
export interface BootstrapFailure {
  name: string;
  required: boolean;
  code: string;
  message: string;
  /**
   * The entry's upgrade was held ({@link BootstrapUpgradeHeldError}): the serving revision keeps
   * serving, so it never stops a start, but the run is not done and `capybara bootstrap` fails.
   */
  held?: true;
}

/**
 * Why the bootstrap step does not move a serving install to its new pin: the serving revision has
 * a live grant and the pinned one has none. Moving it would leave the plugin without a revision
 * any replica may run until someone approves the pin, so the install stays where it is and the run
 * is not recorded done; once the batch is approved, the next bootstrap or start moves it.
 */
export class BootstrapUpgradeHeldError extends Error {
  readonly code = "bootstrap.upgrade_awaiting_approval";

  constructor(
    readonly plugin: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(
      `${plugin} stays on ${from}: its pinned ${to} has no grant yet, and moving the install would stop the revision that serves now. Approve the batch first (capybara bootstrap review, then capybara bootstrap approve --review-hash <hash>, or add the hash to bootstrap.approvedReviews), then run capybara bootstrap again`,
    );
    this.name = "BootstrapUpgradeHeldError";
  }
}

/**
 * Some entries failed or were deferred (the others were done); the run is not recorded as done.
 */
export class BootstrapFailedError extends Error {
  /**
   * @param results what the entries that did not fail did (pass them as `carry` to a later run in
   * the same start, so its record keeps `installed` instead of `kept`).
   * @param deferred the builtin entries a first pass skipped (`deferBuiltin`): not failures, the
   * later pass of the same start imports them.
   * @param packages the packages this run obtained, by entry name (pass them as `packages` to the
   * later pass of the same start, so nothing is downloaded twice).
   */
  constructor(
    readonly failures: BootstrapFailure[],
    readonly results: BootstrapEntryResult[] = [],
    readonly deferred: string[] = [],
    readonly packages: ReadonlyMap<string, Uint8Array> = new Map(),
  ) {
    super(
      failures.length > 0
        ? `bootstrap failed for ${failures.map((f) => `${f.name}${f.required ? " (required)" : ""}: ${f.message}`).join("; ")}`
        : `bootstrap deferred the builtin plugins ${deferred.join(", ")} to the pass after the extensions load`,
    );
    this.name = "BootstrapFailedError";
  }

  /**
   * A required entry failed: the kernel must not serve without it. A held upgrade is no such
   * failure: its serving revision keeps serving.
   */
  get requiredFailed(): boolean {
    return this.failures.some((f) => f.required && f.held !== true);
  }

  /** Entries whose upgrade waits for the batch's approval ({@link BootstrapUpgradeHeldError}). */
  get held(): BootstrapFailure[] {
    return this.failures.filter((f) => f.held === true);
  }
}

/** The managed marketplace's id of an extra-manifest marketplace (the row the kernel start creates). */
export const managedMarketplaceId = (name: string): string => `${CONFIG_MARKETPLACE_PREFIX}${name}`;

/** The lock around a whole run (`lock:bootstrap`). */
export const BOOTSTRAP_LOCK_KEY = "bootstrap";
/** How long the start's platform URL check may take (DNS lookups) before it is skipped. */
export const PLATFORM_URL_CHECK_MS = 10_000;
/** Its lifetime without renewal; a run keeps it by renewal, a crashed holder's expires. */
export const BOOTSTRAP_LOCK_TTL_MS = 120_000;
/** Optional provider: the lock's lifetime (ms) instead of {@link BOOTSTRAP_LOCK_TTL_MS} (tests shorten it). */
export const BOOTSTRAP_LOCK_TTL = Symbol("BOOTSTRAP_LOCK_TTL");
/** The pause between attempts while another holder runs the step. */
export const LOCK_RETRY_MS = 500;

/** What a run imports a declarative entry or an entry's catalog version with. */
export type BootstrapImports = Pick<PluginImport, "prepare" | "prepareGit" | "confirmBootstrap">;

/**
 * What a run moves the platform to a raised pin with, with or without an extension (the
 * platform plugin update, acting as the kernel).
 */
export type BootstrapUpdater = Pick<PlatformPluginUpdater, "preview" | "updateBootstrap">;

export interface BootstrapRunOptions {
  manifest: MergedBootstrapManifest;
  /** The offline directory (see `resolveBootstrapPackages`); omitted: npm only. */
  dir?: string;
  signal?: AbortSignal;
  carry?: readonly BootstrapEntryResult[];
  /**
   * The first pass of a start (before the extensions load, so no object store): builtin entries
   * are skipped, and the run throws {@link BootstrapFailedError} with them as `deferred` instead
   * of being recorded as done.
   */
  deferBuiltin?: boolean;
  /**
   * Packages an earlier pass of the same start obtained ({@link BootstrapFailedError.packages});
   * one whose sha512 still equals its entry's pin is used instead of obtaining it again.
   */
  packages?: ReadonlyMap<string, Uint8Array>;
  /** The plugin import a declarative entry (or an entry's catalog version) goes through. */
  imports: BootstrapImports;
  /** The platform update a raised pin goes through (after the extension step, if any). */
  updater: BootstrapUpdater;
}

/** A git entry's import: its files (unpacked from the verified pack) and where they came from. */
export interface GitEntryImport {
  files: Map<string, Uint8Array>;
  /** Publisher of a skills-only tree (the repo owner, as an admin import names it). */
  publisher: string;
}

export interface ResolvedEntryPlugin {
  name: string;
  version: string;
  extension: boolean;
  provides?: readonly string[];
}

export interface PlatformVersionInfo {
  itemId: string;
  version: string;
  source: string | null;
  disabled: boolean;
}

/** A `kept` result whose entry an earlier pass of the same start installed / upgraded / imported. */
export function carried(
  r: BootstrapEntryResult,
  carry: readonly BootstrapEntryResult[] | undefined,
): BootstrapEntryResult {
  if (r.action !== "kept") return r;
  const before = carry?.find((c) => c.name === r.name && c.version === r.version);
  return before !== undefined && before.action !== "kept" && before.action !== "required_cleared"
    ? before
    : r;
}

/** `installed` is below `pinned` (a version that is not semver is never upgraded). */
export const isLower = (installed: string, pinned: string): boolean =>
  semver.valid(installed) !== null && semver.valid(pinned) !== null && semver.lt(installed, pinned);

/**
 * A platform version the bootstrap raises to the pin: one the bootstrap put there, below the pin
 * (one the super admin moved to, from another source or at a higher version, stays).
 */
export const raisable = (
  live: { source: string | null; version: string },
  pinned: string,
): boolean => live.source === "bootstrap" && isLower(live.version, pinned);
