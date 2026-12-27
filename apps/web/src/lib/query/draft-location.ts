import type { QueryClient } from "@tanstack/react-query";
import { apiFetch } from "../api";
import type { LocationRef } from "../conversations";
import { chosenDeviceId, type DeviceList } from "../devices";
import { defineQuery } from "./define";
import { deviceProjectsQuery, devicesQuery } from "./devices";
import { keys } from "./keys";
import { permissionPreviewQuery } from "./permissions";
import { orgSettingsQuery } from "./settings";

export type DraftLocation = { deviceId: string; project: { name: string; path: string } | null };

/** A partial reference is still a location request. Never turn it into a default-device draft. */
export function draftReference(key?: string | null, id?: string | null): LocationRef | null {
  if (key == null && id == null) return null;
  return {
    locationKey: key && /^[0-9a-f]{64}$/.test(key) ? key : "",
    conversationId: id && /^[\w-]{1,100}$/.test(id) ? id : "",
  };
}

export const draftLocationQuery = (orgId: string, ref: LocationRef) =>
  defineQuery({
    key: keys.org(orgId).draftLocation(ref.locationKey, ref.conversationId),
    fn: ({ signal }) =>
      apiFetch<DraftLocation>(
        `/api/v1/orgs/${encodeURIComponent(orgId)}/conversation-location?${new URLSearchParams(ref)}`,
        { signal },
      ),
    freshness: "live",
  });

export async function prefetchDraftDevice(qc: QueryClient, orgId: string, ref: LocationRef | null) {
  const devices = qc.getQueryData<DeviceList>(devicesQuery(orgId).queryKey);
  const location = ref
    ? await qc
        .fetchQuery({ ...draftLocationQuery(orgId, ref), retry: false })
        .catch(() => undefined)
    : undefined;
  const id = devices && chosenDeviceId(devices, location?.deviceId);
  if (!id || (ref && id !== location?.deviceId)) {
    await qc.prefetchQuery({ ...orgSettingsQuery(orgId), retry: false });
    return;
  }
  await qc.prefetchQuery({ ...deviceProjectsQuery(orgId, id), retry: false });
  await qc.prefetchQuery({
    ...permissionPreviewQuery(orgId, id, location?.project?.name),
    retry: false,
  });
}
