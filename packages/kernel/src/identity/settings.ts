import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  type PlatformAttributionPatch,
  type PlatformAttributionStored,
  readStoredPlatformAttribution,
} from "../attribution/platform-attribution.js";
import {
  type DevicesDefaultProviderPatch,
  readPlatformDefaultProvider,
} from "../devices/default-provider-setting.js";
import { ApiError } from "../errors.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { platformRetentionRow } from "../retention/policy.js";
import { readDeviceSandboxSettingsView } from "../sandbox/device-sandbox-settings.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { readExternalSharing, readShareMaxExpiry } from "../shares/settings.js";
import {
  buildAttributionView,
  checkAttributionSetting,
  checkDefaultProviderSetting,
  checkDeviceSandboxLocked,
  checkSharingSettings,
  type SettingsChecksDeps,
} from "./settings/checks.js";
import { readAllDeploymentSettings, readPromptSuggestions } from "./settings/readers.js";
import {
  DEPLOYMENT_SETTINGS_PATCH,
  type DeploymentSettings,
  type DeploymentSettingsPatch,
  type DeploymentSettingsView,
} from "./settings/schemas.js";
import {
  executeBootstrapUiTheme,
  executeSettingsWrite,
  type SettingsWriteDeps,
} from "./settings/write.js";
import { SuperAdminLock } from "./super-admin.js";

export {
  assertCustomAllowed,
  readClientExtensions,
  readOrgMarketplaceBrowse,
  readPlatformCompactionSettings,
  readPlatformLoopSettings,
  readPlatformPromptCacheSettings,
  readPromptSuggestions,
  readSandboxLimitOverride,
  readSubagentLimitOverride,
  readUiArrangement,
  readUiTheme,
} from "./settings/readers.js";
export {
  CLIENT_DISABLED_MAX,
  CLIENT_EXTENSIONS_SETTING,
  type ClientExtensionsKillSwitch,
  ClientExtensionsSetting,
  COMPACTION_SETTINGS,
  COMPACTION_SETTINGS_PARTIAL,
  COMPACTION_SETTINGS_PATCH,
  type CompactionSettings,
  type CompactionSettingsPatch,
  clientExtensionsDefault,
  DEPLOYMENT_SETTINGS,
  DEPLOYMENT_SETTINGS_PATCH,
  type DeploymentSettings,
  type DeploymentSettingsPatch,
  type DeploymentSettingsView,
  effectiveCompactionSettings,
  effectivePromptCacheSettings,
  LOOP_SETTINGS,
  LOOP_SETTINGS_PARTIAL,
  LOOP_SETTINGS_PATCH,
  type LoopSettings,
  PROMPT_CACHE_SETTINGS,
  PROMPT_CACHE_SETTINGS_PARTIAL,
  PROMPT_CACHE_SETTINGS_PATCH,
  PROMPT_SUGGESTIONS_SETTING,
  type PromptCacheSettings,
  parseClientExtensions,
  SANDBOX_CPU_RANGE,
  SANDBOX_LIMIT_OVERRIDE,
  SANDBOX_MEMORY_MB_RANGE,
  type SandboxLimitOverride,
  SUBAGENT_LIMIT_OVERRIDE,
  type SubagentLimitOverride,
  UI_THEME_SETTING,
  type UiTheme,
  UiThemeSetting,
} from "./settings/schemas.js";

/** Deployment settings: one row per key, defaults for missing keys. */
@Injectable()
export class SettingsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
    @Optional() @Inject(CacheService) private readonly budgetCache?: CacheService,
  ) {}

  private checksDeps(): SettingsChecksDeps {
    return {
      db: this.db,
      log: this.log,
      config: this.config,
      publication: this.publication,
    };
  }

  private writeDeps(): SettingsWriteDeps {
    return {
      ...this.checksDeps(),
      adminLock: this.adminLock,
      ceilings: this.ceilings,
      budgetCache: this.budgetCache,
    };
  }

  /** The settings with the platform's device sandbox settings and attribution defaults in effect. */
  async view(): Promise<DeploymentSettingsView> {
    return withOrderedLocks(
      () => this.ceilings.lockPlatformRead(),
      () => this.viewLocked(),
    );
  }

  @Transactional()
  private async viewLocked(): Promise<DeploymentSettingsView> {
    await this.ceilings.lockPlatformRead();
    await this.publication.assertCurrent();
    const [
      settings,
      deviceSandbox,
      attribution,
      externalSharing,
      shareMaxExpiryDays,
      promptSuggestions,
      devicesDefaultProvider,
    ] = await Promise.all([
      this.get(),
      readDeviceSandboxSettingsView(this.db.db, this.config, this.log),
      readStoredPlatformAttribution(this.db.db, this.log),
      readExternalSharing(this.db.db, this.config, this.log),
      readShareMaxExpiry(this.db.db, this.config, this.log),
      readPromptSuggestions(this.db.db, this.log),
      readPlatformDefaultProvider(this.config, this.db.db, this.log),
    ]);
    return {
      ...settings,
      devicesNetwork: deviceSandbox.network,
      devicesAllowedProfiles: deviceSandbox.allowedProfiles,
      devicesDefaultProvider,
      attribution: buildAttributionView(this.config, attribution),
      externalSharing,
      shareMaxExpiryDays,
      promptSuggestions,
    };
  }

  /** Preview under shared authority. The writer repeats this check under exclusive authority. */
  async checkDeviceSandbox(patch: DeploymentSettingsPatch, opts: { onlyNarrows?: boolean } = {}) {
    return withOrderedLocks(
      () => this.ceilings.lockPlatformRead(),
      () => this.previewLocked(patch, opts),
    );
  }

  @Transactional()
  private async previewLocked(patch: DeploymentSettingsPatch, opts: { onlyNarrows?: boolean }) {
    await this.ceilings.lockPlatformRead();
    return checkDeviceSandboxLocked(this.checksDeps(), patch, opts);
  }

  /**
   * The refusals of an `externalSharing` / `shareMaxExpiryDays` / `htmlRenderCdnAllowlist` change:
   * a field set in the startup config (`deployment.setting_readonly`) and, with `onlyNarrows` (an
   * API token, the Platform tool), any widening: allowing external sharing where it is denied
   * (`deployment.external_sharing_not_allowed`; clearing it goes back to deny, a narrowing), an
   * expiry maximum above the effective one (null counts as the default, 30) or an allowlist origin
   * the effective list does not hold (`deployment.sharing_widen_not_allowed`). Only a person widens.
   */
  async checkSharing(
    patch: Pick<
      DeploymentSettingsPatch,
      "externalSharing" | "shareMaxExpiryDays" | "htmlRenderCdnAllowlist"
    >,
    opts: { onlyNarrows?: boolean } = {},
  ): Promise<void> {
    return checkSharingSettings(this.checksDeps(), patch, opts);
  }

  /** Refuses a `devicesDefaultProvider` change while the startup config sets it. */
  checkDefaultProvider(_patch: DevicesDefaultProviderPatch): void {
    checkDefaultProviderSetting(this.config, _patch);
  }

  /**
   * The refusals of an `attribution` change against the stored choice: a field set in the startup
   * config (`deployment.setting_readonly`). Returns the next stored choice.
   */
  async checkAttribution(patch: PlatformAttributionPatch): Promise<PlatformAttributionStored> {
    return checkAttributionSetting(this.checksDeps(), patch);
  }

  /**
   * Reads every setting, in the context's transaction when there is one (a caller holding a
   * transaction connection does not take a second one from the pool). Each key is validated on
   * its own: an invalid stored value falls back to the default with a warning naming the key, the
   * valid keys apply; unknown keys (written by a newer version) are ignored.
   */
  async get(): Promise<DeploymentSettings> {
    return readAllDeploymentSettings(this.db.db, this.log);
  }

  /**
   * Updates settings under the super admin lock, re-checking the actor (else `forbidden`).
   * Tokens and Platform may only narrow network access and allowed profiles.
   * `externalSharing` may only turn external sharing off, `shareMaxExpiryDays` may only decrease and
   * `htmlRenderCdnAllowlist` may only shrink. Only a web session may choose pin-only publisher proof.
   */
  async update(
    patch: DeploymentSettingsPatch,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
    opts: { onlyNarrows?: boolean } = {},
  ): Promise<DeploymentSettingsView> {
    const check = DEPLOYMENT_SETTINGS_PATCH.safeParse(patch);
    if (!check.success) {
      throw new ApiError(
        "validation_failed",
        "Invalid deployment settings",
        check.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    }
    const valid = check.data;
    // Acquire super admin and platform authority before the run fence takes conversation rows.
    // Every response reads policy. Only a network or profile edit needs exclusive authority.
    return withOrderedLocks(
      () => this.lockFor(valid, actorAccountId),
      () =>
        this.write(valid, actorAccountId, actorTokenId, auditDetail, {
          onlyNarrows: actorTokenId !== undefined || opts.onlyNarrows === true,
        }),
    );
  }

  /**
   * The extra bootstrap manifest's default theme (bootstrap extra manifest spec §7), a system write
   * with no actor: sets `uiTheme` to `themeId` only while it is still the migration seed (`{ id:
   * null }` that nobody saved, `updated_by` null), so a restart or a second replica keeps it and a
   * super admin's choice (an explicit built-in theme too) is never reset. The locks are taken in
   * the order of {@link write}: the super admin lock, the theme's rows FOR SHARE, the `uiTheme` row
   * FOR UPDATE; then the eligibility check (400 `theme.not_available`). Audited
   * `deployment.settings.updated` with no actor account and `source: "bootstrap"`.
   */
  @Transactional()
  async applyBootstrapUiTheme(themeId: string): Promise<"applied" | "kept"> {
    return executeBootstrapUiTheme({ db: this.db, adminLock: this.adminLock }, themeId);
  }

  @Transactional({ propagation: "mandatory" })
  private async lockFor(patch: DeploymentSettingsPatch, actorAccountId: string): Promise<void> {
    await this.adminLock.lockAndAuthorize(actorAccountId);
    if (patch.devicesNetwork !== undefined || patch.devicesAllowedProfiles !== undefined)
      await this.ceilings.lock({}, "platform");
    else await this.ceilings.lockPlatformRead();
    if (patch.retention !== undefined) await platformRetentionRow(this.db.db, "update");
  }

  @Transactional()
  private async write(
    patch: DeploymentSettingsPatch,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    opts: { onlyNarrows?: boolean },
  ): Promise<DeploymentSettingsView> {
    // Held since the prelude (`lockFor`); naming them again re-checks the actor.
    await this.lockFor(patch, actorAccountId);
    await executeSettingsWrite(
      this.writeDeps(),
      patch,
      actorAccountId,
      actorTokenId,
      auditDetail,
      opts,
    );
    return this.viewLocked();
  }
}
