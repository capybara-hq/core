import type { AuditFilters } from "../audit-filters";
import { listPluginInstalls } from "../catalog";
import { listExtensionPointDefaults } from "../extensions";
import { listInvitations } from "../members";
import { getModelsCatalog, listOrgPurposes, listPurposeAvailability } from "../models";
import { listOrgNetworkAllowances } from "../org-network";
import { getOrgSecurity } from "../org-security";
import { getOrgSettings } from "../org-settings";
import { getDeletionPreview, listOrgAudit, listOrgAuditActors, listServiceTokens } from "../orgs";
import type { NoFilters, PagedArgs } from "../paged-url";
import { getOrgFilePreviewers } from "../previewers";
import { defineQuery } from "./define";
import { keys } from "./keys";

export const deletionPreviewQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).deletionPreview(),
    fn: () => getDeletionPreview(orgId),
    freshness: "unclassified",
  });

/** The org's settings (`/settings/organization` and `/settings/sandbox` share it). */
export const orgSettingsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).orgSettings(),
    fn: () => getOrgSettings(orgId),
    freshness: "orgConfig",
  });

/** A page of the org's invitations, newest first (admins only; `usePagedQuery`). */
export const invitationsQuery = (orgId: string, args: PagedArgs<NoFilters>) =>
  defineQuery({
    key: keys.org(orgId).invitationsPage(args),
    fn: () => listInvitations(orgId, args),
    freshness: "orgConfig",
  });

/** The org's model purposes (`{ purposes }`). */
export const orgPurposesQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).orgPurposes(),
    fn: () => listOrgPurposes(orgId),
    freshness: "orgConfig",
  });

/** Whether each purpose has a usable model (`{ purposes }`): the agent form's gate for tools. */
export const purposeAvailabilityQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).purposeAvailability(),
    fn: () => listPurposeAvailability(orgId),
    freshness: "orgConfig",
  });

/** The org's file previewers (`{ items }`). */
export const orgFilePreviewersQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).orgFilePreviewers(),
    fn: () => getOrgFilePreviewers(orgId),
    freshness: "orgConfig",
  });

/** The org's `org-default` extension points and their default providers (`{ points }`; admins). */
export const extensionPointDefaultsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).extensionPointDefaults(),
    fn: () => listExtensionPointDefaults(orgId),
    freshness: "orgConfig",
  });

/** The plugins installed in the org (`{ installs }`). */
export const pluginInstallsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).pluginInstalls(),
    fn: () => listPluginInstalls(orgId),
    freshness: "orgConfig",
  });

/** The org's service tokens (`{ tokens }`). */
export const serviceTokensQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).serviceTokens(),
    fn: () => listServiceTokens(orgId),
    freshness: "mine",
  });

/**
 * A page of the org's audit log under its filters (org admins, `/settings/audit`; table
 * pagination spec §2.3, read by `usePagedQuery`). Other members and agents write it, so it is
 * `live`.
 */
export const orgAuditQuery = (orgId: string, args: PagedArgs<AuditFilters>) =>
  defineQuery({
    key: keys.org(orgId).orgAudit(args),
    fn: () => listOrgAudit(orgId, args),
    freshness: "live",
  });

/** Who acted in the org's audit log: the Actor filter's options. */
export const orgAuditActorsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).orgAuditActors(),
    fn: () => listOrgAuditActors(orgId),
    freshness: "live",
  });

/** The org's model catalog (`{ providers }`, org admins): every model with the org's switch. */
export const modelsCatalogQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).modelsCatalog(),
    fn: () => getModelsCatalog(orgId),
    freshness: "orgConfig",
  });

/** The org's internal endpoints, read-only for org admins (`/settings/organization`). */
export const orgNetworkAllowancesQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).networkAllowances(),
    fn: () => listOrgNetworkAllowances(orgId),
    freshness: "orgConfig",
  });

/** The org's security settings with one page of the tool policies (`usePagedQuery`). */
export const orgSecurityQuery = (orgId: string, args: PagedArgs<NoFilters>) =>
  defineQuery({
    key: keys.org(orgId).orgSecurityPage(args),
    fn: () => getOrgSecurity(orgId, args),
    freshness: "orgConfig",
  });
