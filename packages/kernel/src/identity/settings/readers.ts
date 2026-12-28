import { z } from "zod";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { KernelLogger } from "../../log.js";
import { type UiArrangement, UiArrangementSchema } from "../../ui/arrangement.js";
import {
  CLIENT_EXTENSIONS_SETTING,
  type ClientExtensionsKillSwitch,
  COMPACTION_SETTINGS,
  type CompactionSettings,
  CustomPolicy,
  DEPLOYMENT_SETTINGS,
  DEPLOYMENT_SETTINGS_DEFAULTS,
  type DeploymentSettings,
  LOOP_SETTINGS,
  type LoopSettings,
  PROMPT_CACHE_SETTINGS,
  PROMPT_SUGGESTIONS_SETTING,
  type PromptCacheSettings,
  PromptSuggestionsValue,
  parseClientExtensions,
  SANDBOX_LIMIT_OVERRIDE,
  type SandboxLimitOverride,
  SUBAGENT_LIMIT_OVERRIDE,
  type SubagentLimitOverride,
  UI_THEME_SETTING,
  type UiTheme,
  UiThemeSetting,
} from "./schemas.js";

/**
 * The platform's prompt suggestions switch, read live from PG (in the caller's transaction when
 * there is one): absent is `on`; an invalid stored value reads as `off` with a warning.
 */
export async function readPromptSuggestions(
  db: KernelSchemaDb,
  log?: Pick<KernelLogger, "warn">,
): Promise<"on" | "off"> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", PROMPT_SUGGESTIONS_SETTING)
    .executeTakeFirst();
  if (row === undefined) return "on";
  const parsed = PromptSuggestionsValue.safeParse(row.value);
  if (parsed.success) return parsed.data;
  log?.warn("invalid deployment setting; it reads as prompt suggestions off", {
    key: PROMPT_SUGGESTIONS_SETTING,
  });
  return "off";
}

/**
 * Reads one organization's sandbox limit override live from PG (used when creating sandboxes and
 * rendering org settings so changes take effect immediately across replicas). Only this
 * organization's entry is parsed: missing setting, absent org, or an invalid entry -> undefined;
 * invalid entries for other organizations do not affect it.
 */
export async function readSandboxLimitOverride(
  db: KernelSchemaDb,
  orgId: string,
): Promise<SandboxLimitOverride | undefined> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "sandboxLimitOverrides")
    .executeTakeFirst();
  if (!row) return undefined;
  const all = row.value;
  if (typeof all !== "object" || all === null || Array.isArray(all) || !Object.hasOwn(all, orgId)) {
    return undefined;
  }
  const parsed = SANDBOX_LIMIT_OVERRIDE.safeParse((all as Record<string, unknown>)[orgId]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * One organization's sub-agent limit override, read live from PG (so a change applies on every
 * replica at once); in the caller's transaction when one is given. Only this organization's entry
 * is parsed: no setting, no entry, or an invalid stored entry -> undefined.
 */
export async function readSubagentLimitOverride(
  db: KernelSchemaDb,
  orgId: string,
): Promise<SubagentLimitOverride | undefined> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "subagentLimitOverrides")
    .executeTakeFirst();
  if (!row) return undefined;
  const all = row.value;
  if (typeof all !== "object" || all === null || Array.isArray(all) || !Object.hasOwn(all, orgId)) {
    return undefined;
  }
  const parsed = SUBAGENT_LIMIT_OVERRIDE.safeParse((all as Record<string, unknown>)[orgId]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The platform's conversation compaction settings, read live from PG (the org settings page shows
 * what an organization that follows the platform gets): missing or invalid -> the built-in
 * defaults, as {@link SettingsService.get} reads them.
 */
export async function readPlatformCompactionSettings(
  db: KernelSchemaDb,
): Promise<CompactionSettings> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "compaction")
    .executeTakeFirst();
  const parsed = COMPACTION_SETTINGS.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : DEPLOYMENT_SETTINGS_DEFAULTS.compaction;
}

export async function readPlatformLoopSettings(db: KernelSchemaDb): Promise<LoopSettings> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "loopDetection")
    .executeTakeFirst();
  const parsed = LOOP_SETTINGS.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : DEPLOYMENT_SETTINGS_DEFAULTS.loopDetection;
}

/** The platform's prompt cache settings, read live from PG (what an org that follows gets). */
export async function readPlatformPromptCacheSettings(
  db: KernelSchemaDb,
): Promise<PromptCacheSettings> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "promptCache")
    .executeTakeFirst();
  const parsed = PROMPT_CACHE_SETTINGS.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : DEPLOYMENT_SETTINGS_DEFAULTS.promptCache;
}

/**
 * When orgs may not create their own connectors / skills (deployment setting `customConnectors` /
 * `customSkills` is `deny`) throws `catalog.custom_disabled`: install from the platform catalog
 * only. Reads PG live every time (can read in the caller's transaction); an invalid stored value
 * counts as allow.
 */
export async function assertCustomAllowed(
  db: KernelSchemaDb,
  key: "customConnectors" | "customSkills",
): Promise<void> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  if (!row) return;
  const parsed = CustomPolicy.safeParse(row.value);
  if (parsed.success && parsed.data === "deny") {
    throw new ApiError(
      "catalog.custom_disabled",
      key === "customConnectors"
        ? "Custom connectors are disabled in this deployment; install connectors from the platform catalog"
        : "Custom skills are disabled in this deployment; install skills from the platform catalog",
    );
  }
}

/**
 * The deployment setting `orgMarketplaceBrowse`, read live from PG (in the caller's transaction
 * when there is one); missing or invalid -> the default, true.
 */
export async function readOrgMarketplaceBrowse(db: KernelSchemaDb): Promise<boolean> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "orgMarketplaceBrowse")
    .executeTakeFirst();
  if (!row) return true;
  const parsed = z.boolean().safeParse(row.value);
  return parsed.success ? parsed.data : true;
}

/**
 * The platform default theme setting, read live from PG (in the caller's transaction when there is
 * one) and parsed with {@link UiThemeSetting}: missing or invalid -> `{ id: null }`. `lock`: the
 * row is read FOR SHARE, so a concurrent write of the setting (which holds it FOR UPDATE) waits for
 * the caller's transaction, and the reverse.
 */
export async function readUiTheme(
  db: KernelSchemaDb,
  opts: { lock?: boolean } = {},
): Promise<UiTheme> {
  let q = db.selectFrom("deployment_settings").select("value").where("key", "=", UI_THEME_SETTING);
  if (opts.lock) q = q.forShare();
  const row = await q.executeTakeFirst();
  const parsed = UiThemeSetting.safeParse(row?.value);
  return parsed.success ? parsed.data : { id: null };
}

/**
 * Locks the `uiTheme` row FOR UPDATE in the caller's transaction, creating it as `{ id: null }`
 * first when it is missing (migration 0094 seeds it; a test may have truncated the table), so the
 * FOR SHARE readers always find a row to wait on.
 */
export async function lockUiThemeRow(db: KernelSchemaDb): Promise<void> {
  await db
    .insertInto("deployment_settings")
    .values({ key: UI_THEME_SETTING, value: JSON.stringify({ id: null }) })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  await db
    .selectFrom("deployment_settings")
    .select("key")
    .where("key", "=", UI_THEME_SETTING)
    .forUpdate()
    .execute();
}

/**
 * The platform default arrangement of UI slots, read live (the lists apply it). An invalid
 * stored value reads as `{}` (the same fallback {@link SettingsService.get} uses).
 */
export async function readUiArrangement(db: KernelSchemaDb): Promise<UiArrangement> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", "uiArrangement")
    .executeTakeFirst();
  const parsed = UiArrangementSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : {};
}

/**
 * The client code kill switch, read live from PG on every request (in the caller's transaction when
 * there is one; never cached: every replica sees a change at once), through
 * {@link parseClientExtensions} (missing or invalid -> everything on; invalid also warns on `log`).
 */
export async function readClientExtensions(
  db: KernelSchemaDb,
  log?: Pick<KernelLogger, "warn">,
): Promise<ClientExtensionsKillSwitch> {
  const row = await db
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", CLIENT_EXTENSIONS_SETTING)
    .executeTakeFirst();
  return parseClientExtensions(row?.value, log);
}

/**
 * Reads every deployment setting key, validating each independently: an invalid stored value falls
 * back to the default with a warning naming the key, valid keys apply, and unknown keys are
 * ignored.
 */
export async function readAllDeploymentSettings(
  db: KernelSchemaDb,
  log: Pick<KernelLogger, "warn">,
): Promise<DeploymentSettings> {
  const rows = await db.selectFrom("deployment_settings").select(["key", "value"]).execute();
  const stored = new Map(rows.map((r) => [r.key, r.value as unknown]));
  const out: Record<string, unknown> = { ...DEPLOYMENT_SETTINGS_DEFAULTS };
  for (const [key, field] of Object.entries(DEPLOYMENT_SETTINGS.shape)) {
    if (!stored.has(key)) continue;
    const parsed = field.safeParse(stored.get(key));
    if (parsed.success) {
      out[key] = parsed.data;
    } else {
      log.warn("invalid deployment setting; using default", {
        key,
        issues: parsed.error.issues.map((i) => i.message),
      });
    }
  }
  return out as DeploymentSettings;
}
