import type { AvatarValue } from "@capybara-hq/design";
import type {
  AgentAvatar,
  AgentDefinitionInput,
  AgentVisibility,
  PendingConnector,
} from "./agents";
import { apiFetch } from "./api";
import type { ToolPolicy } from "./connectors";
import type { ModelRef } from "./conversations";
import type { Member } from "./members";
import { type Page, type PagedArgs, pageQueryOf } from "./paged-url";

/**
 * Every org's agents and connectors for the super admin (`/api/v1/admin/agents`,
 * `/api/v1/admin/connectors`; kernel `admin/admin-agents.controller.ts`,
 * `admin/admin-connectors.controller.ts`; spec 2026-11-10-admin-agents-connectors §3, §4.1). The
 * kernel decides who may call them; hiding them in the UI is only a convenience.
 */

/** One row of the cross-org agent list (kernel `AdminAgentRow`). */
export interface AdminAgentRow {
  id: string;
  orgId: string;
  orgName: string;
  /** The current version's name. */
  name: string;
  /** The stored avatar: an upload is served only from the org's own route. */
  avatar: AgentAvatar;
  ownerAccountId: string;
  ownerName: string;
  ownerAvatarUrl: string | null;
  needsReassignment: boolean;
  visibility: AgentVisibility;
  createdFrom: { templateId: string; name: string | null } | null;
  /** How many of the skills on in its org it turns off (builtin and shared ones never count). */
  skillsOff: number;
  updatedAt: string;
}

/** The read-only agent detail (kernel `AdminAgentDetail`): quick actions by label only. */
export interface AdminAgentDetail extends AdminAgentRow {
  profile: { description: string | null; quickActions: { label: string }[] };
  memberIds: string[] | null;
  /** The current version's definition, instructions included. */
  definition: AgentDefinitionInput & {
    fallback: ModelRef | null;
    pendingConnectors?: PendingConnector[];
  } & Record<string, unknown>;
  /** How many versions the agent has. */
  versions: number;
  createdAt: string;
  /** The skills it has by name: the org's skills it does not turn off, and its own (`agent`). */
  skills: { id: string; name: string; scope: "org" | "agent" }[];
  /** The org's live connectors it uses (all but those it turns off entirely), by name. */
  connectors: AdminAgentConnector[];
}

/** One connector an agent uses, as the admin agent detail lists it (kernel `AdminAgentConnector`). */
export interface AdminAgentConnector {
  id: string;
  name: string;
  slug: string;
  status: "active" | "disabled";
  /** `needs_config` while the org input its auth needs is absent: it is never called then. */
  setup: "ready" | "needs_config";
  /** Its template's or plugin's icon on the admin routes; null: none (the initial stands in). */
  icon: string | null;
}

/** A page of every org's agents by number (no snapshot). */
export type AdminAgentsPage = Page<AdminAgentRow>;

/** One row of the cross-org connector list (kernel `AdminConnectorRow`). */
export interface AdminConnectorRow {
  id: string;
  orgId: string;
  orgName: string;
  name: string;
  slug: string;
  /** The connector extension (`mcp`, `openapi`, …). */
  connector: string;
  status: "active" | "disabled";
  platformTemplateId: string | null;
  /** The platform connector template's name; null when it is gone. */
  templateName: string | null;
  catalogItemId: string | null;
  toolCount: number;
  toolsSyncedAt: string | null;
  /** Null: the kernel created it as no person (a plugin scope sync). */
  createdBy: string | null;
  createdByName: string | null;
  createdByAvatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The read-only connector detail (kernel `AdminConnectorDetail`): never a credential, nor whether a
 * member has one.
 */
export interface AdminConnectorDetail extends AdminConnectorRow {
  /** Large text fields as their size and sha256 only. */
  endpoint: unknown;
  auth: { type: string; ownership: "org" | "personal" | null };
  tools: {
    name: string;
    title: string | null;
    status: "enabled" | "disabled" | "pending_review";
    defaultPolicy: ToolPolicy;
  }[];
}

/** A page of every org's connectors by number (no snapshot). */
export type AdminConnectorsPage = Page<AdminConnectorRow>;

/** The agent list's filters as the address holds them (`""`: none). */
export type AdminAgentFilters = { orgId: string; q: string };
export const ADMIN_AGENT_BLANK: AdminAgentFilters = { orgId: "", q: "" };

/** The connector list's filters (`status`: `active`, `disabled` or `""`). */
export type AdminConnectorFilters = { orgId: string; status: string; q: string };
export const ADMIN_CONNECTOR_BLANK: AdminConnectorFilters = { orgId: "", status: "", q: "" };

/** The status filter an address names (anything but a known status is no filter). */
export const connectorStatusOf = (v: string): "active" | "disabled" | "" =>
  v === "active" || v === "disabled" ? v : "";

const agentPath = (id: string) => `/api/v1/admin/agents/${encodeURIComponent(id)}`;
const connectorPath = (id: string) => `/api/v1/admin/connectors/${encodeURIComponent(id)}`;

/** A page of every org's agents under the filters (table pagination spec §2.3). */
export const listAdminAgents = (args: PagedArgs<AdminAgentFilters>) =>
  apiFetch<AdminAgentsPage>(`/api/v1/admin/agents?${pageQueryOf(args)}`);

export const getAdminAgent = (id: string) => apiFetch<{ agent: AdminAgentDetail }>(agentPath(id));

export const transferAdminAgent = (id: string, accountId: string) =>
  apiFetch<{ agent: AdminAgentDetail }>(`${agentPath(id)}/owner`, {
    method: "POST",
    body: JSON.stringify({ accountId }),
  });

export const deleteAdminAgent = (id: string) => apiFetch<void>(agentPath(id), { method: "DELETE" });

/** The members of any org (the owner transfer's picker). */
export const listAdminOrgMembers = (orgId: string) =>
  apiFetch<{ members: Member[] }>(`/api/v1/admin/orgs/${encodeURIComponent(orgId)}/members`);

/** A page of every org's connectors under the filters (an unknown status is no filter). */
export const listAdminConnectors = (args: PagedArgs<AdminConnectorFilters>) =>
  apiFetch<AdminConnectorsPage>(
    `/api/v1/admin/connectors?${pageQueryOf({
      ...args,
      filters: { ...args.filters, status: connectorStatusOf(args.filters.status) },
    })}`,
  );

export const getAdminConnector = (id: string) =>
  apiFetch<{ connector: AdminConnectorDetail }>(connectorPath(id));

export const setAdminConnectorStatus = (id: string, status: "active" | "disabled") =>
  apiFetch<{ connector: AdminConnectorDetail }>(connectorPath(id), {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });

export const deleteAdminConnector = (id: string) =>
  apiFetch<void>(connectorPath(id), { method: "DELETE" });

/**
 * The avatar the admin console draws for an agent of any org: a preset as itself, a theme preset
 * (its public asset URL) and a migrated external URL as the image; an upload is served only from
 * the org's own route (members only), so it falls back to the name's initial.
 */
export function adminAvatarValue(avatar: AgentAvatar): AvatarValue {
  if (avatar === null || avatar.kind === "upload") return null;
  if (avatar.kind === "preset") return { kind: "preset", id: avatar.id };
  return { kind: "image", src: avatar.url };
}
