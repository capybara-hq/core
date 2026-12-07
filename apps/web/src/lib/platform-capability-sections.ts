import { PLATFORM_CAPABILITY_SECTIONS } from "./capability-routes";

export const PLATFORM_PROVIDER_POINTS = {
  channels: "channel",
  directory: "directory",
  devices: "device-provider",
  filePreviews: "file-preview",
  context: "context",
  localAgents: "conversation-target",
  triggerSources: "trigger-source",
} as const;

export type PlatformProviderSection = keyof typeof PLATFORM_PROVIDER_POINTS;

/** The hub routes and server prefetch agree on which capability sections exist. */
export function platformCapabilitySection(slug: string | undefined) {
  return PLATFORM_CAPABILITY_SECTIONS.find(({ href }) => href === `/admin/capabilities/${slug}`)
    ?.id;
}
