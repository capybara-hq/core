import type { Channel, ChannelTarget, OutboundMessage } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { secretValues } from "../../config/fields.js";
import type { ConsumedEvents } from "../../db/kernel-schema.js";
import { enabledExtensionsQuery } from "../../extensions/enabled.js";
import { createRedactor } from "../../log.js";
import { readOrgSettings } from "../../orgs/settings.service.js";
import { bindChannelConfig } from "../broker.js";
import { adaptTarget, adaptToFeatures } from "../features.js";
import type { EventRefusal } from "../lark-codec.js";
import type { ChannelLocale } from "../phrases.js";
import { notFound } from "./access.js";
import {
  assertEnabled,
  channelEntry,
  parseConfig,
  readSecrets,
  reportSecrets,
  setDeep,
} from "./config.js";
import {
  type ChannelConnectionRow,
  type ChannelConnectionsHost,
  type ChannelOutboundSession,
  type ChannelRuntime,
  FILE_CALL_TIMEOUT_MS,
  PLUGIN_CALL_TIMEOUT_MS,
} from "./types.js";

/**
 * Reads a live connection and its current extension and capability gates. Webhook, inbound jobs
 * and card actions recheck this result on every event, including with a cached runtime.
 */
export async function readConnectionRow(
  host: ChannelConnectionsHost,
  id: string,
): Promise<ChannelConnectionRow | undefined> {
  const db = host.db;
  const r = await db
    .selectFrom("channel_connections as c")
    .innerJoin("orgs", "orgs.id", "c.org_id")
    .select(({ exists, ref }) => [
      "c.id",
      "c.org_id",
      "c.plugin",
      "c.agent_id",
      "c.unbound_policy",
      "c.status",
      "c.inbound_mode",
      "c.tenant_id",
      exists(enabledExtensionsQuery(db, ref("c.org_id"), ref("c.plugin"))).as("plugin_enabled"),
    ])
    .where("c.id", "=", id)
    .where("c.deleted_at", "is", null)
    .where("orgs.deleted_at", "is", null)
    .executeTakeFirst();
  return (
    r && {
      id: r.id,
      orgId: r.org_id,
      plugin: r.plugin,
      agentId: r.agent_id,
      unboundPolicy: r.unbound_policy,
      status: r.status,
      inboundMode: r.inbound_mode,
      tenantId: r.tenant_id,
      pluginEnabled:
        Boolean(r.plugin_enabled) && (await host.availability.platformAllows("channel", r.plugin)),
    }
  );
}

/**
 * The extension implementation and full config a connection needs to run (decrypted secrets
 * included, validated against `connectionSchema`). Connection missing / deleted ->
 * `channel.not_found`; extension not loaded -> `extension.not_found`; not enabled in the org ->
 * `extension.not_enabled`; a platform capability pause -> `channel.provider_paused`; an invalid
 * stored config -> `extension.config_invalid`. Config values stay out of responses and logs.
 */
export async function loadRuntime(
  host: ChannelConnectionsHost,
  id: string,
): Promise<ChannelRuntime> {
  const row = await host.row(id);
  if (!row) throw notFound();
  if (!row.pluginEnabled) await host.assertProviderAvailable(row.plugin);
  const entry = channelEntry(host, row.plugin);
  const channel = entry.impl as Channel;
  if (!row.pluginEnabled) await assertEnabled(host, row.orgId, row.plugin);
  const stored = await host.db
    .selectFrom("channel_connections")
    .select("config")
    .where("id", "=", id)
    .where("org_id", "=", row.orgId)
    .executeTakeFirstOrThrow();
  const full = structuredClone(stored.config ?? {});
  for (const [p, v] of Object.entries(await readSecrets(host, row.orgId, id))) setDeep(full, p, v);
  const config = parseConfig(host, row.plugin, channel.connectionSchema, full);
  reportSecrets(host, channel.connectionSchema, config);
  bindChannelConfig(config, id, (refusal) => host.recordInbound(row.orgId, id, refusal));
  return { row, channel, config, inflight: entry.inflight };
}

/**
 * Transactional body of `recordInbound`: one refusal since the last successful delivery degrades
 * the connection. Keeps the count across recoveries, retaining only the latest 32 body-free
 * receipts.
 */
export async function recordInboundInTx(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  refusal?: EventRefusal,
): Promise<void> {
  const update = host.db
    .updateTable("channel_connections")
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null);
  if (!refusal) {
    await update
      .set({
        consumed_events: sql<string>`jsonb_set(consumed_events, '{degraded}', 'false'::jsonb)`,
      })
      .where(sql<boolean>`consumed_events @> '{"degraded":true}'::jsonb`)
      .execute();
    return;
  }
  const { consumed_events: previous } = await host.db
    .selectFrom("channel_connections")
    .select("consumed_events")
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const time = new Date().toISOString();
  const state: ConsumedEvents = {
    count: (previous?.count ?? 0) + 1,
    lastSeen: time,
    reason: refusal.reason,
    degraded: true,
    history: [
      ...(previous?.history ?? []).slice(-31),
      { messageId: refusal.messageId, reason: refusal.reason, time },
    ],
  };
  await update.set({ consumed_events: JSON.stringify(state) }).executeTakeFirstOrThrow();
}

/**
 * The outbound session: decrypts the connection config once, then sends / edits messages through
 * the extension (15 s per call; `sendFile` 120 s). Targets and messages are first adapted to the
 * channel's `features` (cards become text without card support, `threadId` is dropped without
 * threads, Ruling A33, see features.ts). A delivery job reuses it for the whole job; `redact`
 * masks the connection's secrets (applied to extension errors before they go to `last_error`).
 * `sendFile` is present iff the extension implements it and declares `features.files`.
 */
export async function createOutboundSession(
  host: ChannelConnectionsHost,
  connectionId: string,
): Promise<ChannelOutboundSession> {
  const { row, channel, config } = await host.runtime(connectionId);
  // The language handed to the extension with each send / update (Ruling A22): the recipient's
  // when the caller gives it (IM language is per person, run context spec §3.4), else the org's.
  const { locale } = await readOrgSettings(host.db, row.orgId);
  const sendFile = channel.features.files !== undefined ? channel.sendFile : undefined;
  const effect = async <T>(run: () => Promise<T>): Promise<T> => {
    await host.assertProviderAvailable(row.plugin);
    return run();
  };
  return {
    ...(sendFile !== undefined && {
      sendFile: (target, file, idempotencyKey, to = locale) =>
        effect(() =>
          sendFile.call(channel, {
            config,
            target: adaptTarget(channel.features, target),
            file,
            signal: AbortSignal.timeout(FILE_CALL_TIMEOUT_MS),
            locale: to,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          }),
        ),
    }),
    row,
    features: channel.features,
    redact: createRedactor(secretValues(channel.connectionSchema, config), 4),
    send: (target, message, idempotencyKey, to = locale) =>
      effect(() =>
        channel.send({
          config,
          ...adaptToFeatures(channel.features, target, message, to),
          signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
          locale: to,
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        }),
      ),
    update: (target, messageId, message, idempotencyKey, to = locale) =>
      effect(() =>
        channel.update({
          config,
          ...adaptToFeatures(channel.features, target, message, to),
          messageId,
          signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
          locale: to,
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        }),
      ),
  };
}

/**
 * Sends one message through the connection's extension (inbound replies: bind cards, fixed
 * phrases, card-action notes); `idempotencyKey` is passed through as is, `locale` is the
 * recipient's language (else the org's).
 */
export async function sendMessage(
  host: ChannelConnectionsHost,
  connectionId: string,
  target: ChannelTarget,
  message: OutboundMessage,
  idempotencyKey?: string,
  locale?: ChannelLocale,
): Promise<{ messageId: string }> {
  return (await host.outbound(connectionId)).send(target, message, idempotencyKey, locale);
}
