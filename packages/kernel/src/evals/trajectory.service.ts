import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { isAgentVisibleTo } from "../agents/agent-lookup.js";
import {
  type AgentConversationKind,
  agentIdOf,
  agentKindOf,
} from "../conversations/conversation-agent.js";
import { EventLog } from "../conversations/event-log.js";
import { peopleOfEvents } from "../conversations/event-people.js";
import type { ConversationEvent } from "../conversations/events.js";
import { ApiError } from "../errors.js";
import type { PersonRef } from "../identity/account-avatar.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_NEWER_CAP,
  PAGED_TOTAL_CAP,
  type Paged,
  pageOf,
  pageOffset,
  snapshotNow,
} from "../infra/paging/paged-read.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { buildTrajectory, type TrajectoryRun } from "./trajectory.js";

/** 轨迹列表的一项（不含对话内容，列表不写审计）。 */
export interface TrajectoryListItem {
  conversationId: string;
  agentId: string;
  agentName: string;
  accountId: string;
  title: string | null;
  updatedAt: string;
  lastRun: { runId: string; status: RunStatus; startedAt: string | null } | null;
}

export interface TrajectoryDetail {
  conversation: {
    id: string;
    agentId: string;
    accountId: string;
    title: string | null;
    kind: AgentConversationKind;
    /**
     * A sub-agent's conversation (phase C, spec §15.4): the parent conversation and the `agent`
     * call that first dispatched it, for the link back. Visible exactly when the child is (the
     * child's access is its parent's).
     */
    parent?: { conversationId: string; runId: string; callId: string };
  };
  runs: TrajectoryRun[];
  /** Every account the events name (and the conversation's owner), by id; read time. */
  people: Record<string, PersonRef>;
  /**
   * 只在按运行分页（给了 `limit` / `before`）时出现：更早一页的游标（本页最早一次运行的 id，作为 `before`
   * 传回）；没有更早的运行时为 null。给 `runId` 时总是 null。不带窗口时没有这个字段（形状与以前一致）。
   */
  next?: string | null;
}

/** 轨迹详情的运行窗口：`runId` 只取一次运行；否则取 `before` 之前（不传为最新）的 `limit` 次运行。 */
export type RunWindow = { runId: string } | { before?: string; limit: number };

/** 运行的状态（`runs.status`），列表按最近一次运行的状态过滤用。 */
export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "aborted",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** 一次读事件的页大小。 */
const EVENT_PAGE = 1000;

const notFound = () => new ApiError("trajectory.not_found", "Trajectory not found");

/**
 * 轨迹查看器（D6、C1）：只给组织管理员（admin / owner）与 agent 负责人。负责人与角色每次实时读（R5）；
 * 无权查看与不存在一律 `trajectory.not_found`，不泄露对话是否存在。每次查看详情写审计 `trajectory.viewed`。
 * 超级管理员不因身份而能看（不是组织成员时 OrgGuard 已 404）。
 *
 * 列表按 `conversations.kind` 过滤，不传时只列 `chat`（评测回放的隐藏对话用 `kind: "eval"` 列出）。
 * 评测对话（`kind = 'eval'`）只给组织管理员（Ruling S1-c）：里面是管理员的候选指令，非管理员的 agent 负责人
 * 列不出、读详情 404。
 */
@Injectable()
export class TrajectoryService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
  ) {}

  /** 调用者当前在组织里的角色；不是成员或组织已删除 → null。 */
  private async role(orgId: string, accountId: string): Promise<OrgRole | null> {
    const m = await this.db
      .selectFrom("memberships")
      .innerJoin("orgs", "orgs.id", "memberships.org_id")
      .select("memberships.role")
      .where("memberships.org_id", "=", orgId)
      .where("memberships.account_id", "=", accountId)
      .where("orgs.deleted_at", "is", null)
      .executeTakeFirst();
    return m?.role ?? null;
  }

  /** 至少是 member（guest 不能看轨迹）。 */
  private static isMember(role: OrgRole | null): role is OrgRole {
    return role !== null && roleAtLeast(role, "member");
  }

  /** 组织 admin / owner，或该 agent 当前的负责人（且至少是 member）。agent 已删除或不在本组织 → false。 */
  async canView(orgId: string, accountId: string, agentId: string): Promise<boolean> {
    const role = await this.role(orgId, accountId);
    if (!TrajectoryService.isMember(role)) return false;
    const agent = await this.db
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .select("owner_account_id")
      .where("id", "=", agentId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!agent) return false;
    return roleAtLeast(role, "admin") || agent.owner_account_id === accountId;
  }

  /**
   * One page of the conversations the account may view (an org admin all of them, anyone else
   * those of the agents they own), last active first (`(updated_at, id)` descending), by page
   * number on a snapshot (table pagination spec §2.3); `kind` defaults to `chat`.
   *
   * Conversations move up as they are used, so the snapshot is a point in time, not a row: `asOf`
   * is the database time of the first read (ISO 8601 with microseconds), and a page lists only
   * conversations last updated at or before it. A conversation used after the snapshot leaves the
   * snapshot (it shifts later rows by one) and counts in `newer` until a new snapshot is read.
   * Known caveat (accepted, as the audit log's): a write whose transaction started before the
   * snapshot and commits after it may carry an `updated_at` at or before `asOf` and appear inside
   * the snapshot.
   */
  async list(
    orgId: string,
    accountId: string,
    q: {
      agentId?: string;
      kind?: "chat" | "eval";
      /** Only conversations whose latest run has this status (conversations without runs are not listed). */
      status?: RunStatus;
      page: number;
      size: number;
      asOf?: string;
    },
  ): Promise<Paged<TrajectoryListItem>> {
    assertReadablePage(q.page, q.size);
    const asOf = q.asOf ?? (await snapshotNow(this.db.db));
    const empty: Paged<TrajectoryListItem> = {
      ...pageOf([], q, { count: 0, capped: false }),
      asOf,
      newer: 0,
    };
    const role = await this.role(orgId, accountId);
    if (!TrajectoryService.isMember(role)) return empty;
    const admin = roleAtLeast(role, "admin");
    // eval conversations are for org admins only (Ruling S1-c)
    if (q.kind === "eval" && !admin) return empty;
    // the count, the rows and `newer` share these joins (an agent without its current version
    // row is in none of them)
    let matching = this.db
      .selectFrom("conversations as c")
      .innerJoin("agents as a", "a.id", "c.agent_id")
      .where("a.is_direct", "=", false)
      .innerJoin("agent_versions as v", (j) =>
        j.onRef("v.agent_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
      )
      .where("c.org_id", "=", orgId)
      .where("c.kind", "=", q.kind ?? "chat")
      .where("a.org_id", "=", orgId)
      .where("a.deleted_at", "is", null);
    if (!admin) matching = matching.where("a.owner_account_id", "=", accountId);
    if (q.agentId !== undefined) matching = matching.where("c.agent_id", "=", q.agentId);
    if (q.status !== undefined) {
      const status = q.status;
      // the latest run as below (lastRun): the one with the largest created_at, then id
      matching = matching.where(
        (eb) =>
          sql<boolean>`(
            SELECT r.status FROM capybara.runs r WHERE r.conversation_id = ${eb.ref("c.id")}
            ORDER BY r.created_at DESC, r.id DESC LIMIT 1
          ) = ${status}`,
      );
    }
    const snapshot = matching.where(sql<boolean>`c.updated_at <= ${asOf}::timestamptz`);
    const counted = await cappedCount(this.db.db, snapshot, PAGED_TOTAL_CAP);
    const rows = await snapshot
      .select([
        "c.id",
        "c.agent_id",
        "c.account_id",
        "c.title",
        "c.updated_at",
        sql<string | null>`v.definition ->> 'name'`.as("agent_name"),
      ])
      .orderBy("c.updated_at", "desc")
      .orderBy("c.id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    const ids = rows.map((r) => r.id);
    const lastRuns =
      ids.length === 0
        ? []
        : await this.db
            .selectFrom("runs")
            .select(["id", "conversation_id", "status", "started_at"])
            .distinctOn("conversation_id")
            .where("conversation_id", "in", ids)
            .orderBy("conversation_id")
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute();
    const byConv = new Map(lastRuns.map((r) => [r.conversation_id, r]));
    const items = rows.map((r): TrajectoryListItem => {
      const run = byConv.get(r.id);
      return {
        conversationId: r.id,
        agentId: agentIdOf(r),
        agentName: r.agent_name ?? "",
        accountId: r.account_id,
        title: r.title,
        updatedAt: r.updated_at.toISOString(),
        lastRun:
          run === undefined
            ? null
            : {
                runId: run.id,
                // `runs.status` holds only these (the column's check constraint)
                status: run.status as RunStatus,
                startedAt: run.started_at === null ? null : run.started_at.toISOString(),
              },
      };
    });
    const newer =
      q.asOf === undefined
        ? { count: 0 }
        : await cappedCount(
            this.db.db,
            matching.where(sql<boolean>`c.updated_at > ${asOf}::timestamptz`),
            PAGED_NEWER_CAP,
          );
    return { ...pageOf(items, q, counted), asOf, newer: newer.count };
  }

  /**
   * 一个对话的轨迹；无权或不存在 → `trajectory.not_found`。成功时（含窗口为空）写审计 `trajectory.viewed`。
   * 不给 `window` 时读全对话；给了只读窗口内（且已开始）的运行的事件，响应带 `next`。
   */
  async get(
    orgId: string,
    accountId: string,
    conversationId: string,
    actorTokenId?: string,
    window?: RunWindow,
  ): Promise<TrajectoryDetail> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["id", "agent_id", "account_id", "title", "kind", "parent_conversation_id"])
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    // A sub-agent's trajectory is part of its tree's: authorized by the ROOT conversation's agent
    // (the rule `parentReachable` applies to the conversation itself), never by the dispatched
    // agent nor by the direct parent's, which below an org agent's child is that org agent (an org
    // agent's owner must not read work drawn from someone else's conversation; batch 9 review I1,
    // agent map final review: depth 2 and below)
    const authAgentId =
      conv?.kind === "subagent"
        ? await this.rootAgentId(orgId, conv.parent_conversation_id)
        : conv?.agent_id;
    // an external conversation has no agent and no runs: it has no trajectory
    if (!conv || conv.kind === "external" || authAgentId === null || authAgentId === undefined) {
      throw notFound();
    }
    const agentId = agentIdOf(conv);
    await this.authorizeView(orgId, accountId, conv.kind, authAgentId, agentId);
    const { events, next } = await this.readEventsForWindow(conversationId, window);
    const parent = conv.kind === "subagent" ? await this.firstDispatch(conv.id) : undefined;
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "trajectory.viewed",
      target: conversationId,
      detail: { agentId },
    });
    return {
      conversation: {
        id: conv.id,
        agentId,
        accountId: conv.account_id,
        title: conv.title,
        kind: agentKindOf(conv.kind),
        ...(parent !== undefined && { parent }),
      },
      runs: buildTrajectory(events),
      people: await peopleOfEvents(this.db.db, events, [conv.account_id]),
      ...(next !== undefined && { next }),
    };
  }

  private async authorizeView(
    orgId: string,
    accountId: string,
    kind: string,
    authAgentId: string,
    agentId: string,
  ): Promise<void> {
    if (!(await this.canView(orgId, accountId, authAgentId))) throw notFound();
    // an org agent child also needs that agent to be visible to a non-admin viewer, as on the
    // conversation read path (batch 9 ruling; final review m3)
    if (kind === "subagent" && agentId !== authAgentId) {
      const role = await this.role(orgId, accountId);
      if (
        (role === null || !roleAtLeast(role, "admin")) &&
        !(await isAgentVisibleTo(this.db.db, agentId, accountId))
      ) {
        throw notFound();
      }
    }
    // eval conversations are visible to org admins only (Ruling S1-c): owners also get 404
    if (kind === "eval") {
      const role = await this.role(orgId, accountId);
      if (role === null || !roleAtLeast(role, "admin")) throw notFound();
    }
  }

  private async readEventsForWindow(
    conversationId: string,
    window?: RunWindow,
  ): Promise<{ events: ConversationEvent[]; next: string | null | undefined }> {
    const events: ConversationEvent[] = [];
    if (window === undefined) {
      for (let after = 0; ; ) {
        const page = await this.eventLog.readAfter(conversationId, after, EVENT_PAGE, {
          includeUsagePricing: true,
        });
        events.push(...page);
        const last = page.at(-1);
        if (page.length < EVENT_PAGE || last === undefined) break;
        after = last.seq;
      }
      return { events, next: undefined };
    }
    const picked = await this.windowRuns(conversationId, window);
    // A run's events all follow its trigger_seq: start reading from the smallest trigger_seq in
    // the window instead of scanning earlier history
    let after = Math.min(...picked.runs.map((r) => r.triggerSeq));
    const ids = picked.runs.map((r) => r.id);
    while (ids.length > 0) {
      const page = await this.eventLog.readRunsAfter(conversationId, ids, after, EVENT_PAGE, {
        includeUsagePricing: true,
      });
      events.push(...page);
      const last = page.at(-1);
      if (page.length < EVENT_PAGE || last === undefined) break;
      after = last.seq;
    }
    return { events, next: picked.next };
  }

  /** The parent call that first dispatched a sub-agent conversation. */
  private async firstDispatch(
    childId: string,
  ): Promise<{ conversationId: string; runId: string; callId: string } | undefined> {
    const row = await this.db
      .selectFrom("subagent_dispatches")
      .select(["parent_conversation_id", "parent_run_id", "parent_call_id"])
      .where("child_conversation_id", "=", childId)
      .orderBy("created_at")
      .orderBy("resumed")
      .executeTakeFirst();
    return row === undefined
      ? undefined
      : {
          conversationId: row.parent_conversation_id,
          runId: row.parent_run_id,
          callId: row.parent_call_id,
        };
  }

  /**
   * The agent of the root conversation of a sub-agent conversation's tree, from its parent `parentId`
   * up (the same walk as `conversations/access.ts`: at most 16 levels, every conversation between
   * a sub-agent conversation of the org, ending at one without a parent), or null when the chain
   * leaves the org, passes another kind or does not end.
   */
  private async rootAgentId(orgId: string, parentId: string | null): Promise<string | null> {
    if (parentId === null) return null;
    const row = await sql<{ agent_id: string }>`
      WITH RECURSIVE up(id, parent, kind, agent_id, n) AS (
        SELECT c.id, c.parent_conversation_id, c.kind, c.agent_id, 0
        FROM capybara.conversations c
        WHERE c.id = ${parentId} AND c.org_id = ${orgId}
        UNION ALL
        SELECT c.id, c.parent_conversation_id, c.kind, c.agent_id, up.n + 1
        FROM capybara.conversations c JOIN up ON c.id = up.parent
        WHERE up.kind = 'subagent' AND up.n < 16 AND c.org_id = ${orgId}
      )
      SELECT agent_id FROM up WHERE parent IS NULL LIMIT 1`.execute(this.db.db);
    return row.rows[0]?.agent_id ?? null;
  }

  /**
   * 窗口内已开始（`started_at` 非空，与轨迹只列有 `run_started` 的运行一致）的运行，按 (created_at, id) 倒序取
   * `limit` 次；`before` 是上一页的 `next`（运行 id）。`next`：还有更早的运行时为本页最早一次的 id。
   * `runId` / `before` 不是本对话里已开始的运行 → `trajectory.not_found`（调用方在写审计之前调用）。
   */
  private async windowRuns(
    conversationId: string,
    window: RunWindow,
  ): Promise<{ runs: { id: string; triggerSeq: number }[]; next: string | null }> {
    let query = this.db
      .selectFrom("runs as r")
      .select(["r.id", "r.trigger_seq"])
      .where("r.conversation_id", "=", conversationId)
      .where("r.started_at", "is not", null)
      .orderBy("r.created_at", "desc")
      .orderBy("r.id", "desc");
    if ("runId" in window) {
      query = query.where("r.id", "=", window.runId).limit(1);
    } else {
      query = query.limit(window.limit + 1);
      if (window.before !== undefined) {
        const before = window.before;
        // 游标必须是本对话里已开始的一次运行，否则 404（不写审计）
        const cursor = await this.db
          .selectFrom("runs")
          .select("id")
          .where("id", "=", before)
          .where("conversation_id", "=", conversationId)
          .where("started_at", "is not", null)
          .executeTakeFirst();
        if (!cursor) throw notFound();
        query = query.where(
          (eb) =>
            sql<boolean>`(${eb.ref("r.created_at")}, ${eb.ref("r.id")}) < (
              SELECT x.created_at, x.id FROM capybara.runs x
              WHERE x.id = ${before} AND x.conversation_id = ${conversationId}
            )`,
        );
      }
    }
    const rows = await query.execute();
    // 指定的运行不在本对话里（或还没开始）：404（不写审计）
    if ("runId" in window && rows.length === 0) throw notFound();
    const limit = "runId" in window ? 1 : window.limit;
    const page = rows.slice(0, limit);
    return {
      runs: page.map((r) => ({ id: r.id, triggerSeq: Number(r.trigger_seq) })),
      next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }
}
