import { apiFetch } from "./api";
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
  policy: OrgToolPolicy;
  unattendedPolicy: OrgToolPolicy;
};

type Layer<T> = { configured: T | null; platform: T; effective: T; source: SecuritySource };

export interface OrgSecurityView {
  revision: string;
  allowedProfiles: Layer<PermissionProfile[]>;
  projectReach: Layer<ProjectReach> & { limitingLayer: "platform" | "org" };
  gitPushDenials: string[];
  tools: SecurityTool[];
  nextCursor: string | null;
}

export interface OrgSecurityPatch {
  expectedRevision: string;
  confirmation?: string;
  allowedProfiles?: PermissionProfile[] | null;
  projectReach?: ProjectReach | null;
  tools?: Omit<SecurityTool, "source">[];
  gitPush?: { target: string; denied: boolean }[];
}

const path = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/settings/security`;
export const getOrgSecurity = (orgId: string, cursor?: string) =>
  apiFetch<OrgSecurityView>(
    cursor === undefined ? path(orgId) : `${path(orgId)}?cursor=${encodeURIComponent(cursor)}`,
  );

export const updateOrgSecurity = (orgId: string, patch: OrgSecurityPatch) =>
  apiFetch<{ revision: string }>(path(orgId), { method: "PATCH", body: JSON.stringify(patch) });
