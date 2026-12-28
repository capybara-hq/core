import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { z } from "zod";
import { getPath } from "../../config/fields.js";
import { queryEnabledPlugins } from "../../ctx/create-ctx.js";
import { createSecrets } from "../../ctx/secrets.js";
import { ApiError } from "../../errors.js";
import type { GuideAck } from "../../extensions/plugin-guides.js";
import { audit } from "../../identity/audit.js";
import type { OrgRole } from "../../orgs/roles.js";
import { assertAgent, buildConnectionView, liveConnections, notFound, viewOf } from "./access.js";
import {
  assertEnabled,
  assertModeFields,
  assertWebhookAvailable,
  deleteDeep,
  parseConfig,
  readSecrets,
  reportSecrets,
  secretPaths,
  setDeep,
  splitConfig,
  verifyCredentials,
} from "./config.js";
import {
  CHANNEL_CHANGED_TOPIC,
  type ChannelConnectionDbRow,
  type ChannelConnectionsHost,
  type ChannelConnectionView,
  COLUMNS,
  type CreateChannelInput,
  channelBackoffKey,
  channelFailsKey,
  connectionSecretKey,
  type InboundMode,
  type InsertConnectionTxArgs,
  type Obj,
  SECRETS_NAMESPACE,
  type UpdateChannelInput,
  type UpdateConnectionTxArgs,
} from "./types.js";

/** Broadcasts a change after commit; failures are only logged (holders recheck on lease renewal). */
export async function publishChanged(
  host: ChannelConnectionsHost,
  connectionId: string,
  reconnect: boolean,
): Promise<void> {
  try {
    await host.bus.publish(CHANNEL_CHANGED_TOPIC, { connectionId, reconnect });
  } catch (err) {
    host.log.warn("channel.changed publish failed", { connectionId, err });
  }
}

/**
 * After an org is deleted or disables a plugin, broadcasts `channel.changed { reconnect: true }`
 * for each affected connection so replicas holding long connections drop them immediately (the
 * periodic scan is the fallback). Failures are only logged.
 */
export async function notifyOrgChanged(
  host: ChannelConnectionsHost,
  orgId: string,
  plugin?: string,
): Promise<void> {
  let q = host.db
    .selectFrom("channel_connections")
    .select("id")
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null);
  if (plugin !== undefined) q = q.where("plugin", "=", plugin);
  let rows: { id: string }[];
  try {
    rows = await q.execute();
  } catch (err) {
    host.log.warn("cannot list channel connections to notify", { orgId, err });
    return;
  }
  for (const r of rows) await publishChanged(host, r.id, true);
}

/**
 * Creates a connection: the plugin must provide `channel@1` and be enabled in the org; config is
 * validated against `connectionSchema`; credentials are verified first so failures write nothing.
 */
export async function createConnection(
  host: ChannelConnectionsHost,
  orgId: string,
  input: CreateChannelInput,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<ChannelConnectionView> {
  const channel = host.channel(input.plugin);
  await assertEnabled(host, orgId, input.plugin);
  await host.assertProviderAvailable(input.plugin);
  const schema = channel.connectionSchema;
  const full = parseConfig(host, input.plugin, schema, input.config);
  const mode = input.inboundMode ?? "long_connection";
  if (mode === "webhook") assertWebhookAvailable(host, input.plugin);
  assertModeFields(host, input.plugin, schema, mode, full);
  await assertAgent(host, orgId, input.agentId);
  const verified = await verifyCredentials(channel, full);
  const id = randomUUID();
  const { plain, secrets } = splitConfig(schema, full);
  // The guide shown on the new-channel page: the plugin's current one for the picked mode.
  const guideAck = await host.guides.currentAck(input.plugin, "channel-connection", { mode });
  const row = await host.insertIn({
    orgId,
    id,
    input,
    plain,
    secrets,
    verified,
    guideAck,
    actorAccountId,
    actorTokenId,
    auditDetail,
  });
  reportSecrets(host, schema, full);
  await publishChanged(host, id, false);
  return buildConnectionView(host, row, new Set(Object.keys(secrets)));
}

/** Transactional body of `createConnection` (called inside `@Transactional` on the service). */
export async function insertConnectionInTx(
  host: ChannelConnectionsHost,
  a: InsertConnectionTxArgs,
): Promise<ChannelConnectionDbRow> {
  const { orgId, id, input, actorAccountId, actorTokenId } = a;
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
  await assertAgent(host, orgId, input.agentId);
  // Re-check member rules under the org lock: a demotion or the switch turned off since the
  // request's first check wins.
  await host.assertCanCreate(orgId, input, { accountId: actorAccountId, role });
  await assertEnabled(host, orgId, input.plugin);
  await host.assertProviderAvailable(input.plugin);
  if (Object.keys(a.secrets).length > 0) {
    await createSecrets(host.db, host.keyring, SECRETS_NAMESPACE).set(
      orgId,
      connectionSecretKey(id),
      JSON.stringify(a.secrets),
    );
  }
  const inserted = await host.db
    .insertInto("channel_connections")
    .values({
      id,
      org_id: orgId,
      plugin: input.plugin,
      name: input.name,
      agent_id: input.agentId,
      config: JSON.stringify(a.plain),
      unbound_policy: input.unboundPolicy ?? "bind",
      inbound_mode: input.inboundMode ?? "long_connection",
      process_display: input.processDisplay ?? null,
      bot_user_id: a.verified.botUserId,
      tenant_id: a.verified.tenantId,
      guide_ack: a.guideAck === null ? null : JSON.stringify(a.guideAck),
      created_by: actorAccountId,
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  await audit(host.db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "channel.created",
    target: id,
    detail: {
      plugin: input.plugin,
      agentId: input.agentId,
      inboundMode: input.inboundMode ?? "long_connection",
      ...a.auditDetail,
    },
  });
  return inserted;
}

/**
 * The read-only refusals of `createConnection` that need no write (the Platform tool's precheck):
 * the plugin provides a channel and is on in the org, the agent exists, and webhook inbound is
 * available when asked for.
 */
export async function checkCreate(
  host: ChannelConnectionsHost,
  orgId: string,
  input: Pick<CreateChannelInput, "plugin" | "agentId" | "inboundMode">,
): Promise<void> {
  host.channel(input.plugin);
  await assertEnabled(host, orgId, input.plugin);
  await host.assertProviderAvailable(input.plugin);
  if (input.inboundMode === "webhook") assertWebhookAvailable(host, input.plugin);
  await assertAgent(host, orgId, input.agentId);
}

/** The read-only refusals of `updateConnection` that need no write (the Platform tool's precheck). */
export async function checkUpdate(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  patch: UpdateChannelInput,
): Promise<void> {
  const current = await liveConnections(host.db, orgId).where("id", "=", id).executeTakeFirst();
  if (!current) throw notFound();
  if (patch.agentId !== undefined) await assertAgent(host, orgId, patch.agentId);
  if (patch.inboundMode === "webhook" && patch.inboundMode !== current.inbound_mode) {
    assertWebhookAvailable(host, current.plugin);
  }
}

interface RotatedConfig {
  schema: z.ZodTypeAny;
  full: Obj;
  plain: Obj;
  secrets: Obj;
}

async function rotateConnectionConfig(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  plugin: string,
  nextConfig: Record<string, unknown>,
): Promise<{
  rotated: RotatedConfig;
  verified: { botUserId: string; tenantId: string } | undefined;
  verifySkipped: boolean;
}> {
  const channel = host.channel(plugin);
  // Credential rotation remains available during a pause. Verification calls the provider only
  // when both the org's extension and the platform's channel capability allow it.
  const enabled =
    (await queryEnabledPlugins(host.db, orgId)).has(plugin) &&
    (await host.availability.platformAllows("channel", plugin));
  const schema = channel.connectionSchema;
  const before = await readSecrets(host, orgId, id);
  const next = structuredClone(nextConfig);
  for (const p of secretPaths(schema)) {
    const v = getPath(nextConfig, p);
    if (v === null) deleteDeep(next, p);
    else if (v === undefined && before[p] !== undefined) setDeep(next, p, before[p]);
  }
  const full = parseConfig(host, plugin, schema, next);
  const verified = enabled ? await verifyCredentials(channel, full) : undefined;
  return {
    rotated: { schema, full, ...splitConfig(schema, full) },
    verified,
    verifySkipped: !enabled,
  };
}

async function assertEffectiveModeFields(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  current: ChannelConnectionDbRow,
  patch: UpdateChannelInput,
  rotated: RotatedConfig | undefined,
): Promise<void> {
  // The fields the effective mode requires (spec §3): the new config, else the stored one.
  const schema = host.channel(current.plugin).connectionSchema;
  const full = rotated?.full ?? {
    ...(current.config ?? {}),
    ...(await readSecrets(host, orgId, id)),
  };
  assertModeFields(host, current.plugin, schema, patch.inboundMode ?? current.inbound_mode, full);
}

/**
 * A mode switch sets the platform app up for the new mode: the guide of that mode is the one on
 * the page. Only an ack without drift moves on: a drifted one stays until the person confirms
 * through guide-ack, so switching modes never clears the update notice (spec
 * 2026-11-09-setup-guides-v2-design.md §11).
 */
async function resolveModeSwitchGuideAck(
  host: ChannelConnectionsHost,
  current: ChannelConnectionDbRow,
  nextMode: InboundMode | undefined,
  modeChanged: boolean,
): Promise<GuideAck | null | undefined> {
  if (!modeChanged || nextMode === undefined) return undefined;
  const drifted = await host.guides.ackDrifted(
    current.plugin,
    "channel-connection",
    current.guide_ack ?? null,
  );
  if (drifted) return undefined;
  return host.guides.currentAck(current.plugin, "channel-connection", { mode: nextMode });
}

function shouldClearBackoff(
  hasRotated: boolean,
  patch: UpdateChannelInput,
  modeChanged: boolean,
): boolean {
  return (
    hasRotated ||
    patch.status === "active" ||
    (modeChanged && patch.inboundMode === "long_connection")
  );
}

/**
 * Updates name, agent, unbound policy, status, inbound mode, or rotates credentials (new config is
 * verified first so failures change nothing). Credential rotation still works while the plugin is
 * disabled in the org, skipping verification and returning `verifySkipped: true`.
 */
export async function updateConnection(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  patch: UpdateChannelInput,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<{ channel: ChannelConnectionView; verifySkipped: boolean }> {
  const current = await liveConnections(host.db, orgId).where("id", "=", id).executeTakeFirst();
  if (!current) throw notFound();
  const rotation =
    patch.config !== undefined
      ? await rotateConnectionConfig(host, orgId, id, current.plugin, patch.config)
      : undefined;
  const rotated = rotation?.rotated;
  const verified = rotation?.verified;
  const verifySkipped = rotation?.verifySkipped ?? false;
  const modeChanged = patch.inboundMode !== undefined && patch.inboundMode !== current.inbound_mode;
  if (modeChanged && patch.inboundMode === "webhook") assertWebhookAvailable(host, current.plugin);
  if (rotated || modeChanged) {
    await assertEffectiveModeFields(host, orgId, id, current, patch, rotated);
  }
  if (patch.agentId !== undefined) await assertAgent(host, orgId, patch.agentId);
  const guideAck = await resolveModeSwitchGuideAck(host, current, patch.inboundMode, modeChanged);
  const row = await host.updateIn({
    orgId,
    id,
    patch,
    rotated,
    verified,
    guideAck,
    actorAccountId,
    actorTokenId,
    auditDetail,
  });
  if (rotated) reportSecrets(host, rotated.schema, rotated.full);
  // New config, re-enabled, or back to long connection: clear backoff so the next scan connects.
  if (shouldClearBackoff(rotated !== undefined, patch, modeChanged)) {
    await host.redis
      .del(channelBackoffKey(id), channelFailsKey(id))
      .catch((err: unknown) => host.log.warn("cannot clear channel backoff", { err }));
  }
  // A mode switch also reconnects: the holder drops the long connection when going to webhook (F9).
  await publishChanged(
    host,
    id,
    rotated !== undefined || patch.status !== undefined || modeChanged,
  );
  return { channel: await viewOf(host, row), verifySkipped };
}

async function saveRotatedSecrets(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  rotatedSecrets: Obj,
): Promise<void> {
  const secrets = createSecrets(host.db, host.keyring, SECRETS_NAMESPACE);
  if (Object.keys(rotatedSecrets).length > 0) {
    await secrets.set(orgId, connectionSecretKey(id), JSON.stringify(rotatedSecrets));
  } else {
    await secrets.delete(orgId, connectionSecretKey(id));
  }
}

function buildUpdateValues(a: UpdateConnectionTxArgs) {
  const { patch, rotated, verified, guideAck } = a;
  return {
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.agentId !== undefined && { agent_id: patch.agentId }),
    ...(patch.unboundPolicy !== undefined && { unbound_policy: patch.unboundPolicy }),
    ...(patch.status !== undefined && { status: patch.status }),
    ...(patch.inboundMode !== undefined && { inbound_mode: patch.inboundMode }),
    ...(patch.processDisplay !== undefined && { process_display: patch.processDisplay }),
    ...(guideAck !== undefined && {
      guide_ack: guideAck === null ? null : JSON.stringify(guideAck),
    }),
    ...(rotated && { config: JSON.stringify(rotated.plain) }),
    // When verify was skipped, keep the existing bot id and tenant (once re-enabled, the extension
    // connects with the new credentials and inbound maps external people by the row's tenant).
    ...(verified && { bot_user_id: verified.botUserId, tenant_id: verified.tenantId }),
    ...((rotated || patch.status === "active") && { last_error: null }),
    updated_at: sql<Date>`now()`,
  };
}

/** Transactional body of `updateConnection` (called inside `@Transactional` on the service). */
export async function updateConnectionInTx(
  host: ChannelConnectionsHost,
  a: UpdateConnectionTxArgs,
): Promise<ChannelConnectionDbRow> {
  const { orgId, id, patch, rotated, actorAccountId, actorTokenId, auditDetail } = a;
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
  await host.assertCanChange(orgId, id, { accountId: actorAccountId, role }, patch);
  if (patch.agentId !== undefined) await assertAgent(host, orgId, patch.agentId);
  if (rotated) await saveRotatedSecrets(host, orgId, id, rotated.secrets);
  const updated = await host.db
    .updateTable("channel_connections")
    .set(buildUpdateValues(a))
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .returning(COLUMNS)
    .executeTakeFirst();
  if (!updated) throw notFound();
  // Can deliver again (re-enabled, or new credentials while active): conversations that fell
  // behind meanwhile are caught up by a job owed here (transactional outbox spec §3.1).
  if ((rotated || patch.status === "active") && updated.status === "active") {
    await host.jobs.oweResume(id, orgId, updated.updated_at);
  }
  await audit(host.db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "channel.updated",
    target: id,
    detail: {
      changed: [
        ...Object.keys(patch).filter(
          (k) => k !== "config" && patch[k as keyof UpdateChannelInput] !== undefined,
        ),
        ...(rotated ? ["config"] : []),
      ],
      ...auditDetail,
    },
  });
  return updated;
}

/**
 * Confirms the setup guide update: records the plugin's current channel-connection guide for the
 * connection's mode as the one it is set up with. `hash` is the drift hash of the guide the person
 * was shown; when the plugin has moved on since, 409 `channel.guide_changed` (show the new guide
 * first). A plugin without a guide, or whose item the org's catalog does not show -> 404
 * `catalog.guide_not_found`.
 */
export async function ackConnectionGuide(
  host: ChannelConnectionsHost,
  org: { orgId: string; role: OrgRole },
  id: string,
  hash: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<ChannelConnectionView> {
  const { orgId } = org;
  const current = await liveConnections(host.db, orgId).where("id", "=", id).executeTakeFirst();
  if (!current) throw notFound();
  // The guide read's visibility: an item the org's catalog does not show has no guide to ack.
  const ack = await host.guides.currentAck(current.plugin, "channel-connection", {
    mode: current.inbound_mode,
    org,
  });
  if (ack === null) {
    throw new ApiError("catalog.guide_not_found", "The plugin has no channel setup guide");
  }
  if (ack.hash !== hash) {
    throw new ApiError(
      "channel.guide_changed",
      "The plugin's setup guide changed since it was shown; review the new guide first",
    );
  }
  const row = await host.ackIn(orgId, id, ack, actorAccountId, actorTokenId, auditDetail);
  return viewOf(host, row);
}

/** Transactional body of `ackConnectionGuide` (called inside `@Transactional` on the service). */
export async function ackConnectionGuideInTx(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  ack: GuideAck,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<ChannelConnectionDbRow> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
  await host.assertCanChange(orgId, id, { accountId: actorAccountId, role }, "ack");
  const row = await host.db
    .updateTable("channel_connections")
    .set({ guide_ack: JSON.stringify(ack), updated_at: sql<Date>`now()` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .returning(COLUMNS)
    .executeTakeFirst();
  if (!row) throw notFound();
  await audit(host.db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "channel.guide_confirmed",
    target: id,
    detail: { guideId: ack.guideId, version: ack.version, ...auditDetail },
  });
  return row;
}

/** Soft-deletes a connection and its secrets in one transaction; notifies long-connection holders. */
export async function removeConnection(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  await host.removeIn(orgId, id, actorAccountId, actorTokenId, auditDetail);
  await publishChanged(host, id, true);
}

/** Transactional body of `removeConnection` (called inside `@Transactional` on the service). */
export async function removeConnectionInTx(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<void> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
  await host.assertCanChange(orgId, id, { accountId: actorAccountId, role }, "remove");
  const r = await host.db
    .updateTable("channel_connections")
    .set({ deleted_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (r.numUpdatedRows === 0n) throw notFound();
  await createSecrets(host.db, host.keyring, SECRETS_NAMESPACE).delete(
    orgId,
    connectionSecretKey(id),
  );
  await audit(host.db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "channel.deleted",
    target: id,
    ...(auditDetail !== undefined && { detail: auditDetail }),
  });
}
