import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import {
  type AutomationsSettings,
  parseOrgSettings,
  readStoredOrgSettings,
} from "../orgs/settings.service.js";

/** The platform's bounds for the org settings (kernel config `automations.*`). */
export interface AutomationBounds {
  minIntervalFloorMinutes: number;
  maxTasksPerMemberCap: number;
  maxTasksPerOrgCap: number;
  maxRunsPerHourCap: number;
  maxEventDepthCap: number;
  coalesceSecondsCap: number;
  maxEventRunsPerSubjectPerHourCap: number;
}

/** The org's automation settings after clamping to the platform bounds. */
export type EffectiveAutomationSettings = AutomationsSettings;

/**
 * An org value outside the platform bounds is clamped: the interval up, the counts, the event
 * chain depth and the coalescing window down.
 */
export function effectiveAutomationSettings(
  org: AutomationsSettings,
  bounds: AutomationBounds,
): EffectiveAutomationSettings {
  return {
    ...org,
    eventSourcesOff: [...org.eventSourcesOff],
    minIntervalMinutes: Math.max(org.minIntervalMinutes, bounds.minIntervalFloorMinutes),
    maxTasksPerMember: Math.min(org.maxTasksPerMember, bounds.maxTasksPerMemberCap),
    maxTasksPerOrg: Math.min(org.maxTasksPerOrg, bounds.maxTasksPerOrgCap),
    maxRunsPerHour: Math.min(org.maxRunsPerHour, bounds.maxRunsPerHourCap),
    maxEventDepth: Math.min(org.maxEventDepth, bounds.maxEventDepthCap),
    coalesceSeconds: Math.min(org.coalesceSeconds, bounds.coalesceSecondsCap),
    maxEventRunsPerSubjectPerHour: Math.min(
      org.maxEventRunsPerSubjectPerHour,
      bounds.maxEventRunsPerSubjectPerHourCap,
    ),
  };
}

/** Read the org's effective settings live (PG and the current kernel config). */
export async function readAutomationSettings(
  db: KernelSchemaDb,
  config: Pick<KernelConfigService, "get">,
  orgId: string,
): Promise<EffectiveAutomationSettings> {
  const raw = await readStoredOrgSettings(db, orgId);
  return effectiveAutomationSettings(parseOrgSettings(raw).automations, config.get().automations);
}
