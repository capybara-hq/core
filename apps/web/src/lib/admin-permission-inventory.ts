import { apiFetch } from "./api";

// Fields used by the UI from the draft extension permissions schemas in core #1474.
interface Revision {
  version: string;
  sha512: string | null;
}

export type PermissionStatus =
  | "granted"
  | "partially_revoked"
  | "missing_grant"
  | "awaiting_acknowledgement"
  | "scope_exceeds_grant"
  | "realm_uncovered"
  | "missing_purposes"
  | "unknown_digest"
  | "unreadable";

interface ShadowExecution {
  replicaId: string;
  host: "available" | "not_configured" | "failing";
  would:
    | "in_process"
    | "isolated"
    | "unavailable"
    | "pending_review"
    | "client_only"
    | "declarative";
  diverges: boolean;
}

export interface PermissionInventoryEntry {
  plugin: string;
  revision: Revision;
  source: string;
  catalogItemId: string | null;
  required: boolean;
  status: PermissionStatus;
  decision: {
    status: PermissionStatus;
    legacy: "approved" | "pending";
    wouldServe: boolean;
    diverges: boolean;
    refusedKeys: string[];
    missingPurposes: string[];
  };
  grant: { withdrawn: string[]; serving: string[] } | null;
  candidate: Revision | null;
  executions: ShadowExecution[];
}

export interface PermissionInventory {
  entries: PermissionInventoryEntry[];
  missingRequired: string[];
}

export const getPermissionInventory = () =>
  apiFetch<PermissionInventory>("/api/v1/admin/extension-permissions");

export const hasUnsupportedHost = (entry: PermissionInventoryEntry) =>
  entry.executions.some((execution) => execution.would === "unavailable");

export const isPendingRevision = (entry: PermissionInventoryEntry) =>
  entry.candidate !== null || !entry.decision.wouldServe || hasUnsupportedHost(entry);

export const inventoryPluginHref = (entry: PermissionInventoryEntry) =>
  entry.catalogItemId === null
    ? `/admin/plugins/extensions/${encodeURIComponent(entry.plugin)}`
    : `/admin/plugins/${encodeURIComponent(entry.catalogItemId)}`;
