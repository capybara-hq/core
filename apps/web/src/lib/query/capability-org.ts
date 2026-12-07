import { listEventSourceSettings } from "../automations";
import { listCapabilityProviders } from "../capability-policy";
import { listedInOrg, type OrgExtension, provides } from "../extensions";
import { defineQuery } from "./define";
import { keys } from "./keys";

export const orgContextProvidersQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).capabilityProviders("context"),
    fn: ({ signal }) => listCapabilityProviders({ kind: "org", orgId, point: "context" }, signal),
    freshness: "live",
  });

/** Keep a scoped directory visible when its capability alone is paused. */
export const orgDirectories = (extensions: OrgExtension[]) =>
  extensions.filter((extension) => listedInOrg(extension) && provides(extension, "directory"));

export const orgTriggerSourceSettingsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).capabilityProviders("trigger-source"),
    fn: ({ signal }) => listEventSourceSettings(orgId, signal),
    freshness: "live",
  });
