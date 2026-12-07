import { apiFetch } from "../api";
import { listCapabilityProviders, type PlatformCapabilityPoint } from "../capability-policy";
import { extensionChangeKeys } from "./admin";
import { defineQuery } from "./define";
import { keys } from "./keys";

export type PlatformWebPoint = "web-search" | "web-fetch";

interface PlatformPointDefault {
  point: string;
  candidates: string[];
  default: string | null;
  effective: string | null;
}

interface PlatformStorageStatus {
  extension: string;
  configurationHref: string;
}

const platformPointsPath = "/api/v1/admin/extension-points";

export const platformCapabilityQuery = (point: PlatformCapabilityPoint) =>
  defineQuery({
    key: keys.deployment().capabilityProviders(point),
    fn: ({ signal }) => listCapabilityProviders({ kind: "platform", point }, signal),
    freshness: "live",
  });

export const platformPointDefaultsQuery = () =>
  defineQuery({
    key: keys.deployment().platformPointDefaults(),
    fn: ({ signal }) =>
      apiFetch<{ points: PlatformPointDefault[] }>(platformPointsPath, { signal }),
    freshness: "live",
  });

export function setPlatformPointDefault(point: PlatformWebPoint, extension: string | null) {
  return apiFetch<void>(`${platformPointsPath}/${point}/default`, {
    method: "PUT",
    body: JSON.stringify({ extension }),
  });
}

export const platformStorageQuery = () =>
  defineQuery({
    key: keys.deployment().storageStatus(),
    fn: ({ signal }) =>
      apiFetch<PlatformStorageStatus>("/api/v1/admin/overview/storage", { signal }),
    freshness: "live",
  });

/** A policy write can affect the deployment's capability screens and the current org's consumers. */
export function platformCapabilityChangeKeys(
  orgId: string | null,
  point: PlatformCapabilityPoint,
  extension: string | null,
): readonly (readonly unknown[])[] {
  const deployment = keys.deployment();
  const org = orgId === null ? null : keys.org(orgId);
  return [
    deployment.capabilityProviders(point),
    platformPointDefaultsQuery().queryKey,
    deployment.adminModels(),
    deployment.adminPurposes(),
    deployment.platformMeta(),
    ...extensionChangeKeys(orgId),
    ...(org === null
      ? []
      : [org.capabilityProviders(), org.automationEventSources(), org.channels()]),
    ...(point === "directory" && extension !== null
      ? [
          deployment.directoryOrgs(extension),
          ...(org === null ? [] : [org.directoryState(extension)]),
        ]
      : []),
    ...(point === "channel" && extension !== null
      ? [
          deployment.channelSummary(extension),
          ...(org === null
            ? []
            : [
                org.channelSchema(extension),
                org.channelGuideRef(extension),
                org.channelInbound(extension),
              ]),
        ]
      : []),
  ];
}
