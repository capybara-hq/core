import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import type { AccountAvatar } from "../../identity/account-avatar.js";
import type { EnableTarget } from "../enable-targets.js";

export type CatalogRequestKind = "access" | "import" | "enable" | "connector_setup";
export type CatalogRequestStatus = "pending" | "approved" | "rejected" | "cancelled";

/** A pending connector a `connector_setup` request waits for (ruling P4-T6-5). */
export interface SetupRequestConnector {
  /** The agent's `pendingConnectors[].key` (the bind route's `:key`). */
  key: string;
  label: string;
  /** `template`: made from a platform connector template; `needs`: a hand-configured one. */
  kind: "template" | "needs";
  /**
   * What configures it, so an org admin acts from the request without opening the agent (fix
   * round 1): `template.id` is the platform connector template's id (pick an org connector made
   * from it, or `POST connector-templates/:id/connectors`), `displayName` its display name (null
   * once the template row is gone); `needs` the protocol (the connector kind to pick), the endpoint
   * and the tools of the hand-configured connector the template recorded.
   */
  source:
    | { template: { id: string; displayName: LocalizedName | null } }
    | { needs: { protocol: "mcp" | "openapi"; endpoint: string; tools: string[] } };
  /** The tool names the agent takes once bound; null = all of the connector's tools. */
  tools: string[] | null;
  /** The tool names the entry tightens a policy for (names only, sorted). */
  policies: string[];
}

/**
 * A catalog request (spec §5.1): the inbox's `catalog_request` (pending `enable` and
 * `connector_setup` requests, for the org admins) and `catalog_request_decided` (the requester's
 * decided requests), and the super admin's list (`access` and `import`). `item` is null for an
 * `import` request until its confirm writes the item, and always for `connector_setup`; `entry` is
 * the marketplace entry of an `import` request. A `connector_setup` request (ruling P4-7) names its
 * agent (`agent`) and what it still waits for (`connectors`); both are null for other kinds.
 */
export interface CatalogRequestView {
  id: string;
  orgId: string;
  orgName: string;
  kind: CatalogRequestKind;
  item: { id: string; name: string; displayName: LocalizedName | null } | null;
  entry: { marketplaceId: string | null; name: string; version: string | null } | null;
  /**
   * The agent of a `connector_setup` request: its current name, `deleted` once soft-deleted (the
   * request is then cancelled). Null for other kinds.
   */
  agent: { id: string; name: string; deleted: boolean } | null;
  /**
   * The pending connectors a `connector_setup` request waits for, with their labels from the
   * agent's current version (keys it no longer has are left out; empty once closed). Null for
   * other kinds.
   */
  connectors: SetupRequestConnector[] | null;
  /**
   * An `enable` request's switch (`target`), what the member pointed at (`subject`, the target
   * itself for a legacy request), the target's name and display name (a component's, a
   * connector's, an extension's or model's own name; null once gone) and why a switch change
   * cancelled it (`target_changed`, else null). Null for other kinds.
   */
  enable: EnableRequestView | null;
  status: CatalogRequestStatus;
  note: string;
  /** The optional reason of a rejection. */
  reason: string | null;
  requestedBy: string | null;
  /** The requester's display name (null if the account is deleted). */
  requestedByName: string | null;
  /** The requester's avatar URL (null: none, or the account is gone). */
  requestedByAvatarUrl: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The prepared import of an approved `import` request that is not confirmed yet. */
  stagingId: string | null;
  createdAt: string;
}

/** The `enable` fields of a {@link CatalogRequestView}. */
export interface EnableRequestView {
  target: EnableTarget;
  subject: EnableTarget;
  name: string | null;
  displayName: LocalizedName | null;
  cancelReason: "target_changed" | null;
}

/** A member's point-of-use enable request (`POST /orgs/:orgId/catalog-requests/enable`). */
export interface EnableRequestInput {
  subject: EnableTarget;
  note?: string | undefined;
}

/**
 * An org admin's decision: the request, and `needs_another_switch` when approving turned the
 * requested switch on but the member's item still needs another switch (the request is then
 * cancelled so the member asks for it).
 */
export interface OrgDecisionResult {
  request: CatalogRequestView;
  notice: "needs_another_switch" | null;
}

/** A decision: approve, or reject with an optional reason the requester sees. */
export interface CatalogDecision {
  approve: boolean;
  reason?: string | undefined;
}

/** Maximum number of requests returned in a single list query. */
export const CATALOG_REQUESTS_LIST_MAX = 200;

export interface ItemRequestInput {
  kind: "access" | "enable";
  note?: string | undefined;
}

export interface ImportRequestInput {
  marketplaceId: string;
  name: string;
  version: string;
  note?: string | undefined;
}

export type DecisionSide = { orgId: string } | { deployment: true; grantItem?: string };

export interface PendingDeploymentRow {
  kind: CatalogRequestKind;
  status: CatalogRequestStatus;
  marketplace_id: string | null;
  entry_name: string | null;
  entry_version: string | null;
  staging_id: string | null;
}

export type RequestRow = {
  id: string;
  org_id: string;
  org_name: string;
  kind: CatalogRequestKind;
  agent_id: string | null;
  pending_keys: string[] | null;
  agent_deleted_at: Date | null;
  agent_definition: unknown;
  item_id: string | null;
  name: string | null;
  display_name: LocalizedName | null;
  marketplace_id: string | null;
  entry_name: string | null;
  entry_version: string | null;
  status: CatalogRequestStatus;
  note: string;
  reason: string | null;
  requested_by: string | null;
  requested_by_name: string | null;
  requester_avatar: AccountAvatar | null;
  requester_sso_avatar_url: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  staging_id: string | null;
  detail: unknown;
  created_at: Date;
};

/** The name of an enable request's target. */
export interface EnableName {
  name: string | null;
  displayName: LocalizedName | null;
}
