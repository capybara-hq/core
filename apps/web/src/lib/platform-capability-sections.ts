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

type PageSearchParams = Record<string, string | string[] | undefined>;
type SearchParams = URLSearchParams | PageSearchParams;

/** Next's page props and URLSearchParams preserve repeated values in address order. */
export function firstPlatformParam(params: SearchParams, name: string): string | undefined {
  if (params instanceof URLSearchParams) return params.get(name) ?? undefined;
  const value = params[name];
  return Array.isArray(value) ? value[0] : value;
}

export function platformMarketplaceFilters(params: SearchParams) {
  return {
    sourceId: firstPlatformParam(params, "sourceId") ?? "",
    q: firstPlatformParam(params, "q")?.trim() ?? "",
  };
}

export function platformWebTab(value: string | null | undefined): "fetch" | "search" {
  return value === "fetch" ? "fetch" : "search";
}
