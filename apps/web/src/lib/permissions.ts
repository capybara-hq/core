import { apiFetch } from "./api";

/** The existing conversation permission HTTP contract, mirrored without kernel or SDK imports. */
export type PermissionProfile = "request-approval" | "approve-for-me" | "full-access";
export interface PermissionSelection {
  profile: PermissionProfile;
  deviceGrant?: import("./query/owner").GrantInput;
  consentScopeRevision?: string;
}
export type PermissionPatch = PermissionSelection & {
  expectedRevision: number;
  expectedGrantRevision?: number;
};

/** The provider's declared capabilities when available. */
export type PermissionAvailability =
  | { state: "supported"; declarations: import("./devices").DeviceProviderDeclarations }
  | {
      state: "unsupported";
      reason: string;
      cause: { kind: "provider-outdated"; plugin: string; version: string } | { kind: "runtime" };
    }
  | { state: "unprobed"; reason: string };

/** A per-call host ceiling as the kernel records it in a consent. */
export type HostGrantCeiling =
  | { kind: "any"; excluded: string[] }
  | { kind: "hosts"; hosts: string[]; excluded?: string[] };

/**
 * The crossing ceilings an Auto consent confirmed now records: the confirmation names exactly
 * what it covers (running outside the sandbox only when `outsideSandbox`).
 */
export interface ConsentReach {
  outsideSandbox: boolean;
  networkCeiling: "open" | "allowlist" | "none";
  networkMode: "open" | "allowlist" | "none";
  hostCeiling: HostGrantCeiling;
}

export interface PermissionPreview {
  allowedProfiles?: PermissionProfile[];
  deviceId: string;
  project: string | null;
  scopeRevision: string;
  availability: PermissionAvailability;
  outsideSandboxCeiling: boolean;
  /**
   * A device with an owner (device model simplification §5.2): its owner's rules apply, never the
   * platform or org ceilings, and `consentReach` is read from those rules.
   */
  owner?: boolean;
  consentReach: ConsentReach;
}

/** An owner read; a child's view names the root whose profile it inherits. */
export interface ConversationPermissions {
  allowedProfiles?: PermissionProfile[];
  profile: PermissionProfile;
  revision: number;
  rootConversationId: string;
  deviceId: string | null;
  consentScope: { deviceId: string; scopeRevision: string } | null;
  scopeRevision: string | null;
  availability: PermissionAvailability;
  outsideSandboxCeiling: boolean;
  /** A device with an owner (its owner's rules apply); false when no device was read. */
  owner?: boolean;
  /** Null when the device's scope was not read (no device, or not usable by this account). */
  consentReach: ConsentReach | null;
  startingWorkNotice: string;
}

const pathOf = (orgId: string, id: string) =>
  `/api/v1/orgs/${encodeURIComponent(orgId)}/conversations/${encodeURIComponent(id)}/permissions`;

/** Read the authoritative direct view, only after conversation ownership is known. */
export const getConversationPermissions = (orgId: string, id: string, signal?: AbortSignal) =>
  apiFetch<ConversationPermissions>(pathOf(orgId, id), { ...(signal ? { signal } : {}) });

/** A successful write returns only a revision; callers must read the authoritative view again. */
export const setConversationPermissions = (
  orgId: string,
  id: string,
  body: PermissionPatch,
  signal?: AbortSignal,
) =>
  apiFetch<{ revision: number }>(pathOf(orgId, id), {
    method: "PATCH",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

type PermissionPreviewResponse =
  | (PermissionPreview & { devicePolicy: "selected" })
  | { devicePolicy: "none"; allowedProfiles: PermissionProfile[] };

/** Metadata only: this endpoint never provisions or probes the selected device. */
export const getPermissionPreview = async (
  orgId: string,
  deviceId: string,
  project?: string,
  signal?: AbortSignal,
): Promise<PermissionPreview> => {
  const query = new URLSearchParams({ deviceId });
  if (project !== undefined) query.set("project", project);
  const preview = await apiFetch<PermissionPreviewResponse>(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/conversation-permission-preview?${query}`,
    { ...(signal ? { signal } : {}) },
  );
  if (preview.devicePolicy === "none") throw new Error("Expected a device permission preview");
  return preview;
};
