import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { readPlatformAttribution } from "../attribution/platform-attribution.js";
import { authorizeAcceptance, setsAutomaticDefault } from "../automations/computer-policy.js";
import type { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { ApiError } from "../errors.js";
import { blobUnreferenced } from "../files/blob-references.js";
import { audit } from "../identity/audit.js";
import {
  readPlatformCompactionSettings,
  readPlatformLoopSettings,
  readPlatformPromptCacheSettings,
  readPromptSuggestions,
  readSandboxLimitOverride,
  type SandboxLimitOverride,
} from "../identity/settings.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { readSettledModelUsage } from "../models/budget-counters.js";
import {
  orgModelBudgetCacheKey,
  readPlatformModelBudgets,
  resolveModelBudgets,
} from "../models/budget-policy.js";
import {
  confirmRetentionChange,
  mergeOrgRetention,
  OFF_RETENTION,
  type OrgRetention,
  platformRetentionRow,
  readOrgRetention,
  readPlatformRetention,
  resolveRetention,
} from "../retention/policy.js";
import {
  type DeviceSandboxSettingsView,
  effectiveAllowedProfiles,
  readDeviceSandboxSettingsView,
} from "../sandbox/device-sandbox-settings.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { resolvePublicNetwork } from "../sandbox/public-network.js";
import { readExternalSharing, readShareMaxExpiry } from "../shares/settings.js";
import { assertThemeOnIn } from "../themes/theme-state.js";
import { OrgLock, OrgLockModule } from "./org-lock.js";
import { can, type OrgRole } from "./roles.js";
import { applySettingsPatch, buildWrittenSettings } from "./settings-service/merge.js";
import {
  effectivePromptSuggestions,
  invalidStoredDeviceNetwork,
  invalidStoredExternalSharing,
  invalidStoredPromptSuggestions,
  type OrgSandboxLimits,
  type OrgSecurityCeilingsPatch,
  type OrgSettings,
  type OrgSettingsDeployment,
  type OrgSettingsPatch,
  type OrgSettingsResponse,
  type OrgSettingsView,
  parseOrgSettings,
  readStoredOrgSettings,
  sameSettings,
  writableSettings,
} from "./settings-service/schemas.js";
import {
  checkNavigationPrimaryLimit,
  checkNetwork,
  checkOtherRestrictions,
  externalSharingNotAllowed,
} from "./settings-service/validation.js";

export {
  AutomationsPatchSchema,
  type AutomationsSettings,
  AutomationsSettingsSchema,
  DEFAULT_ORG_THEME,
  type DeviceNetworkSetting,
  DeviceNetworkSettingSchema,
  effectivePromptSuggestions,
  effectiveSandboxLimits,
  effectiveWakeOnBackgroundTask,
  GIT_GATEWAY_INVALID,
  type GitGatewaySetting,
  GitGatewaySettingSchema,
  invalidDeviceNetwork,
  invalidStoredDeviceNetwork,
  invalidStoredExternalSharing,
  invalidStoredPromptSuggestions,
  membersConnectChannels,
  NAV_PRIMARY_MAX,
  type NavigationSetting,
  NavigationSettingSchema,
  ORG_SANDBOX_ALLOW_HOSTS_MAX,
  type OrgEffectiveNetwork,
  type OrgSandboxLimits,
  type OrgSecurityCeilingsPatch,
  OrgSecurityCeilingsPatchSchema,
  type OrgSettings,
  type OrgSettingsDeployment,
  type OrgSettingsPatch,
  OrgSettingsPatchSchema,
  type OrgSettingsResponse,
  OrgSettingsSchema,
  type OrgSettingsView,
  type OrgThemeSetting,
  OrgThemeSettingSchema,
  parseOrgSettings,
  readOrgSettings,
  readStoredOrgSettings,
} from "./settings-service/schemas.js";

/** Org settings: read and update (an update needs `org.update`, re-checks the role under the lock and is audited). */
@Injectable()
export class OrgSettingsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
    @Optional() @Inject(KERNEL_LOGGER) private readonly log?: KernelLogger,
    /**
     * Finds {@link DeviceProviderSelection} (`deviceDefaultProvider` is checked against the
     * providers on in the org) at the time of use: the extensions module cannot be imported here
     * without a module cycle.
     */
    @Optional()
    @Inject(ModuleRef)
    private readonly modules?: {
      get(
        token: typeof DeviceProviderSelection,
        opts: { strict: false },
      ): Pick<DeviceProviderSelection, "provisioningFor">;
    },
    @Optional() @Inject(CacheService) private readonly budgetCache?: CacheService,
  ) {}

  /** Parses stored settings and warns when malformed network or capability fields narrow. */
  private parseStored(orgId: string, raw: unknown): OrgSettings {
    if (invalidStoredExternalSharing(raw)) {
      this.log?.warn("org settings: stored externalSharing is invalid; it reads as off", { orgId });
    }
    if (invalidStoredPromptSuggestions(raw)) {
      this.log?.warn("org settings: stored promptSuggestions is invalid; it reads as off", {
        orgId,
      });
    }
    if (invalidStoredDeviceNetwork(raw)) {
      this.log?.warn(
        "org settings: stored deviceNetwork is invalid; it reads as an empty allowlist",
        {
          orgId,
        },
      );
    }
    return parseOrgSettings(raw);
  }

  /** The deployment defaults (what "follow the platform" means on the settings page). */
  async deployment(): Promise<OrgSettingsDeployment> {
    const [
      deviceSandbox,
      attribution,
      compaction,
      promptCache,
      loopDetection,
      externalSharing,
      shareMaxExpiry,
      promptSuggestions,
      modelBudgets,
      retention,
    ] = await Promise.all([
      readDeviceSandboxSettingsView(this.db.db, this.config, this.log),
      readPlatformAttribution(this.db.db, this.config, this.log),
      readPlatformCompactionSettings(this.db.db),
      readPlatformPromptCacheSettings(this.db.db),
      readPlatformLoopSettings(this.db.db),
      readExternalSharing(this.db.db, this.config, this.log),
      readShareMaxExpiry(this.db.db, this.config, this.log),
      readPromptSuggestions(this.db.db, this.log),
      readPlatformModelBudgets(this.db.db),
      readPlatformRetention(this.db.db),
    ]);
    return {
      allowedProfiles: deviceSandbox.allowedProfiles,
      deviceNetwork: deviceSandbox.network,
      attribution,
      modelBudgets,
      retention: resolveRetention(retention),
      memberRunConcurrency: this.config.get().runtime.memberRunConcurrency,
      publicUrl: this.config.get().http.publicUrl !== undefined,
      compaction,
      promptCache,
      loopDetection,
      externalSharing,
      shareMaxExpiryDays: shareMaxExpiry.value,
      promptSuggestions,
    };
  }

  async securityCeilings(orgId: string) {
    return withOrderedLocks(
      () => this.authority.acquire({ orgId }, { kind: "admit" }),
      () => this.securityCeilingsLocked(orgId),
    );
  }

  @Transactional()
  private async securityCeilingsLocked(orgId: string) {
    await this.publication.assertCurrent();
    const [settings, platform] = await Promise.all([
      this.get(orgId),
      readDeviceSandboxSettingsView(this.db.db, this.config, this.log),
    ]);
    return {
      allowedProfiles: {
        configured: settings.allowedProfiles ?? null,
        platform: platform.allowedProfiles.value,
        effective: effectiveAllowedProfiles(
          platform.allowedProfiles.value,
          settings.allowedProfiles,
        ),
        source: platform.allowedProfiles.source,
      },
    };
  }

  @Transactional({ propagation: "mandatory" })
  async updateSecurityCeilingsLocked(
    orgId: string,
    patch: OrgSecurityCeilingsPatch,
    actor: string,
    token: string | undefined,
    onlyNarrows: boolean,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (patch.allowedProfiles === undefined) return;
    const before = await this.securityCeilingsLocked(orgId);
    const nextProfiles = patch.allowedProfiles ?? before.allowedProfiles.platform;
    if (
      patch.allowedProfiles?.some((profile) => !before.allowedProfiles.platform.includes(profile))
    ) {
      throw new ApiError(
        "org.security_ceiling_not_allowed",
        "The organization security settings exceed the platform ceiling",
      );
    }
    if (
      onlyNarrows &&
      nextProfiles.some((profile) => !before.allowedProfiles.effective.includes(profile))
    ) {
      throw new ApiError(
        "org.security_widening_not_allowed",
        "Open /settings/security on the web to widen the organization security settings",
      );
    }
    await this.updateIn(
      orgId,
      { allowedProfiles: patch.allowedProfiles },
      actor,
      token,
      auditDetail,
      undefined,
    );
    await this.ceilings.reconcileAllowedProfilesLocked(
      { orgId },
      "org",
      before.allowedProfiles.effective,
      nextProfiles,
    );
  }

  /** Whether prompt suggestions run for the org now: one read of the platform and of the org. */
  async promptSuggestionsEnabled(orgId: string): Promise<boolean> {
    const [platform, row] = await Promise.all([
      readPromptSuggestions(this.db.db, this.log),
      this.db
        .selectFrom("orgs")
        .select("settings")
        .where("id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst(),
    ]);
    if (!row) return false;
    return effectivePromptSuggestions(platform, parseOrgSettings(row.settings).promptSuggestions);
  }

  /** Effective sandbox cpu / memory for the org (read-only; overridden by super admin in deployment settings). */
  async sandboxLimits(orgId: string): Promise<OrgSandboxLimits> {
    const lim = this.config.get().sandbox.limits;
    const override: SandboxLimitOverride | undefined = await readSandboxLimitOverride(
      this.db.db,
      orgId,
    );
    return {
      cpu: override?.cpu ?? lim.cpu,
      memoryMb: override?.memoryMb ?? lim.memoryMb,
      source: override === undefined ? "deployment" : "override",
    };
  }

  effectiveRetention(orgId: string): Promise<OrgRetention> {
    return readOrgRetention(this.db.db, orgId);
  }

  async view(orgId: string, role: OrgRole | null): Promise<OrgSettingsResponse> {
    return withOrderedLocks(
      () => this.authority.acquire({ orgId }, { kind: "admit" }),
      () => this.viewLocked(orgId, role),
    );
  }

  @Transactional()
  private async viewLocked(orgId: string, role: OrgRole | null): Promise<OrgSettingsResponse> {
    await this.publication.assertCurrent();
    const settings = await this.get(orgId);
    const deployment = await this.deployment();
    const effective = resolvePublicNetwork(deployment.deviceNetwork, settings.deviceNetwork);
    return {
      settings,
      deployment,
      effectiveRetention: resolveRetention(deployment.retention, settings.retention),
      effectiveModelBudgets: resolveModelBudgets(deployment.modelBudgets, settings),
      effectiveNetwork: { mode: effective.mode, hosts: [...effective.hosts] },
      sandboxLimits: await this.sandboxLimits(orgId),
      ...(role !== null && can(role, "org.update")
        ? {
            fileLibraryBytes: await this.fileLibraryBytes(orgId),
            modelBudgetUsage: await readSettledModelUsage(this.db.db, orgId, null, new Date()),
          }
        : {}),
    };
  }

  private async fileLibraryBytes(orgId: string): Promise<number> {
    const row = await this.db.db
      .selectFrom("blobs")
      .select(({ fn }) => fn.sum<string | null>("size").as("bytes"))
      .where("org_id", "=", orgId)
      .where("status", "=", "ready")
      .where((eb) => eb.not(blobUnreferenced(orgId)(eb)))
      .executeTakeFirstOrThrow();
    return Number(row.bytes ?? 0);
  }

  async get(orgId: string): Promise<OrgSettingsView> {
    const row = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) throw new ApiError("org.not_found", "Organization not found");
    return this.parseStored(orgId, row.settings);
  }

  /** Checks independent of the stored network restriction. */
  async check(patch: OrgSettingsPatch): Promise<void> {
    checkNavigationPrimaryLimit(patch);
    if (patch.externalSharing === "on") {
      const platform = await readExternalSharing(this.db.db, this.config, this.log);
      if (platform.value !== "allow") {
        throw externalSharingNotAllowed(
          "The platform does not allow external sharing; a super admin must allow it in the admin console settings first",
        );
      }
    }
  }

  async update(
    orgId: string,
    patch: OrgSettingsPatch,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
    /**
     * `onlyNarrows` (the Platform tool, API tokens): refuse a `deviceNetwork` or
     * `externalSharing` change that widens (see {@link assertOnlyNarrows}); only a person in a
     * session widens.
     */
    opts?: { onlyNarrows?: boolean },
  ): Promise<OrgSettingsView> {
    await this.check(patch);
    await this.assertDeviceProviderOn(orgId, patch);
    // The org row, then (for a device sandbox change) the org's permission authority lock:
    // the ordered prelude, so inside a run's fence (the Platform tool's `org-settings.update`) they
    // precede the conversation rows; the patch decides the lock, so nothing can change it.
    return withOrderedLocks(
      () => this.lockFor(orgId, patch, actorAccountId),
      () => this.updateIn(orgId, patch, actorAccountId, actorTokenId, auditDetail, opts),
    );
  }

  /** HTTP and Platform return the policy from the same transaction as the edit. */
  async updateAndView(
    orgId: string,
    patch: OrgSettingsPatch,
    actor: string,
    token?: string,
    agent?: { conversationId: string; auditDetail: Record<string, unknown> },
    opts?: { onlyNarrows?: boolean },
  ): Promise<OrgSettingsResponse> {
    await this.check(patch);
    await this.assertDeviceProviderOn(orgId, patch);
    return withOrderedLocks(
      () => this.lockFor(orgId, patch, actor, true),
      () =>
        this.txHost.run(async () => {
          if (agent && setsAutomaticDefault(patch)) {
            await authorizeAcceptance(
              this.db.db,
              orgId,
              { kind: "conversation", conversationId: agent.conversationId },
              [{ mode: patch.automations?.directedDefault }],
            );
          }
          await this.updateIn(
            orgId,
            patch,
            actor,
            token,
            agent?.auditDetail,
            agent ? { onlyNarrows: true } : opts,
          );
          return this.viewLocked(orgId, null);
        }),
    );
  }

  /** Refuses a `deviceDefaultProvider` that is not a `device-provider@2` extension on in the org. */
  private async assertDeviceProviderOn(orgId: string, patch: OrgSettingsPatch): Promise<void> {
    const name = patch.deviceDefaultProvider;
    if (name === undefined || name === null) return;
    // Loaded here, not at the top: the extension host imports this file's settings readers.
    const { DeviceProviderSelection } = await import("../devices/device-provider-selection.js");
    const selection = this.modules?.get(DeviceProviderSelection, { strict: false });
    const entries = (await selection?.provisioningFor(orgId)) ?? [];
    const chosen = entries.find(({ entry }) => entry.plugin === name);
    if (chosen && !chosen.paused) return;
    const providers = entries.filter(({ paused }) => !paused).map(({ entry }) => entry.plugin);
    throw new ApiError(
      "org.device_provider_not_available",
      chosen?.paused
        ? `The platform has paused new devices from ${name}. Ask a super admin to resume it or choose another provider.`
        : `The device provider ${name} is not on in this organization; switch it on first or choose another`,
      [{ path: "deviceDefaultProvider", providers }],
    );
  }

  @Transactional({ propagation: "mandatory" })
  private async lockFor(
    orgId: string,
    patch: OrgSettingsPatch,
    actorAccountId: string,
    readNetwork = false,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.update");
    if (patch.deviceNetwork !== undefined) await this.ceilings.lock({ orgId }, "org");
    else if (readNetwork) await this.authority.acquire({ orgId }, { kind: "admit" });
    if (patch.retention !== undefined) await platformRetentionRow(this.db.db, "share");
  }

  /** Platform precheck. The writer repeats these checks under the authority lock. */
  async assertOnlyNarrows(orgId: string, patch: OrgSettingsPatch): Promise<void> {
    const raw = await readStoredOrgSettings(this.db.db, orgId);
    if (raw === undefined) throw new ApiError("org.not_found", "Organization not found");
    const before = this.parseStored(orgId, writableSettings(raw));
    if (patch.deviceNetwork !== undefined) {
      await this.publication.assertCurrent();
      const platform = await readDeviceSandboxSettingsView(this.db.db, this.config, this.log);
      checkNetwork(platform.network, before.deviceNetwork, patch.deviceNetwork, true);
    }
    checkOtherRestrictions(before, patch);
  }

  private async resolveRetentionPatch(
    stored: Record<string, unknown>,
    before: OrgSettings,
    patch: OrgSettingsPatch,
    after: OrgSettings,
    actorTokenId: string | undefined,
    opts: { onlyNarrows?: boolean } | undefined,
  ): Promise<{ retentionAudit: Record<string, unknown>; repairsRetention: boolean }> {
    if (patch.retention === undefined) {
      return { retentionAudit: {}, repairsRetention: false };
    }
    const platform = await readPlatformRetention(this.db.db);
    const repairsRetention = Object.hasOwn(stored, "retention") && before.retention === undefined;
    const merged = mergeOrgRetention(platform, before.retention, patch.retention);
    const retentionAudit = confirmRetentionChange(
      repairsRetention
        ? resolveRetention(OFF_RETENTION)
        : resolveRetention(platform, before.retention),
      resolveRetention(platform, merged),
      patch.confirmRetentionShortening === true && !opts?.onlyNarrows && actorTokenId === undefined,
    );
    if (Object.keys(merged).length) after.retention = merged;
    else delete after.retention;
    return { retentionAudit, repairsRetention };
  }

  @Transactional()
  private async updateIn(
    orgId: string,
    patch: OrgSettingsPatch & OrgSecurityCeilingsPatch,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    opts: { onlyNarrows?: boolean } | undefined,
  ): Promise<OrgSettingsView> {
    // Held since the prelude (`lockFor`); naming them again re-checks the actor's role.
    await this.lockFor(orgId, patch, actorAccountId);
    const row = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    const stored = writableSettings(row.settings);
    const before = this.parseStored(orgId, stored);
    // Re-check under the org lock: a hot config reload may have lowered the platform since.
    await this.check(patch);
    const onlyNarrows = actorTokenId !== undefined || opts?.onlyNarrows === true;
    if (onlyNarrows) checkOtherRestrictions(before, patch);
    let platform: DeviceSandboxSettingsView | undefined;
    if (patch.deviceNetwork !== undefined) {
      await this.publication.assertCurrent();
      platform = await readDeviceSandboxSettingsView(this.db.db, this.config, this.log);
      checkNetwork(platform.network, before.deviceNetwork, patch.deviceNetwork, onlyNarrows);
    }
    const after = applySettingsPatch(before, patch);
    const { retentionAudit, repairsRetention } = await this.resolveRetentionPatch(
      stored,
      before,
      patch,
      after,
      actorTokenId,
      opts,
    );
    const clearsStoredBudget = patch.modelBudgets === null && Object.hasOwn(stored, "modelBudgets");
    if (!repairsRetention && !clearsStoredBudget && sameSettings(before, after)) return before;
    // Lock order: the org row (orgLock above), then the theme's catalog item and its row FOR
    // SHARE (assertThemeOnIn), then the check, so no scope writer changes what it read first.
    if (patch.theme?.id != null && patch.theme.id !== before.theme?.id) {
      await assertThemeOnIn(this.db.db, orgId, patch.theme.id);
    }
    const written = buildWrittenSettings(stored, patch, after);
    await this.db
      .updateTable("orgs")
      .set({ settings: JSON.stringify(written) })
      .where("id", "=", orgId)
      .execute();
    if (patch.modelBudgets !== undefined) {
      afterCommit(() => this.budgetCache?.del(orgModelBudgetCacheKey(orgId)));
    }
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.settings_updated",
      target: orgId,
      detail: { before, after, ...retentionAudit, ...auditDetail },
    });
    if (platform) {
      const previous = resolvePublicNetwork(platform.network, before.deviceNetwork);
      const next = resolvePublicNetwork(platform.network, parseOrgSettings(written).deviceNetwork);
      await this.ceilings.publishNetworkLocked({
        orgId,
        origin: "org",
        conversion: false,
        profiles: platform.allowedProfiles.value,
        policies: new Map([[orgId, { before: previous, after: next }]]),
      });
    }
    return after;
  }
}

/**
 * The one {@link OrgSettingsService}: the orgs module re-exports it, and the catalog imports it
 * directly for appearance settings without a cycle through OrgsModule.
 */
@Module({
  imports: [OrgLockModule, PermissionAuthorityModule],
  providers: [OrgSettingsService],
  exports: [OrgSettingsService],
})
export class OrgSettingsModule {}
