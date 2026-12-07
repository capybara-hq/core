import { apiFetch } from "./api";
import { type NoFilters, type PagedArgs, pageQueryOf } from "./paged-url";
import type { PermissionProfile } from "./permissions";

export type ProjectReach = "workspace" | "paths" | "machine";
export type OrgToolPolicy = "allow" | "ask" | "deny";
export type SecuritySource = "env" | "file" | "nacos" | "db" | "default";
export type SecurityToolSource =
  | "builtin"
  | "connector"
  | "extension"
  | "operation"
  | "unavailable";
export type SecurityTool = {
  toolKey: string;
  source: SecurityToolSource;
  defaultPolicy?: "allow" | "ask";
  policy: OrgToolPolicy;
  unattendedPolicy: OrgToolPolicy;
};

type Layer<T> = { configured: T | null; platform: T; effective: T; source: SecuritySource };

export interface OrgSecurityView {
  revision: string;
  allowedProfiles: Layer<PermissionProfile[]>;
  projectReach: Layer<ProjectReach> & { limitingLayer: "platform" | "org" };
  gitPushDenials: string[];
  /** One page of the tool policies by tool key (the rest of the page's fields as `Page`). */
  items: SecurityTool[];
  page: number;
  size: number;
  total: number;
  totalCapped: boolean;
}

export interface OrgSecurityPatch {
  expectedRevision: string;
  confirmation?: string;
  allowedProfiles?: PermissionProfile[] | null;
  projectReach?: ProjectReach | null;
  tools?: Pick<SecurityTool, "toolKey" | "policy" | "unattendedPolicy">[];
  gitPush?: { target: string; denied: boolean }[];
}

const path = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/settings/security`;
/** The ceilings and one page of the tool policies by number (no snapshot). */
export const getOrgSecurity = (orgId: string, args: PagedArgs<NoFilters>) =>
  apiFetch<OrgSecurityView>(`${path(orgId)}?${pageQueryOf(args)}`);

export const updateOrgSecurity = (orgId: string, patch: OrgSecurityPatch) =>
  apiFetch<{ revision: string }>(path(orgId), { method: "PATCH", body: JSON.stringify(patch) });
