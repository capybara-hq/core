import type { ExternalConversationState } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { conversationVisibleTo, visibleTo } from "../agents/agent-lookup.js";
import type { ConversationKind, ExternalRef, SidebarPinKind } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import type { NamedIcon } from "../extensions/plugin-icons.js";
import { ExtensionPointDefaults } from "../extensions/point-defaults.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { activitySql, toConversationAgent } from "./conversation-lists.js";
import { TARGET_POINT } from "./external/external-calls.js";
import { TargetIcons } from "./external/target-icons.js";
import type { ConversationAgent } from "./service/types.js";

/** Maximum number of visible pins a member can keep in their sidebar per organization. */
export const SIDEBAR_PINS_MAX = 50;

/** Upper bound on total stored pin rows (including excluded hidden/archived pins) per member/org. */
const SIDEBAR_PINS_STORED_MAX = 200;

export interface SidebarPinExternalView {
  extension: string;
  targetKey: string;
  label: string;
  icon: NamedIcon | null;
  state: ExternalConversationState;
}

export interface SidebarPinConversationView {
  id: string;
  entry: "bot" | "direct" | "target";
  title: string | null;
  updatedAt: string;
  activity: "running" | "waiting" | null;
  agent: ConversationAgent | null;
  external: SidebarPinExternalView | null;
  project: { name: string; path: string } | null;
  directReadOnly?: true;
}

export interface SidebarPinBotItem {
  kind: "bot";
  id: string;
  pinnedAt: string;
  bot: ConversationAgent;
}

export interface SidebarPinConversationItem {
  kind: "conversation";
  id: string;
  pinnedAt: string;
  conversation: SidebarPinConversationView;
}

export type SidebarPinItem = SidebarPinBotItem | SidebarPinConversationItem;

export interface SidebarPinsResponse {
  total: number;
  items: SidebarPinItem[];
}

export interface SidebarPinMutationResponse {
  kind: SidebarPinKind;
  id: string;
  pinned: boolean;
  pinnedAt: string | null;
}

interface VisiblePinRow {
  kind: SidebarPinKind;
  target_id: string;
  pinned_at: Date;
  bot_id: string | null;
  bot_name: string | null;
  bot_avatar: unknown;
  bot_profile_updated_at: Date | null;
  conv_id: string | null;
  conv_kind: ConversationKind | null;
  conv_title: string | null;
  conv_updated_at: Date | null;
  conv_activity: "running" | "waiting" | null;
  conv_external: ExternalRef | null;
  conv_external_state: ExternalConversationState | null;
  conv_project_name: string | null;
  conv_project_path: string | null;
  conv_is_direct: boolean | null;
  conv_agent_id: string | null;
  conv_agent_name: string | null;
  conv_agent_avatar: unknown;
  conv_agent_profile_updated_at: Date | null;
}

function externalServingCondition(serving: readonly string[], convRef: string) {
  if (serving.length === 0) return sql<boolean>`false`;
  return sql<boolean>`(${sql.ref(`${convRef}.kind`)} = 'external'
    AND ${sql.ref(`${convRef}.external`)}->>'extension' = ANY(${[...serving]}::text[]))`;
}

function botVisiblePredicate(alias: string, accountExpr: ReturnType<typeof sql>) {
  const owner = sql.ref(`${alias}.owner_account_id`);
  const vis = sql.ref(`${alias}.visibility`);
  const id = sql.ref(`${alias}.id`);
  return sql<boolean>`(${owner} = ${accountExpr} OR ${vis} = 'org' OR (
    ${vis} = 'members' AND EXISTS (
      SELECT 1 FROM capybara.agent_members am
      WHERE am.agent_id = ${id} AND am.account_id = ${accountExpr}
    )
  ))`;
}

function entryOf(kind: ConversationKind, isDirect: boolean): "bot" | "direct" | "target" {
  if (kind === "external") return "target";
  if (isDirect) return "direct";
  return "bot";
}

function projectConversationPin(
  row: VisiblePinRow,
  icon: NamedIcon | null,
  directChatEnabled: boolean,
): SidebarPinConversationItem {
  const entry = entryOf(row.conv_kind ?? "chat", row.conv_is_direct === true);
  const agent =
    entry === "bot" && row.conv_agent_id !== null && row.conv_agent_profile_updated_at !== null
      ? toConversationAgent({
          id: row.conv_agent_id,
          name: row.conv_agent_name,
          profile_avatar: row.conv_agent_avatar,
          profile_updated_at: row.conv_agent_profile_updated_at,
        })
      : null;
  const external =
    entry === "target" && row.conv_external !== null && row.conv_external_state !== null
      ? {
          extension: row.conv_external.extension,
          targetKey: row.conv_external.targetKey,
          label: row.conv_external.label,
          icon,
          state: row.conv_external_state,
        }
      : null;
  const project =
    row.conv_project_name !== null && row.conv_project_path !== null
      ? { name: row.conv_project_name, path: row.conv_project_path }
      : null;
  return {
    kind: "conversation",
    id: row.target_id,
    pinnedAt: row.pinned_at.toISOString(),
    conversation: {
      id: row.target_id,
      entry,
      title: row.conv_title,
      updatedAt: (row.conv_updated_at ?? row.pinned_at).toISOString(),
      activity: row.conv_activity,
      agent,
      external,
      project,
      ...(entry === "direct" && !directChatEnabled && { directReadOnly: true as const }),
    },
  };
}

/**
 * Personal sidebar pins scoped by organization and account.
 *
 * Writes serialize on the caller's membership row (lock order: orgs -> memberships -> target row)
 * so concurrent requests from multiple tabs converge cleanly with last-write-wins semantics.
 * Hidden bots and archived conversations are excluded at read time and reappear if access or
 * unarchived state is restored; deleted objects, removed members, and deleted orgs purge rows.
 */
@Injectable()
export class SidebarPinsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor">,
    @Inject(TargetIcons) private readonly targetIcons: Pick<TargetIcons, "resolve">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  private async servingTargets(orgId: string): Promise<string[]> {
    const { providers } = await this.points.providersFor(orgId, TARGET_POINT);
    return providers.map((p) => p.extension);
  }

  /** Lists all visible pins for this member in the org, newest first with stable ID tie-break. */
  async list(orgId: string, accountId: string): Promise<SidebarPinsResponse> {
    const serving = await this.servingTargets(orgId);
    const rows = await this.readVisibleRows(orgId, accountId, serving);
    const extRefs = rows.map((r) => (r.kind === "conversation" ? r.conv_external : null));
    const icons = await this.targetIcons.resolve(orgId, accountId, extRefs);
    const directChatEnabled = this.config.get().directChat;
    const items: SidebarPinItem[] = [];
    for (const [i, row] of rows.entries()) {
      if (row.kind === "bot" && row.bot_id !== null && row.bot_profile_updated_at !== null) {
        items.push({
          kind: "bot",
          id: row.target_id,
          pinnedAt: row.pinned_at.toISOString(),
          bot: toConversationAgent({
            id: row.bot_id,
            name: row.bot_name,
            profile_avatar: row.bot_avatar,
            profile_updated_at: row.bot_profile_updated_at,
          }),
        });
      } else if (row.kind === "conversation" && row.conv_id !== null) {
        items.push(projectConversationPin(row, icons[i] ?? null, directChatEnabled));
      }
    }
    return { total: items.length, items };
  }

  @Transactional({ accessMode: "read only" })
  private async readVisibleRows(
    orgId: string,
    accountId: string,
    serving: readonly string[],
  ): Promise<VisiblePinRow[]> {
    const extVisible = externalServingCondition(serving, "c");
    const accountExpr = sql`sp.account_id`;
    const { rows } = await sql<VisiblePinRow>`
      SELECT
        sp.kind,
        sp.target_id,
        sp.pinned_at,
        b.id AS bot_id,
        bv.definition->>'name' AS bot_name,
        b.profile_avatar AS bot_avatar,
        b.profile_updated_at AS bot_profile_updated_at,
        c.id AS conv_id,
        c.kind AS conv_kind,
        c.title AS conv_title,
        c.updated_at AS conv_updated_at,
        CASE WHEN c.id IS NOT NULL THEN ${activitySql("c")} END AS conv_activity,
        c.external AS conv_external,
        c.external_state AS conv_external_state,
        c.project_name AS conv_project_name,
        c.project_path AS conv_project_path,
        ca.is_direct AS conv_is_direct,
        CASE WHEN ca.id IS NOT NULL AND NOT ca.is_direct THEN ca.id END AS conv_agent_id,
        cav.definition->>'name' AS conv_agent_name,
        CASE WHEN ca.id IS NOT NULL AND NOT ca.is_direct THEN ca.profile_avatar END AS conv_agent_avatar,
        CASE WHEN ca.id IS NOT NULL AND NOT ca.is_direct THEN ca.profile_updated_at END AS conv_agent_profile_updated_at
      FROM capybara.sidebar_pins sp
      JOIN capybara.orgs o ON o.id = sp.org_id AND o.deleted_at IS NULL
      JOIN capybara.accounts ac ON ac.id = sp.account_id AND ac.status = 'active'
      JOIN capybara.memberships m ON m.org_id = sp.org_id AND m.account_id = sp.account_id
      LEFT JOIN capybara.agents b
        ON sp.kind = 'bot'
        AND b.org_id = sp.org_id
        AND b.id = sp.target_id
        AND b.deleted_at IS NULL
        AND b.is_direct = false
        AND ${botVisiblePredicate("b", accountExpr)}
      LEFT JOIN capybara.agent_versions bv
        ON bv.agent_id = b.id AND bv.version = b.current_version
      LEFT JOIN capybara.conversations c
        ON sp.kind = 'conversation'
        AND c.org_id = sp.org_id
        AND c.id = sp.target_id
        AND c.account_id = sp.account_id
        AND c.deleted_at IS NULL
        AND c.archived_at IS NULL
        AND c.parent_conversation_id IS NULL
        AND c.kind IN ('chat', 'external')
      LEFT JOIN capybara.agents ca
        ON c.id IS NOT NULL
        AND c.kind = 'chat'
        AND ca.org_id = c.org_id
        AND ca.id = c.agent_id
        AND ca.deleted_at IS NULL
        AND ${botVisiblePredicate("ca", accountExpr)}
      LEFT JOIN capybara.agent_versions cav
        ON ca.id IS NOT NULL
        AND ca.is_direct = false
        AND cav.agent_id = ca.id
        AND cav.version = ca.current_version
      WHERE sp.org_id = ${orgId}
        AND sp.account_id = ${accountId}
        AND (
          (sp.kind = 'bot' AND b.id IS NOT NULL AND bv.agent_id IS NOT NULL)
          OR (
            sp.kind = 'conversation'
            AND c.id IS NOT NULL
            AND ((c.kind = 'chat' AND ca.id IS NOT NULL) OR ${extVisible})
          )
        )
      ORDER BY sp.pinned_at DESC, sp.target_id ASC, sp.kind ASC
    `.execute(this.db.db);
    return rows;
  }

  /** Idempotently pins or unpins one visible Bot or owned root conversation for this member. */
  async setPinned(
    orgId: string,
    accountId: string,
    kind: SidebarPinKind,
    targetId: string,
    pinned: boolean,
  ): Promise<SidebarPinMutationResponse> {
    const serving = pinned ? await this.servingTargets(orgId) : [];
    return this.setPinnedTx(orgId, accountId, kind, targetId, pinned, serving);
  }

  @Transactional()
  private async setPinnedTx(
    orgId: string,
    accountId: string,
    kind: SidebarPinKind,
    targetId: string,
    pinned: boolean,
    serving: readonly string[],
  ): Promise<SidebarPinMutationResponse> {
    await this.lockMembership(orgId, accountId);

    if (!pinned) {
      const deleted = await this.db
        .deleteFrom("sidebar_pins")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .where("kind", "=", kind)
        .where("target_id", "=", targetId)
        .returning("target_id")
        .executeTakeFirst();
      if (deleted) publishConversationState(this.hints, accountId);
      return { kind, id: targetId, pinned: false, pinnedAt: null };
    }

    await this.assertPinTargetAccessible(orgId, accountId, kind, targetId, serving);

    const existing = await this.db
      .selectFrom("sidebar_pins")
      .select("pinned_at")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("kind", "=", kind)
      .where("target_id", "=", targetId)
      .executeTakeFirst();
    if (existing) {
      return { kind, id: targetId, pinned: true, pinnedAt: existing.pinned_at.toISOString() };
    }

    const counts = await this.countPins(orgId, accountId, serving);
    if (counts.visible >= SIDEBAR_PINS_MAX || counts.stored >= SIDEBAR_PINS_STORED_MAX) {
      throw new ApiError(
        "sidebar_pin.limit_reached",
        `You can pin at most ${SIDEBAR_PINS_MAX} items in your sidebar; unpin something first`,
        [{ limit: SIDEBAR_PINS_MAX }],
      );
    }

    const inserted = await this.db
      .insertInto("sidebar_pins")
      .values({
        org_id: orgId,
        account_id: accountId,
        kind,
        target_id: targetId,
      })
      .onConflict((oc) => oc.columns(["org_id", "account_id", "kind", "target_id"]).doNothing())
      .returning("pinned_at")
      .executeTakeFirst();
    if (inserted) {
      publishConversationState(this.hints, accountId);
      return { kind, id: targetId, pinned: true, pinnedAt: inserted.pinned_at.toISOString() };
    }
    const current = await this.db
      .selectFrom("sidebar_pins")
      .select("pinned_at")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("kind", "=", kind)
      .where("target_id", "=", targetId)
      .executeTakeFirstOrThrow();
    return { kind, id: targetId, pinned: true, pinnedAt: current.pinned_at.toISOString() };
  }

  /** Lock order: orgs (FOR SHARE) -> memberships (FOR NO KEY UPDATE). */
  private async lockMembership(orgId: string, accountId: string): Promise<void> {
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!org) throw new ApiError("org.not_found", "Organization not found");

    const member = await this.db
      .selectFrom("memberships")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("accounts")
            .select(sql`1`.as("one"))
            .where("accounts.id", "=", accountId)
            .where("accounts.status", "=", "active"),
        ),
      )
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!member) throw new ApiError("org.not_found", "Organization not found");
  }

  private async assertPinTargetAccessible(
    orgId: string,
    accountId: string,
    kind: SidebarPinKind,
    targetId: string,
    serving: readonly string[],
  ): Promise<void> {
    if (kind === "bot") {
      const bot = await this.db
        .selectFrom("agents")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", targetId)
        .where("deleted_at", "is", null)
        .where(visibleTo(accountId))
        .forShare()
        .executeTakeFirst();
      if (!bot) throw new ApiError("agent.not_found", "Agent not found");
      return;
    }

    const conv = await this.db
      .selectFrom("conversations")
      .select(["id", "kind", "agent_id", "external"])
      .where("org_id", "=", orgId)
      .where("id", "=", targetId)
      .where("account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .where("archived_at", "is", null)
      .where("parent_conversation_id", "is", null)
      .where("kind", "in", ["chat", "external"])
      .forShare()
      .executeTakeFirst();
    if (!conv) throw new ApiError("conversation.not_found", "Conversation not found");

    if (conv.kind === "chat") {
      if (conv.agent_id === null) {
        throw new ApiError("conversation.not_found", "Conversation not found");
      }
      const agent = await this.db
        .selectFrom("agents")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", conv.agent_id)
        .where("deleted_at", "is", null)
        .where(conversationVisibleTo(accountId))
        .executeTakeFirst();
      if (!agent) throw new ApiError("conversation.not_found", "Conversation not found");
      return;
    }

    const ext = conv.external?.extension;
    if (!ext || !serving.includes(ext) || !(await isExtensionEnabled(this.db.db, orgId, ext))) {
      throw new ApiError("conversation.not_found", "Conversation not found");
    }
  }

  private async countPins(
    orgId: string,
    accountId: string,
    serving: readonly string[],
  ): Promise<{ stored: number; visible: number }> {
    const extVisible = externalServingCondition(serving, "c");
    const accountExpr = sql`sp.account_id`;
    const { rows } = await sql<{ stored: string; visible: string }>`
      SELECT
        count(*)::text AS stored,
        count(*) FILTER (
          WHERE (sp.kind = 'bot' AND b.id IS NOT NULL)
            OR (
              sp.kind = 'conversation'
              AND c.id IS NOT NULL
              AND ((c.kind = 'chat' AND ca.id IS NOT NULL) OR ${extVisible})
            )
        )::text AS visible
      FROM capybara.sidebar_pins sp
      LEFT JOIN capybara.agents b
        ON sp.kind = 'bot'
        AND b.org_id = sp.org_id
        AND b.id = sp.target_id
        AND b.deleted_at IS NULL
        AND b.is_direct = false
        AND ${botVisiblePredicate("b", accountExpr)}
      LEFT JOIN capybara.conversations c
        ON sp.kind = 'conversation'
        AND c.org_id = sp.org_id
        AND c.id = sp.target_id
        AND c.account_id = sp.account_id
        AND c.deleted_at IS NULL
        AND c.archived_at IS NULL
        AND c.parent_conversation_id IS NULL
        AND c.kind IN ('chat', 'external')
      LEFT JOIN capybara.agents ca
        ON c.id IS NOT NULL
        AND c.kind = 'chat'
        AND ca.org_id = c.org_id
        AND ca.id = c.agent_id
        AND ca.deleted_at IS NULL
        AND ${botVisiblePredicate("ca", accountExpr)}
      WHERE sp.org_id = ${orgId}
        AND sp.account_id = ${accountId}
    `.execute(this.db.db);
    return {
      stored: Number(rows[0]?.stored ?? 0),
      visible: Number(rows[0]?.visible ?? 0),
    };
  }
}
