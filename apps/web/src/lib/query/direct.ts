import { apiFetch } from "../api";
import type { MentionableConnector } from "../connectors";
import type { ModelRef } from "../conversations";
import type { PermissionProfile } from "../permissions";
import { defineQuery } from "./define";
import { keys } from "./keys";

export interface DirectAvailability {
  enabled: boolean;
  available: boolean;
  model: ModelRef | null;
  reason: string | null;
  repair: string | null;
  connectors: MentionableConnector[];
}

export const directQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).directChat(),
    fn: ({ signal }) =>
      apiFetch<DirectAvailability>(`/api/v1/orgs/${encodeURIComponent(orgId)}/direct-chat`, {
        signal,
      }),
    freshness: "live",
  });
export const directPreviewQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).directPreview(),
    fn: ({ signal }) =>
      apiFetch<{ devicePolicy: "none" | "selected"; allowedProfiles: PermissionProfile[] }>(
        `/api/v1/orgs/${encodeURIComponent(orgId)}/conversation-permission-preview?devicePolicy=none`,
        { signal },
      ),
    freshness: "live",
  });
