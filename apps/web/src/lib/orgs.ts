import type { AuditActors, AuditPage } from "./admin";
import { apiFetch } from "./api";
import { type AuditFilters, auditSearchOf } from "./audit-filters";
import type { PagedArgs } from "./paged-url";

const org = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}`;

/**
 * Leave the organization (`POST …/leave`, any member; the last owner gets 409 `org.last_owner`).
 * The kernel offboards the member, which ends every session of the account: sign in again after.
 */
export const leaveOrg = (orgId: string) =>
  apiFetch<void>(`${org(orgId)}/leave`, { method: "POST" });

export type DeletionPreview = { count: number; revision: string };
export const getDeletionPreview = (orgId: string) =>
  apiFetch<DeletionPreview>(`${org(orgId)}/deletion-preview`);

/** Delete the organization (`org.delete`, owners only; a soft delete). */
export const deleteOrg = ({ orgId, preview }: { orgId: string; preview: DeletionPreview }) =>
  apiFetch<void>(org(orgId), { method: "DELETE", body: JSON.stringify(preview) });

export type ServiceTokenRole = "guest" | "member" | "admin";
export const SERVICE_TOKEN_ROLES = ["guest", "member", "admin"] as const;

/** `GET …/service-tokens` item (`org.tokens.manage`, admins, web sessions only). */
export interface ServiceToken {
  id: string;
  name: string;
  role: ServiceTokenRole | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export const listServiceTokens = (orgId: string) =>
  apiFetch<{ tokens: ServiceToken[] }>(`${org(orgId)}/service-tokens`);

/** Create a service token (role at most the actor's; the kernel re-checks). The token is returned once. */
export const createServiceToken = (
  orgId: string,
  input: { name: string; role: ServiceTokenRole; expiresAt?: string },
) =>
  apiFetch<{ token: string; record: ServiceToken }>(`${org(orgId)}/service-tokens`, {
    method: "POST",
    body: JSON.stringify(input),
  });

export const revokeServiceToken = (orgId: string, tokenId: string) =>
  apiFetch<void>(`${org(orgId)}/service-tokens/${encodeURIComponent(tokenId)}`, {
    method: "DELETE",
  });

/**
 * A page of the org's audit log (`org.update`, admins) under the filters; a time preset becomes
 * `from` as the read runs (`auditSearchOf`).
 */
export const listOrgAudit = (orgId: string, args: PagedArgs<AuditFilters>) =>
  apiFetch<AuditPage>(`${org(orgId)}/audit?${auditSearchOf(args, Date.now())}`);

/** Who acted in the org's audit log (the Actor filter). */
export const listOrgAuditActors = (orgId: string) =>
  apiFetch<AuditActors>(`${org(orgId)}/audit/actors`);
