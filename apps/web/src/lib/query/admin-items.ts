import {
  type AdminAgentFilters,
  type AdminConnectorFilters,
  getAdminAgent,
  getAdminConnector,
  listAdminAgents,
  listAdminConnectors,
  listAdminOrgMembers,
} from "../admin-items";
import type { PagedArgs } from "../paged-url";
import { defineQuery } from "./define";
import { keys } from "./keys";

// Every org's agents and connectors for the super admin (spec 2026-11-10-admin-agents-connectors
// §3, §5): deployment data, fresh for `deployment`. Hook-free (server layouts prefetch through
// these); the writes are in `admin-items-mutations.ts`.

const d = () => keys.deployment();

/** A page of every org's agents under the filters (`usePagedQuery`; each its own entry). */
export const adminAgentsQuery = (args: PagedArgs<AdminAgentFilters>) =>
  defineQuery({
    key: d().adminAgents(args),
    fn: () => listAdminAgents(args),
    freshness: "deployment",
  });

/** One agent of any org (`agent.not_found` is the page's not-found). */
export const adminAgentQuery = (id: string) =>
  defineQuery({
    key: d().adminAgent(id),
    fn: () => getAdminAgent(id).then((r) => r.agent),
    freshness: "deployment",
  });

/** The members of one org (`{ members }`, anonymous guests included: the picker leaves them out). */
export const adminOrgMembersQuery = (orgId: string) =>
  defineQuery({
    key: d().adminOrgMembers(orgId),
    fn: () => listAdminOrgMembers(orgId),
    freshness: "deployment",
  });

/** A page of every org's connectors under the filters (`usePagedQuery`). */
export const adminConnectorsQuery = (args: PagedArgs<AdminConnectorFilters>) =>
  defineQuery({
    key: d().adminConnectors(args),
    fn: () => listAdminConnectors(args),
    freshness: "deployment",
  });

/** One connector of any org, without its credentials (`connector.not_found`: not-found). */
export const adminConnectorQuery = (id: string) =>
  defineQuery({
    key: d().adminConnector(id),
    fn: () => getAdminConnector(id).then((r) => r.connector),
    freshness: "deployment",
  });
