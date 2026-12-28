import { Inject, Injectable, Optional } from "@nestjs/common";
import { oweEffectWork } from "../catalog/effect-work.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  BROKERED_ENDPOINT_PINS,
  BROKERED_ENDPOINT_PINS_SEAM,
  type BrokeredEndpointPin,
} from "../net/private-endpoint-preflight.js";
import { ExtensionAdminOps } from "./admin-ops.js";
import type { BootstrapContext } from "./bootstrap/context.js";
import { runBootstrapStep } from "./bootstrap/run.js";
import {
  readExtraManifestTraces,
  recordedBootstrapRun,
  writeBootstrapDone,
  writeBootstrapStarted,
  writeClearRemoved,
  writeMarkBuiltin,
} from "./bootstrap/state.js";
import {
  BOOTSTRAP_LOCK_TTL,
  BOOTSTRAP_LOCK_TTL_MS,
  type BootstrapEntryResult,
  type BootstrapResult,
  type BootstrapRunOptions,
} from "./bootstrap/types.js";
import type { ExtraManifestTraces, MergedBootstrapManifest } from "./bootstrap-extra.js";
import { ExtensionInstalls } from "./installs.js";
import { ExtensionRegistry } from "./registry.js";

/**
 * The bootstrap step (package ecosystem spec §7, startup bootstrap spec): installs the plugins
 * pinned by the bootstrap manifest (`packages/kernel/bootstrap.json`). It replaced the builtin
 * extensions.
 *
 * - When the run is already done for the manifest nothing is read: no directory, no network, so a
 *   restart of an installed deployment never needs npm.
 * - Otherwise, inside the lock and before anything is written, every entry's tgz is obtained
 *   (`resolveBootstrapPackages`): a `*.tgz` file of the optional offline directory whose
 *   sha512 equals the entry's `integrity` (the file name does not matter), else the npm download
 *   of a `source: "npm"` entry (`packages.npmRegistry` / `npmToken` / `maxBytes`, verified against
 *   the pin only), or the git read of a `source: "git"` entry of the extra manifest (its tree at the
 *   pinned commit, packed with `packPackageTgz` and verified against the pin before anything reads
 *   it). A workspace entry without a matching file is `bootstrap.missing_file`, a failed download
 *   `bootstrap.download_failed` (a failed git read `bootstrap.git_read_failed`), a package that
 *   differs from the pin `bootstrap.integrity_mismatch` (all name the plugin), and then nothing is
 *   written. Downloading inside the lock means a fleet starting together downloads once.
 * - The whole run holds the Redis lock `lock:bootstrap` (`LockService`, decision R5 of the Nest
 *   kernel spec: TTL {@link BOOTSTRAP_LOCK_TTL_MS}, renewed every third of it, so a run longer than
 *   the TTL keeps it and a crashed holder's lock expires within it), taken by an unbounded wait
 *   that observes the signal: when several replicas (or `capybara bootstrap` and a starting kernel)
 *   run it together only one runs it; the others wait, then find it done. A lost lock (renewal
 *   failed until expiry) aborts the run at its next step. "Done" is a `bootstrap_runs` row for the
 *   manifest's sha256 (written with the audit `bootstrap.completed` only when every entry
 *   succeeded; otherwise the next start runs it again, which is idempotent) while the latest
 *   completed run has the same extra-manifest part (`bootstrapExtraSha256`, ruling R18): an extra
 *   manifest removed and added back runs again; another built-in manifest with the same extra part
 *   (a replica of the previous release) does not.
 * - Before its first write a run records itself as started (`bootstrap_run_started`, with the
 *   names of its extra entries; ruling R19) and completing deletes the row, so the extra-manifest
 *   mismatch check ({@link BootstrapService.extraManifestTraces}) sees an extra manifest's entries
 *   from the first pass on, also while the run is not recorded done.
 * - Two passes per start: the first runs before the extensions load (no object store yet), the
 *   second after them. A `builtin` entry (not required, but builtin in the catalog) is deferred by
 *   the first pass (`deferBuiltin`: skipped, not a failure; the run is then not recorded and the
 *   start runs the second pass), so it may ship skills and templates. A required entry is imported
 *   by the first pass and must succeed; a builtin one that fails is logged like an optional one.
 * - An optional preinstall (neither required nor builtin) may carry `scope: "all"`: its catalog
 *   item is created with that scope (on in every org, switchable) instead of `optional`. The
 *   scope is read only when the item is first imported (a new version of a live item keeps the
 *   item's scope), so a later change of `scope` in the manifest never rewrites it: the super
 *   admin owns the scope after import.
 * - Only entries new to the manifest are installed (Ruling 5): an optional entry that the last
 *   completed run already handled and that is not installed now (a super admin uninstalled
 *   it) stays uninstalled -> `kept`. A required or builtin entry is always installed (a
 *   declarative one imported again when its catalog item is gone).
 * - Per entry, by the installed state of its extension:
 *   - not installed (and new, or required): imported into the catalog (source `bootstrap`, ref
 *     `bootstrap:<name>@<version>`, like a marketplace import; a git entry is recorded as the
 *     managed marketplace `config:<marketplace>` it names, with the git location an admin import of
 *     that marketplace's `path` entry records, so later imports from it are the same source),
 *     installed and enabled -> `installed`. Its revision grant comes from the bootstrap approval.
 *   - installed from `bootstrap` at a lower version: upgraded the same way, keeping the desired state
 *     a super admin chose (a disabled optional plugin stays disabled) -> `upgraded`;
 *   - installed at a higher version, or from another source (a super admin upgraded it), or
 *     the name is config-declared (`declared`: config wins, no install record is created):
 *     untouched, never downgraded -> `kept`;
 *   - a declarative plugin (no extension): imported into the catalog only -> `imported` (`kept`
 *     when that version is already there, or when the entry is not new).
 *   Every extension entry gets `extension_installs.required` from the manifest, and a required one
 *   is enabled on the deployment.
 * - Package bytes are content-addressed: when the very same tgz was ingested before with another
 *   source (e.g. imported from a marketplace), its `extension_packages` row keeps that source and
 *   so does the install record, which is then not a bootstrap install and never upgraded by a
 *   later manifest (`kept`, like a plugin the admin installed).
 * - An install record still `required` whose entry left the manifest is not uninstalled; it only
 *   loses `required` -> `required_cleared`.
 * A failed entry does not stop the others; the run then throws `BootstrapFailedError` naming
 * them. The packages are kept in PG (`blob_store = 'pg'`), so installing an extension never needs
 * the object store (object-store-s3 is itself a bootstrap plugin) and the directory and npm are
 * never needed again. A plugin's icons and setup guide files are kept in PG too (`catalog_files`),
 * so they never need it either; its skills, connector templates and agent templates do (an entry
 * shipping them fails while no object store runs; an optional one is retried after the extensions
 * loaded, and a plugin that must be builtin and ships them is a `builtin` entry, which only the
 * pass after the extensions load imports).
 */

export {
  BOOTSTRAP_LOCK_KEY,
  BOOTSTRAP_LOCK_TTL,
  BOOTSTRAP_LOCK_TTL_MS,
  type BootstrapEntryResult,
  BootstrapFailedError,
  type BootstrapFailure,
  type BootstrapImports,
  type BootstrapLeftDisabled,
  type BootstrapResult,
  type BootstrapRunOptions,
  type BootstrapUpdater,
  BootstrapUpgradeHeldError,
  PLATFORM_URL_CHECK_MS,
} from "./bootstrap/types.js";

@Injectable()
export class BootstrapService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    /**
     * Config-declared extension names (an entry of the same name is kept, config wins, and no
     * install record is created): the start sequence records them before the bootstrap step, the
     * CLI from its inspection.
     */
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelConfigService) private readonly configService: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The lock's lifetime without renewal. */
    @Optional()
    @Inject(BOOTSTRAP_LOCK_TTL)
    private readonly lockTtlMs: number = BOOTSTRAP_LOCK_TTL_MS,
    /** Tests only: the brokered pins the private endpoint preflight checks. */
    @Optional()
    @Inject(BROKERED_ENDPOINT_PINS_SEAM)
    private readonly brokeredPins: readonly BrokeredEndpointPin[] = BROKERED_ENDPOINT_PINS,
  ) {}

  private context(): BootstrapContext {
    const self = this;
    return {
      get db() {
        return self.kdb.db;
      },
      locks: this.locks,
      installs: this.installs,
      ops: this.ops,
      outbox: this.outbox,
      registry: this.registry,
      log: this.log,
      lockTtlMs: this.lockTtlMs,
      brokeredPins: this.brokeredPins,
      config: () => this.configService.get(),
      extraManifestTraces: () => this.extraManifestTraces(),
      recordStarted: (manifestSha256, extraPlugins) =>
        this.recordStarted(manifestSha256, extraPlugins),
      recordDone: (manifestSha256, extraSha256, results) =>
        this.recordDone(manifestSha256, extraSha256, results),
      markBuiltin: (name, builtin) => this.markBuiltin(name, builtin),
      demoted: (itemIds) => this.demoted(itemIds),
      clearRemoved: (manifest) => this.clearRemoved(manifest),
    };
  }

  /**
   * Whether the bootstrap step is done for this manifest: a completed run of its sha256 while the
   * latest completed run has the same extra-manifest part (ruling R18).
   */
  async isDone(manifest: MergedBootstrapManifest): Promise<boolean> {
    return (await recordedBootstrapRun(this.context(), manifest)) !== undefined;
  }

  /**
   * What an extra manifest left ({@link ExtraManifestTraces}): the config-managed marketplaces
   * (`managed = 'config'`) and the entries the last completed run flagged `extra`. A process
   * without an extra manifest that finds any is configured differently from the ones that wrote
   * them (rulings R14, R17). An entry a built-in manifest dropped is never flagged, so it is no
   * trace.
   */
  async extraManifestTraces(): Promise<ExtraManifestTraces> {
    return readExtraManifestTraces(this.context());
  }

  /**
   * Runs the bootstrap step (see the file header); when it is already done for this manifest
   * (also when another replica finished it while this one waited for the lock) returns the
   * recorded result without doing anything. `carry`: the results of an earlier, failed run in the
   * same start (`BootstrapFailedError.results`); an entry it installed, upgraded or imported
   * keeps that action instead of `kept` in this run's record. A manifest without an extra manifest
   * while an extra manifest left traces ({@link extraManifestTraces}) throws
   * `BootstrapExtraMismatchError`, checked under the lock before anything is obtained or
   * written (ruling R16): the caller's own check may have run before another replica's sync
   * committed. Every result of an entry from the extra manifest is flagged `extra` (R17).
   */
  async run(o: BootstrapRunOptions): Promise<BootstrapResult> {
    return runBootstrapStep(this.context(), o);
  }

  /** The run has started writing: the `bootstrap_run_started` row names its extra entries. */
  @Transactional()
  private async recordStarted(manifestSha256: string, extraPlugins: string[]): Promise<void> {
    await writeBootstrapStarted(this.context(), manifestSha256, extraPlugins);
  }

  /**
   * The `bootstrap_runs` row (again with the current time and results when the manifest ran before:
   * it is then the latest completed run, R18), the `bootstrap.completed` audit and the end of the
   * started run, in one transaction.
   */
  @Transactional()
  private async recordDone(
    manifestSha256: string,
    extraSha256: string | null,
    results: BootstrapEntryResult[],
  ): Promise<void> {
    await writeBootstrapDone(this.context(), manifestSha256, extraSha256, results);
  }

  /**
   * The catalog item of a bootstrap entry follows `required` / `builtin`, owing a scope sync on
   * demotion in the same transaction.
   */
  @Transactional()
  private async markBuiltin(name: string, builtin: boolean): Promise<void> {
    await writeMarkBuiltin(this.context(), name, builtin);
  }

  /**
   * Owes the scope sync of catalog items that just stopped being builtin, in the transaction in
   * context. A builtin item's extension was enabled in every org without an org row and the sync
   * left the item alone; without this sync the orgs its scope (`all`) wants it on in would lose it.
   */
  @Transactional({ propagation: "mandatory" })
  private async demoted(itemIds: string[]): Promise<void> {
    await oweEffectWork(this.outbox, this.kdb.db, { itemIds });
  }

  /**
   * Install records still `required` whose entry left the manifest lose `required`; the catalog
   * items of entries that left lose `builtin` and owe their scope sync ({@link demoted}).
   */
  @Transactional()
  private async clearRemoved(manifest: MergedBootstrapManifest): Promise<BootstrapEntryResult[]> {
    return writeClearRemoved(this.context(), manifest);
  }
}
