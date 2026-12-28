import { CONVERSATIONS_AND_FILES_EXCLUSIONS } from "./exclusions/conversations-and-files.js";
import { DEVICES_AND_ADMIN_EXCLUSIONS } from "./exclusions/devices-and-admin.js";
import { IDENTITY_AND_ORGS_EXCLUSIONS } from "./exclusions/identity-and-orgs.js";
import { TOOLS_AND_UI_EXCLUSIONS } from "./exclusions/tools-and-ui.js";
import type { Exclusion, ExclusionCategory } from "./exclusions/types.js";

export type { ExclusionCategory };

/** Permanent route exclusions for the Platform tool, enforced by check:platform-ops (spec §9). */
export const PLATFORM_EXCLUSIONS: readonly Exclusion[] = [
  ...DEVICES_AND_ADMIN_EXCLUSIONS,
  ...CONVERSATIONS_AND_FILES_EXCLUSIONS,
  ...IDENTITY_AND_ORGS_EXCLUSIONS,
  ...TOOLS_AND_UI_EXCLUSIONS,
];
