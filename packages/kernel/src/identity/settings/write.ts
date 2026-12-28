import { PLATFORM_ATTRIBUTION_SETTING } from "../../attribution/platform-attribution.js";
import { officialPublisherProofMode } from "../../catalog/publisher-policy.js";
import { DEVICES_DEFAULT_PROVIDER_SETTING } from "../../devices/default-provider-setting.js";
import { ApiError } from "../../errors.js";
import type { CacheService } from "../../infra/cache/cache.service.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { PLATFORM_MODEL_BUDGET_CACHE_KEY } from "../../models/budget-policy.js";
import {
  confirmRetentionChange,
  OFF_RETENTION,
  PlatformRetentionSchema,
  platformRetentionRow,
  StoredPlatformRetentionSchema,
} from "../../retention/policy.js";
import {
  DEVICES_ALLOWED_PROFILES_SETTING,
  DEVICES_NETWORK_SETTING,
  type DeviceSandboxSettingsView,
  orgDeviceSandboxOf,
} from "../../sandbox/device-sandbox-settings.js";
import type { PermissionCeilingWrites } from "../../sandbox/permission-ceiling-writes.js";
import { resolvePublicNetwork } from "../../sandbox/public-network.js";
import { EXTERNAL_SHARING_SETTING, SHARE_MAX_EXPIRY_SETTING } from "../../shares/settings.js";
import { assertPlatformDefaultEligible, lockThemeShared } from "../../themes/theme-state.js";
import { mergeArrangement } from "../../ui/arrangement.js";
import { audit } from "../audit.js";
import type { SuperAdminLock } from "../super-admin.js";
import {
  assertWithinSandboxMaxima,
  checkAttributionSetting,
  checkDefaultProviderSetting,
  checkDeviceSandboxLocked,
  checkSharingSettings,
  type SettingsChecksDeps,
  type SettingsConfigReader,
} from "./checks.js";
import { lockUiThemeRow, readAllDeploymentSettings } from "./readers.js";
import {
  type DeploymentSettings,
  type DeploymentSettingsPatch,
  LOOP_SETTINGS,
  PROMPT_SUGGESTIONS_SETTING,
  UI_THEME_SETTING,
  UiThemeSetting,
} from "./schemas.js";

export interface SettingsWriteDeps extends SettingsChecksDeps {
  readonly adminLock: SuperAdminLock;
  readonly ceilings: PermissionCeilingWrites;
  readonly budgetCache: CacheService | undefined;
}

/** Merges per-organization overrides: null deletes the org entry, non-null replaces it whole. */
function mergeByOrg<T>(
  current: Record<string, T>,
  patch: Record<string, T | null>,
): Record<string, T> {
  const merged = { ...current };
  for (const [orgId, value] of Object.entries(patch)) {
    if (value === null) delete merged[orgId];
    else merged[orgId] = value;
  }
  return merged;
}

async function applyRetentionPatch(
  deps: SettingsWriteDeps,
  patch: DeploymentSettingsPatch,
  actorTokenId: string | undefined,
  opts: { onlyNarrows?: boolean },
  next: Partial<DeploymentSettings>,
): Promise<Record<string, unknown>> {
  if (patch.retention === undefined) return {};
  const raw = await platformRetentionRow(deps.db.db);
  const stored = StoredPlatformRetentionSchema.safeParse(raw?.value);
  const before = stored.success ? stored.data : OFF_RETENTION;
  const after = PlatformRetentionSchema.parse({ ...before, ...patch.retention });
  const retentionAudit = confirmRetentionChange(
    before,
    after,
    patch.confirmRetentionShortening === true && !opts.onlyNarrows && actorTokenId === undefined,
    !stored.success,
  );
  next.retention = after;
  return retentionAudit;
}

async function applyPublisherProofPatch(
  deps: SettingsWriteDeps,
  patch: DeploymentSettingsPatch,
  opts: { onlyNarrows?: boolean },
  next: Partial<DeploymentSettings>,
): Promise<DeploymentSettings["officialPublisherProof"] | undefined> {
  if (patch.officialPublisherProof === undefined) return undefined;
  if (opts.onlyNarrows && patch.officialPublisherProof === "pin-only") {
    throw new ApiError(
      "deployment.publisher_policy_requires_session",
      "Switch to pin-only from the admin console in a super admin session",
    );
  }
  const previous = await officialPublisherProofMode(deps.db.db);
  next.officialPublisherProof = patch.officialPublisherProof;
  return previous;
}

function applySimpleFieldPatches(
  patch: DeploymentSettingsPatch,
  next: Partial<DeploymentSettings>,
): void {
  if (patch.orgCreation !== undefined) next.orgCreation = patch.orgCreation;
  if (patch.priceCurrency !== undefined) next.priceCurrency = patch.priceCurrency;
  if (patch.customConnectors !== undefined) next.customConnectors = patch.customConnectors;
  if (patch.customSkills !== undefined) next.customSkills = patch.customSkills;
  if (patch.orgMarketplaceBrowse !== undefined) {
    next.orgMarketplaceBrowse = patch.orgMarketplaceBrowse;
  }
  if (patch.htmlRenderCdnAllowlist !== undefined) {
    next.htmlRenderCdnAllowlist = [...new Set(patch.htmlRenderCdnAllowlist)];
  }
}

async function applyUiThemePatch(
  deps: SettingsWriteDeps,
  uiTheme: DeploymentSettingsPatch["uiTheme"],
  next: Partial<DeploymentSettings>,
): Promise<void> {
  if (uiTheme === undefined) return;
  // The one theme lock order (themes spec §7), inside the super admin lock above: the chosen
  // theme's catalog item, then its `platform_themes` row FOR SHARE, then the `uiTheme` row FOR
  // UPDATE, and only then the eligibility check (on in every live org). The writers that take
  // a theme away or switch it off in an org (scope, disable, removal, the org switch and
  // uninstall) hold the item or theme row before they read `uiTheme` FOR SHARE, so they and
  // this write wait for each other in the same order and never deadlock.
  if (uiTheme.id !== null) await lockThemeShared(deps.db.db, uiTheme.id);
  await lockUiThemeRow(deps.db.db);
  if (uiTheme.id !== null) {
    await assertPlatformDefaultEligible(deps.db.db, uiTheme.id);
  }
  next.uiTheme = { id: uiTheme.id };
}

function hasMergedSettingPatch(patch: DeploymentSettingsPatch): boolean {
  return (
    patch.runConcurrencyOverrides !== undefined ||
    patch.sandboxLimitOverrides !== undefined ||
    patch.subagentLimitOverrides !== undefined ||
    patch.uiArrangement !== undefined ||
    patch.clientExtensions !== undefined ||
    patch.compaction !== undefined ||
    patch.loopDetection !== undefined ||
    patch.promptCache !== undefined
  );
}

function applyMergedSettingPatches(
  config: SettingsConfigReader,
  current: DeploymentSettings,
  patch: DeploymentSettingsPatch,
  next: Partial<DeploymentSettings>,
): void {
  if (patch.clientExtensions !== undefined) {
    next.clientExtensions = {
      enabled: patch.clientExtensions.enabled ?? current.clientExtensions.enabled,
      disabled:
        patch.clientExtensions.disabled === undefined
          ? current.clientExtensions.disabled
          : [...new Set(patch.clientExtensions.disabled)].sort(),
    };
  }
  if (patch.loopDetection !== undefined) {
    next.loopDetection = LOOP_SETTINGS.parse({ ...current.loopDetection, ...patch.loopDetection });
  }
  if (patch.compaction !== undefined) {
    const c = patch.compaction;
    next.compaction = {
      enabled: c.enabled ?? current.compaction.enabled,
      threshold: c.threshold ?? current.compaction.threshold,
      keepRecentTurns: c.keepRecentTurns ?? current.compaction.keepRecentTurns,
      reserveTokens: c.reserveTokens ?? current.compaction.reserveTokens,
      maxOutputTokens: c.maxOutputTokens ?? current.compaction.maxOutputTokens,
      idleEnabled: c.idleEnabled ?? current.compaction.idleEnabled,
      idleMinTokensFloor: c.idleMinTokensFloor ?? current.compaction.idleMinTokensFloor,
      idleMinWindowRatio: c.idleMinWindowRatio ?? current.compaction.idleMinWindowRatio,
      idleDelayMinutes: c.idleDelayMinutes ?? current.compaction.idleDelayMinutes,
    };
  }
  if (patch.promptCache !== undefined) {
    next.promptCache = { longTtl: patch.promptCache.longTtl ?? current.promptCache.longTtl };
  }
  if (patch.uiArrangement !== undefined) {
    next.uiArrangement = mergeArrangement(current.uiArrangement, patch.uiArrangement);
  }
  if (patch.runConcurrencyOverrides !== undefined) {
    next.runConcurrencyOverrides = mergeByOrg(
      current.runConcurrencyOverrides,
      patch.runConcurrencyOverrides,
    );
  }
  if (patch.sandboxLimitOverrides !== undefined) {
    assertWithinSandboxMaxima(config, patch.sandboxLimitOverrides);
    next.sandboxLimitOverrides = mergeByOrg(
      current.sandboxLimitOverrides,
      patch.sandboxLimitOverrides,
    );
  }
  if (patch.subagentLimitOverrides !== undefined) {
    next.subagentLimitOverrides = mergeByOrg(
      current.subagentLimitOverrides,
      patch.subagentLimitOverrides,
    );
  }
}

async function applyDeviceSandboxPatch(
  deps: SettingsWriteDeps,
  patch: DeploymentSettingsPatch,
  opts: { onlyNarrows?: boolean },
  writes: [string, unknown][],
): Promise<{ before: DeviceSandboxSettingsView; after: DeviceSandboxSettingsView } | undefined> {
  if (patch.devicesNetwork === undefined && patch.devicesAllowedProfiles === undefined) {
    return undefined;
  }
  const r = await checkDeviceSandboxLocked(deps, patch, opts);
  if (patch.devicesAllowedProfiles !== undefined) {
    writes.push([DEVICES_ALLOWED_PROFILES_SETTING, { value: r.next.allowedProfiles }]);
    await deps.ceilings.reconcileAllowedProfilesLocked(
      {},
      "platform",
      r.before.allowedProfiles.value,
      r.after.allowedProfiles.value,
    );
  }
  if (patch.devicesNetwork !== undefined && r.networkChanged) {
    writes.push([DEVICES_NETWORK_SETTING, r.next.network]);
    // org-filter: deployment-wide publication snapshots all org overrides under platform authority.
    await asPlatform("apply the deployment network change across organizations", async () => {
      const orgs = await deps.db.selectFrom("orgs").select(["id", "settings"]).execute();
      const policies = new Map(
        orgs.map(({ id, settings }) => {
          const org = orgDeviceSandboxOf(settings).deviceNetwork;
          return [
            id,
            {
              before: resolvePublicNetwork(r.before.network, org),
              after: resolvePublicNetwork(r.after.network, org),
            },
          ] as const;
        }),
      );
      await deps.ceilings.publishNetworkLocked({
        policies,
        conversion: false,
        origin: "admin",
        profiles: r.after.allowedProfiles.value,
      });
    });
  }
  return { before: r.before, after: r.after };
}

async function collectStandaloneKeyChanges(
  deps: SettingsWriteDeps,
  patch: DeploymentSettingsPatch,
  opts: { onlyNarrows?: boolean },
  writes: [string, unknown][],
  deletes: string[],
): Promise<void> {
  // The platform's attribution defaults: a field set in the startup config is read-only.
  if (patch.attribution !== undefined) {
    writes.push([
      PLATFORM_ATTRIBUTION_SETTING,
      await checkAttributionSetting(deps, patch.attribution),
    ]);
  }
  // The sharing switches: checked under the lock; null deletes the stored choice (the default).
  if (
    patch.externalSharing !== undefined ||
    patch.shareMaxExpiryDays !== undefined ||
    patch.htmlRenderCdnAllowlist !== undefined
  ) {
    await checkSharingSettings(deps, patch, opts);
    for (const [key, value] of [
      [EXTERNAL_SHARING_SETTING, patch.externalSharing],
      [SHARE_MAX_EXPIRY_SETTING, patch.shareMaxExpiryDays],
    ] as const) {
      if (value === null) deletes.push(key);
      else if (value !== undefined) writes.push([key, value]);
    }
  }
  if (patch.devicesDefaultProvider !== undefined) {
    checkDefaultProviderSetting(deps.config, patch.devicesDefaultProvider);
    if (patch.devicesDefaultProvider.provider === null) {
      deletes.push(DEVICES_DEFAULT_PROVIDER_SETTING);
    } else {
      writes.push([DEVICES_DEFAULT_PROVIDER_SETTING, patch.devicesDefaultProvider]);
    }
  }
  if (patch.modelBudgets !== undefined) {
    afterCommit(() => deps.budgetCache?.del(PLATFORM_MODEL_BUDGET_CACHE_KEY));
  }
  if (patch.modelBudgets === null) deletes.push("modelBudgets");
  else if (patch.modelBudgets !== undefined) writes.push(["modelBudgets", patch.modelBudgets]);
  if (patch.promptSuggestions === null) deletes.push(PROMPT_SUGGESTIONS_SETTING);
  else if (patch.promptSuggestions !== undefined) {
    writes.push([PROMPT_SUGGESTIONS_SETTING, patch.promptSuggestions]);
  }
}

async function persistDeploymentSettings(
  deps: Pick<SettingsWriteDeps, "db">,
  actorAccountId: string,
  writes: [string, unknown][],
  deletes: string[],
): Promise<void> {
  if (deletes.length > 0) {
    await deps.db.deleteFrom("deployment_settings").where("key", "in", deletes).execute();
  }
  for (const [key, value] of writes) {
    if (value === undefined) continue;
    const json = JSON.stringify(value);
    await deps.db
      .insertInto("deployment_settings")
      .values({ key, value: json, updated_by: actorAccountId })
      .onConflict((oc) =>
        oc
          .column("key")
          .doUpdateSet({ value: json, updated_by: actorAccountId, updated_at: new Date() }),
      )
      .execute();
  }
}

/**
 * Applies a validated deployment settings patch inside an already-locked transaction and audits
 * the update.
 */
export async function executeSettingsWrite(
  deps: SettingsWriteDeps,
  patch: DeploymentSettingsPatch,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
  opts: { onlyNarrows?: boolean },
): Promise<void> {
  // The super admin lock serializes every settings write: the current overrides are read
  // and merged under it, so no concurrent change is lost.
  const next: Partial<DeploymentSettings> = {};
  const retentionAudit = await applyRetentionPatch(deps, patch, actorTokenId, opts, next);
  const officialPublisherProofPrevious = await applyPublisherProofPatch(deps, patch, opts, next);
  applySimpleFieldPatches(patch, next);
  await applyUiThemePatch(deps, patch.uiTheme, next);
  if (hasMergedSettingPatch(patch)) {
    const current = await readAllDeploymentSettings(deps.db.db, deps.log);
    applyMergedSettingPatches(deps.config, current, patch, next);
  }
  const writes: [string, unknown][] = Object.entries(next);
  const deviceSandboxChange = await applyDeviceSandboxPatch(deps, patch, opts, writes);
  const deletes: string[] = [];
  await collectStandaloneKeyChanges(deps, patch, opts, writes, deletes);
  await persistDeploymentSettings(deps, actorAccountId, writes, deletes);
  await audit(deps.db.db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    action: "deployment.settings.updated",
    detail: {
      ...patch,
      ...retentionAudit,
      ...(officialPublisherProofPrevious !== undefined && { officialPublisherProofPrevious }),
      ...(deviceSandboxChange !== undefined && { deviceSandboxEffective: deviceSandboxChange }),
      ...auditDetail,
    },
  });
}

/**
 * Applies the extra bootstrap manifest's default theme while `uiTheme` is still the untouched
 * migration seed (`{ id: null }`, `updated_by` null). Runs inside the caller's transaction.
 */
export async function executeBootstrapUiTheme(
  deps: Pick<SettingsWriteDeps, "db" | "adminLock">,
  themeId: string,
): Promise<"applied" | "kept"> {
  await deps.adminLock.lock();
  await lockThemeShared(deps.db.db, themeId);
  await lockUiThemeRow(deps.db.db);
  const row = await deps.db
    .selectFrom("deployment_settings")
    .select(["value", "updated_by"])
    .where("key", "=", UI_THEME_SETTING)
    .executeTakeFirstOrThrow();
  const current = UiThemeSetting.safeParse(row.value);
  if (row.updated_by !== null || !current.success || current.data.id !== null) return "kept";
  await assertPlatformDefaultEligible(deps.db.db, themeId);
  // Eligible, so the row is a live platform theme (held FOR SHARE above).
  const theme = await deps.db
    .selectFrom("platform_themes")
    .select(["plugin_name", "name"])
    .where("id", "=", themeId)
    .executeTakeFirstOrThrow();
  await deps.db
    .updateTable("deployment_settings")
    .set({ value: JSON.stringify({ id: themeId }), updated_by: null, updated_at: new Date() })
    .where("key", "=", UI_THEME_SETTING)
    .execute();
  await audit(deps.db.db, {
    action: "deployment.settings.updated",
    detail: {
      source: "bootstrap",
      uiTheme: { id: themeId },
      defaultTheme: { plugin: theme.plugin_name, theme: theme.name },
    },
  });
  return "applied";
}
