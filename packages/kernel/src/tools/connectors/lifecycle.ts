import { sql } from "kysely";
import {
  cancelEnableRequestsOfConnector,
  settleEnableRequests,
} from "../../catalog/enable-requests.js";
import { pluginSwitchOff } from "../../catalog/plugin-connectors.js";
import { audit } from "../../identity/audit.js";
import type { WriteActor } from "../../identity/write-actor.js";
import { publishCapabilities } from "../../invalidation/audiences.js";
import { liveOrgOf, oweStaleEndpointListCore, readConnectorRow } from "./helpers.js";
import type { ConnectorsHost } from "./types.js";

/**
 * Disables a connector because its plugin was switched off in the org (spec §5 rule 8): endpoint
 * and credentials stay, and only an active connector is marked with `disabled_by_plugin_id` so a
 * later switch-on re-enables exactly what this disabled.
 */
export async function disableWithPluginInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  itemId: string,
): Promise<void> {
  await host.db
    .updateTable("connectors")
    .set(pluginSwitchOff(itemId))
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .execute();
  host.egress.fenceAfterCommit({ orgId, connectorId });
  publishCapabilities(host.hints, [orgId]);
  // Its plugin is its owning switch now: a pending request for the connector is stale.
  await cancelEnableRequestsOfConnector(
    host.db,
    host.hints,
    orgId,
    connectorId,
    null,
    "target_changed",
  );
}

/**
 * Re-enables a connector that the given plugin's switch-off disabled when the plugin is switched
 * back on. Connectors disabled manually by an org admin (no marker) stay disabled.
 */
export async function enableIfPluginDisabledInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  itemId: string,
): Promise<boolean> {
  await host.orgLock.lock(orgId);
  const app = await host.db
    .selectFrom("connectors")
    .select(["id", "auth", "platform_template_id"])
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .where("status", "=", "disabled")
    .where("disabled_by_plugin_id", "=", itemId)
    .forUpdate()
    .executeTakeFirst();
  if (!app) return false;
  await oweStaleEndpointListCore(host, orgId, app);
  await host.db
    .updateTable("connectors")
    .set({ status: "active", disabled_by_plugin_id: null, updated_at: sql`now()` })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .execute();
  publishCapabilities(host.hints, [orgId]);
  await settleEnableRequests(
    host.db,
    host.hints,
    orgId,
    { kind: "connector", id: connectorId },
    null,
  );
  return true;
}

/**
 * Disables or enables a connector on the platform's behalf (super admin): acquires the org row
 * lock, updates status, clears any plugin switch-off ownership, settles enable requests if
 * activated, and audits `connector.updated` with `via: "platform"`.
 */
export async function setStatusAsPlatformInCore(
  host: ConnectorsHost,
  connectorId: string,
  status: "active" | "disabled",
  actor: WriteActor,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const t = host.db;
  const orgId = await liveOrgOf(t, connectorId);
  await host.orgLock.lock(orgId);
  const app = await readConnectorRow(t, orgId, connectorId, true);
  if (status === "active" && app.status === "disabled") {
    await oweStaleEndpointListCore(host, orgId, app);
  }
  await t
    .updateTable("connectors")
    // The platform's explicit choice replaces a plugin switch-off's: a later plugin switch-on
    // leaves the connector as the platform set it.
    .set({ status, disabled_by_plugin_id: null, updated_at: sql`now()` })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .execute();
  if (status === "disabled") host.egress.fenceAfterCommit({ orgId, connectorId });
  if (status !== app.status) publishCapabilities(host.hints, [orgId]);
  if (status === "active" && app.status === "disabled") {
    await settleEnableRequests(
      t,
      host.hints,
      orgId,
      { kind: "connector", id: connectorId },
      actor.accountId,
      { ...(actor.tokenId !== undefined && { actorTokenId: actor.tokenId }) },
    );
  }
  await audit(t, {
    actorAccountId: actor.accountId,
    ...(actor.tokenId !== undefined && { actorTokenId: actor.tokenId }),
    orgId,
    action: "connector.updated",
    target: connectorId,
    detail: { ...auditDetail, status: { from: app.status, to: status }, via: "platform" },
  });
}

/** Deletes a connector on the platform's behalf (super admin). */
export async function removeAsPlatformInCore(
  host: ConnectorsHost,
  connectorId: string,
  actor: WriteActor,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const orgId = await liveOrgOf(host.db, connectorId);
  await host.orgLock.lock(orgId);
  await host.removeIn(orgId, connectorId, actor.accountId, actor.tokenId, undefined, {
    ...auditDetail,
    via: "platform",
  });
}

/** Soft-deletes a connector and clears all of its credentials (`connectors.manage`). */
export async function removeConnectorInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  await host.removeIn(orgId, connectorId, actorAccountId, actorTokenId, undefined, auditDetail);
}

/**
 * Soft-deletes a connector inside the caller's transaction (caller holds the org row lock): clears
 * credentials, removes tool grants, cancels enable requests, and audits `connector.deleted`.
 */
export async function removeInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string | null,
  actorTokenId?: string,
  reason?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const t = host.db;
  const app = await readConnectorRow(t, orgId, connectorId, true);
  await t
    .updateTable("connectors")
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .execute();
  publishCapabilities(host.hints, [orgId]);
  await cancelEnableRequestsOfConnector(
    t,
    host.hints,
    orgId,
    connectorId,
    actorAccountId,
    "connector_removed",
  );
  await host.credentials.clearConnector(orgId, connectorId);
  // Tool grants reference connector_id (soft delete does not cascade): delete them explicitly.
  await t
    .deleteFrom("tool_grants")
    .where("org_id", "=", orgId)
    .where("connector_id", "=", connectorId)
    .execute();
  await t.deleteFrom("conversation_tool_grants").where("connector_id", "=", connectorId).execute();
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.deleted",
    target: connectorId,
    detail: { slug: app.slug, ...(reason !== undefined && { reason }), ...auditDetail },
  });
}
