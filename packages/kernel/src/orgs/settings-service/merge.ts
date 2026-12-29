import { mergeArrangement } from "../../ui/arrangement.js";
import {
  AutomationsSettingsSchema,
  asObject,
  type OrgSecurityCeilingsPatch,
  type OrgSettings,
  type OrgSettingsPatch,
} from "./schemas.js";

const OPTIONAL_SCALAR_KEYS = [
  "memberRunConcurrency",
  "modelBudgets",
  "allowedProfiles",
  "deviceNetwork",
  "deviceDefaultProvider",
  "wakeOnBackgroundTask",
  "timeZone",
  "theme",
  "uiArrangement",
  "navigation",
  "gitGateway",
  "compaction",
  "promptCache",
  "externalSharing",
  "promptSuggestions",
  "channelsMemberConnect",
] as const satisfies readonly (keyof OrgSettings)[];

function mergeOptionalRecord<T extends object>(
  current: T | undefined,
  patch: Partial<T> | null | undefined,
): T | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return current;
  const merged = { ...current, ...patch } as T;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function pruneUndefinedOptionalFields(settings: OrgSettings): void {
  // An empty compaction or promptCache override is equivalent to none (follow the platform).
  if (settings.compaction !== undefined && Object.keys(settings.compaction).length === 0) {
    delete settings.compaction;
  }
  if (settings.promptCache !== undefined && Object.keys(settings.promptCache).length === 0) {
    delete settings.promptCache;
  }
  for (const key of OPTIONAL_SCALAR_KEYS) {
    if (settings[key] === undefined) {
      delete settings[key];
    }
  }
}

/**
 * Applies all non-retention fields of an org settings patch onto `before` and prunes cleared
 * optional fields. Retention is merged separately because it requires the live platform policy.
 */
export function applySettingsPatch(
  before: OrgSettings,
  patch: OrgSettingsPatch & OrgSecurityCeilingsPatch,
): OrgSettings {
  const changes = Object.fromEntries(
    Object.entries(patch)
      .filter(([key, v]) => key !== "confirmRetentionShortening" && v !== undefined)
      // null clears deviceNetwork / wakeOnBackgroundTask (follow the deployment again),
      // externalSharing (off), and promptSuggestions (follow the platform).
      .map(([k, v]) => [k, v === null ? undefined : v]),
  ) as Partial<OrgSettings>;

  delete changes.promptCache;
  delete changes.loopDetection;
  delete changes.uiArrangement;
  delete changes.automations;
  delete changes.compaction;

  const after: OrgSettings = { ...before, ...changes };

  if (patch.automations !== undefined) {
    after.automations = AutomationsSettingsSchema.parse({
      ...before.automations,
      ...Object.fromEntries(Object.entries(patch.automations).filter(([, v]) => v !== undefined)),
    });
  }

  const compaction = mergeOptionalRecord(before.compaction, patch.compaction);
  if (compaction !== undefined) after.compaction = compaction;
  else delete after.compaction;

  const loopDetection = mergeOptionalRecord(before.loopDetection, patch.loopDetection);
  if (loopDetection !== undefined) after.loopDetection = loopDetection;
  else delete after.loopDetection;

  const promptCache = mergeOptionalRecord(before.promptCache, patch.promptCache);
  if (promptCache !== undefined) after.promptCache = promptCache;
  else delete after.promptCache;

  if (patch.uiArrangement !== undefined) {
    after.uiArrangement = mergeArrangement(before.uiArrangement, patch.uiArrangement);
    if (Object.keys(after.uiArrangement).length === 0) delete after.uiArrangement;
  }

  pruneUndefinedOptionalFields(after);
  return after;
}

/**
 * Preserves unknown settings keys and untouched raw retention / modelBudgets / automations
 * entries while writing cleared optional fields cleanly.
 */
export function buildWrittenSettings(
  stored: Record<string, unknown>,
  patch: OrgSettingsPatch & OrgSecurityCeilingsPatch,
  after: OrgSettings,
): Record<string, unknown> {
  const {
    memberRunConcurrency: _oldMemberConcurrency,
    modelBudgets: _oldBudgets,
    retention: _oldRetention,
    allowedProfiles: _oldProfiles,
    projectReach: _oldReach,
    outsideSandbox: _oldOutside,
    deviceNetwork: _oldNetwork,
    deviceDefaultProvider: _oldDeviceProvider,
    wakeOnBackgroundTask: _oldWake,
    timeZone: _oldZone,
    theme: _oldTheme,
    uiArrangement: _oldArrangement,
    navigation: _oldNavigation,
    automations: _oldAutomations,
    compaction: _oldCompaction,
    promptCache: _oldPromptCache,
    loopDetection: _oldLoop,
    externalSharing: _oldExternalSharing,
    promptSuggestions: _oldPromptSuggestions,
    channelsMemberConnect: _oldChannelsMemberConnect,
    ...rest
  } = stored;
  const written: Record<string, unknown> = { ...rest, ...after };
  if (patch.retention === undefined && Object.hasOwn(stored, "retention")) {
    written.retention = stored.retention;
  }
  // Only an explicit budget change may repair a malformed raw policy and reopen admission.
  if (patch.modelBudgets === undefined && Object.hasOwn(stored, "modelBudgets")) {
    written.modelBudgets = stored.modelBudgets;
  }
  written.automations =
    patch.automations === undefined && Object.hasOwn(stored, "automations")
      ? stored.automations
      : { ...asObject(stored.automations), ...after.automations };
  return written;
}
