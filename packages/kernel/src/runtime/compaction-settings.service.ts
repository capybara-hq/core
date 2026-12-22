import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  type CompactionSettings,
  effectiveCompactionSettings,
  effectivePromptCacheSettings,
  LOOP_SETTINGS,
  type LoopSettings,
  type PromptCacheSettings,
  SettingsService,
} from "../identity/settings.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { readOrgSettings } from "../orgs/settings.service.js";

export {
  COMPACTION_SETTINGS,
  type CompactionSettings,
  effectiveCompactionSettings,
} from "../identity/settings.js";

/**
 * The effective compaction settings for `orgId` (org override > platform setting > built-in
 * default), read live from the platform settings and the org row. Shared by
 * {@link CompactionSettingsService} and readers outside the runtime module (the prompt suggestion
 * job), which would otherwise import the runtime module in a cycle.
 */
export async function resolveCompactionSettings(
  settings: Pick<SettingsService, "get">,
  db: KernelSchemaDb,
  orgId: string,
): Promise<CompactionSettings> {
  const [platform, org] = await Promise.all([settings.get(), readOrgSettings(db, orgId)]);
  return effectiveCompactionSettings(platform.compaction, org.compaction);
}

/** The settings a model step reads: compaction and the prompt cache, from one read of each source. */
export interface StepSettings {
  compaction: CompactionSettings;
  promptCache: PromptCacheSettings;
}

/**
 * The effective compaction and prompt cache settings for `orgId` (org override > platform setting
 * > built-in default), with one read of the platform settings and one of the org row.
 */
export async function resolveStepSettings(
  settings: Pick<SettingsService, "get">,
  db: KernelSchemaDb,
  orgId: string,
): Promise<StepSettings> {
  const [platform, org] = await Promise.all([settings.get(), readOrgSettings(db, orgId)]);
  return {
    compaction: effectiveCompactionSettings(platform.compaction, org.compaction),
    promptCache: effectivePromptCacheSettings(platform.promptCache, org.promptCache),
  };
}

/**
 * The compaction settings in effect for one organization (context compaction spec §4.8):
 * the organization's override over the platform's stored settings, which carry the built-in
 * defaults. Read live on every model step, so a change in the admin console or the org settings
 * applies on the next step on every replica.
 */
@Injectable()
export class CompactionSettingsService {
  constructor(
    @Inject(SettingsService) private readonly settings: Pick<SettingsService, "get">,
    @Inject(KernelDb) private readonly db: KernelDb,
  ) {}

  /** The effective settings for `orgId`: org override > platform setting > built-in default. */
  resolve(orgId: string): Promise<CompactionSettings> {
    return resolveCompactionSettings(this.settings, this.db.db, orgId);
  }

  /** What a model step reads for `orgId`: the compaction and prompt cache settings, one read each. */
  resolveStep(orgId: string): Promise<StepSettings> {
    return resolveStepSettings(this.settings, this.db.db, orgId);
  }
}

/** Live settings at a completed step boundary, before the next absorption. */
export async function resolveLoopSettings(
  settings: Pick<SettingsService, "get">,
  db: KernelSchemaDb,
  orgId: string,
): Promise<LoopSettings> {
  const [platform, org] = await Promise.all([settings.get(), readOrgSettings(db, orgId)]);
  return LOOP_SETTINGS.parse({ ...platform.loopDetection, ...org.loopDetection });
}
