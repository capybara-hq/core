import { visibleTo } from "../../agents/agent-lookup.js";
import { secretScalars } from "../../config/fields.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { can } from "../../orgs/roles.js";
import { membersConnectChannels, readOrgSettings } from "../../orgs/settings.service.js";
import { webhookUrlOf } from "../webhook-url.js";
import { readSecrets, secretPaths, webhookBaseOf } from "./config.js";
import {
  type ChannelCaller,
  type ChannelConnectionDbRow,
  type ChannelConnectionsHost,
  type ChannelConnectionView,
  COLUMNS,
  type CreateChannelInput,
  connectionSecretKey,
  SECRETS_NAMESPACE,
  type UpdateChannelInput,
} from "./types.js";

export const notFound = () => new ApiError("channel.not_found", "Channel connection not found");

export const notOwner = (message: string) => new ApiError("channel.not_owner", message);

export const adminOnly = (field: string) =>
  new ApiError("channel.admin_only_field", `Only org admins set ${field}`, [{ path: field }]);

/** Whether the caller manages every connection of the org (an org admin). */
export const managesChannels = (caller: ChannelCaller): boolean =>
  can(caller.role, "channels.manage");

/**
 * A connection as a member sees one they did not make: who answers (when they see that agent) and
 * whether it works, never its config, secrets, callback URL, bot identity, setup record or error
 * text (`hasError` stays).
 */
export function memberView(
  view: ChannelConnectionView,
  agentVisible: boolean,
): ChannelConnectionView {
  const { consumedEvents: _private, ...visible } = view;
  return {
    ...visible,
    agentId: agentVisible ? view.agentId : null,
    lastError: null,
    config: {},
    secrets: [],
    webhookUrl: null,
    botUserId: null,
    tenantId: null,
    guideAck: null,
  };
}

/** Only `status: "disabled"`: the change a member may always make to their own connection. */
export function onlyDisables(patch: UpdateChannelInput): boolean {
  const set = Object.entries(patch).filter(([, v]) => v !== undefined);
  return set.length === 1 && patch.status === "disabled";
}

export function liveConnections(db: KernelSchemaDb, orgId: string) {
  return db
    .selectFrom("channel_connections")
    .select(COLUMNS)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null);
}

export async function assertAgent(
  host: Pick<ChannelConnectionsHost, "db">,
  orgId: string,
  agentId: string,
): Promise<void> {
  const a = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select("id")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!a) throw new ApiError("agent.not_found", "Agent not found");
}

/** Refuses an agent the account does not own in the org (`channel.not_owner`). */
export async function assertOwnAgent(
  host: Pick<ChannelConnectionsHost, "db">,
  orgId: string,
  agentId: string,
  accountId: string,
  current = false,
): Promise<void> {
  const a = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select("owner_account_id")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  // The connection's current agent was deleted: it is no longer theirs (disable and delete stay).
  if (!a && current) throw notOwner("The connection's agent is no longer one the member owns");
  if (!a) throw new ApiError("agent.not_found", "Agent not found");
  if (a.owner_account_id !== accountId) {
    throw notOwner("A member connects channels only to agents they own");
  }
}

/**
 * A member's create (no-op for an org admin): the org lets members connect channels, the agent is
 * theirs, and they set neither the unbound policy nor webhook inbound (the org default and long
 * connection apply).
 */
export async function assertCanCreate(
  host: ChannelConnectionsHost,
  orgId: string,
  input: Pick<CreateChannelInput, "agentId" | "unboundPolicy" | "inboundMode">,
  caller: ChannelCaller,
): Promise<void> {
  if (managesChannels(caller)) return;
  if (!membersConnectChannels(await readOrgSettings(host.db, orgId))) {
    throw new ApiError(
      "channel.member_connect_off",
      "This organization does not let members connect channels",
    );
  }
  if (input.unboundPolicy !== undefined) throw adminOnly("unboundPolicy");
  if (input.inboundMode === "webhook") throw adminOnly("inboundMode");
  await assertOwnAgent(host, orgId, input.agentId, caller.accountId);
}

/**
 * A member's change, guide ack or removal (no-op for an org admin), workspace nav spec §4.1:
 * - only a connection they made (`channel.not_owner`);
 * - removing it, or only disabling it (`{ status: "disabled" }`), is always allowed, also with
 *   the org's switch off and after its agent stopped being theirs;
 * - any other change or a guide ack needs the org's switch on (`channel.member_connect_off`)
 *   and the connection's current agent to be theirs (`channel.not_owner`); a new agent must be
 *   theirs too; the unbound policy and webhook inbound (turning it on, or leaving it) stay the
 *   admins' (`channel.admin_only_field`).
 * Runs in the controller / Platform precheck and again under the org lock in the write.
 */
export async function assertCanChange(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
  caller: ChannelCaller,
  change: UpdateChannelInput | "ack" | "remove",
): Promise<void> {
  if (managesChannels(caller)) return;
  const row = await liveConnections(host.db, orgId).where("id", "=", id).executeTakeFirst();
  if (!row) throw notFound();
  if (row.created_by !== caller.accountId) {
    throw notOwner("A member changes only the channel connections they made");
  }
  if (change === "remove" || (change !== "ack" && onlyDisables(change))) return;
  if (!membersConnectChannels(await readOrgSettings(host.db, orgId))) {
    throw new ApiError(
      "channel.member_connect_off",
      "This organization does not let members connect channels; a member may only disable or delete their connection",
    );
  }
  await assertOwnAgent(host, orgId, row.agent_id, caller.accountId, true);
  if (change === "ack") return;
  if (change.unboundPolicy !== undefined) throw adminOnly("unboundPolicy");
  if (change.inboundMode === "webhook") throw adminOnly("inboundMode");
  if (change.inboundMode !== undefined && row.inbound_mode === "webhook") {
    throw adminOnly("inboundMode");
  }
  if (change.agentId !== undefined) {
    await assertOwnAgent(host, orgId, change.agentId, caller.accountId);
  }
}

export function buildConnectionView(
  host: ChannelConnectionsHost,
  r: ChannelConnectionDbRow,
  setPaths: Set<string>,
): ChannelConnectionView {
  let paths: string[] = [];
  let webhookSupported = false;
  try {
    const channel = host.channel(r.plugin);
    paths = secretPaths(channel.connectionSchema);
    webhookSupported = channel.webhook !== undefined;
  } catch {
    // Plugin is uninstalled: echo only the stored secret paths.
    paths = [...setPaths];
  }
  const base = webhookBaseOf(host);
  const state = r.consumed_events;
  const degraded = state?.degraded && r.inbound_mode === "long_connection";
  const warning = state && degraded ? state.reason : null;
  return {
    id: r.id,
    orgId: r.org_id,
    plugin: r.plugin,
    name: r.name,
    agentId: r.agent_id,
    unboundPolicy: r.unbound_policy,
    status: r.status,
    inboundMode: r.inbound_mode,
    processDisplay: r.process_display,
    webhookSupported,
    webhookUrl: webhookSupported && base !== undefined ? webhookUrlOf(base, r.id) : null,
    lastError: r.last_error ?? warning,
    hasError: r.last_error !== null || warning !== null,
    ...(state && {
      consumedEvents: {
        count: state.count,
        lastSeen: state.lastSeen,
        reason: state.reason,
        degraded: !!degraded,
      },
    }),
    botUserId: r.bot_user_id,
    tenantId: r.tenant_id,
    guideAck: r.guide_ack ?? null,
    config: r.config ?? {},
    secrets: paths.map((path) => ({ path, set: setPaths.has(path) })),
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function viewOf(
  host: ChannelConnectionsHost,
  row: ChannelConnectionDbRow,
): Promise<ChannelConnectionView> {
  return buildConnectionView(
    host,
    row,
    new Set(Object.keys(await readSecrets(host, row.org_id, row.id))),
  );
}

/**
 * The connections as the caller may see them: the full view for an org admin or the connection's
 * maker, the member projection ({@link memberView}) for the others, the agent id kept only when
 * the caller sees that agent (`visibleTo`, the agent routes' rule).
 */
export async function viewsFor(
  host: ChannelConnectionsHost,
  orgId: string,
  caller: ChannelCaller,
  views: ChannelConnectionView[],
): Promise<ChannelConnectionView[]> {
  if (managesChannels(caller)) return views;
  const others = views.filter((v) => v.createdBy !== caller.accountId);
  const agentIds = [
    ...new Set(others.map((v) => v.agentId).filter((a): a is string => a !== null)),
  ];
  const visible = new Set<string>();
  if (agentIds.length > 0) {
    const rows = await host.db
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "in", agentIds)
      .where("deleted_at", "is", null)
      .where(visibleTo(caller.accountId))
      .execute();
    for (const r of rows) visible.add(r.id);
  }
  return views.map((v) =>
    v.createdBy === caller.accountId
      ? v
      : memberView(v, v.agentId !== null && visible.has(v.agentId)),
  );
}

/** {@link viewsFor} for one connection. */
export async function viewFor(
  host: ChannelConnectionsHost,
  orgId: string,
  caller: ChannelCaller,
  view: ChannelConnectionView,
): Promise<ChannelConnectionView> {
  const [shown] = await viewsFor(host, orgId, caller, [view]);
  return shown ?? memberView(view, false);
}

export async function listConnections(
  host: ChannelConnectionsHost,
  orgId: string,
): Promise<ChannelConnectionView[]> {
  const rows = await liveConnections(host.db, orgId).orderBy("created_at").orderBy("id").execute();
  return Promise.all(rows.map((r) => viewOf(host, r)));
}

export async function getConnection(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
): Promise<ChannelConnectionView> {
  const row = await liveConnections(host.db, orgId).where("id", "=", id).executeTakeFirst();
  if (!row) throw notFound();
  return viewOf(host, row);
}

/**
 * For setup checks (setup guides v2 §10.4): the input revision of a live connection of the org on
 * `plugin`: the `updated_at` of its row and of its secrets row (ISO), never a value. Missing,
 * deleted, of another org or plugin -> `channel.not_found`.
 */
export async function checkRevision(
  host: ChannelConnectionsHost,
  orgId: string,
  plugin: string,
  id: string,
): Promise<string> {
  const row = await liveConnections(host.db, orgId)
    .where("id", "=", id)
    .where("plugin", "=", plugin)
    .executeTakeFirst();
  if (!row) throw notFound();
  const secretRow = await host.db
    .selectFrom("secrets")
    .select("updated_at")
    .where("namespace", "=", SECRETS_NAMESPACE)
    .where("org_id", "=", orgId)
    .where("key", "=", connectionSecretKey(id))
    .executeTakeFirst();
  const iso = (d: Date | string) => new Date(d).toISOString();
  return `${iso(row.updated_at)}|${secretRow ? iso(secretRow.updated_at) : "-"}`;
}

/**
 * For setup checks (setup guides v2 §10.8): the stored secret values of a live connection of the
 * org on `plugin` (every secret field, decrypted), what a check's result is redacted by. Missing,
 * deleted, of another org or plugin -> `channel.not_found`. Never echo them.
 */
export async function checkSecrets(
  host: ChannelConnectionsHost,
  orgId: string,
  plugin: string,
  id: string,
): Promise<string[]> {
  const row = await liveConnections(host.db, orgId)
    .where("id", "=", id)
    .where("plugin", "=", plugin)
    .executeTakeFirst();
  if (!row) throw notFound();
  return secretScalars(Object.values(await readSecrets(host, orgId, id)));
}
