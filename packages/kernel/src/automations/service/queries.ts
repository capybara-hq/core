import { ApiError } from "../../errors.js";
import { enabledExtensionsQuery } from "../../extensions/enabled.js";
import { loadPeople } from "../../identity/account-avatar.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../../infra/paging/paged-read.js";
import { can } from "../../orgs/roles.js";
import {
  assembleCalendar,
  CALENDAR_LIMITS,
  CALENDAR_RANGE_DAYS,
  CALENDAR_TASK_RANGE_DAYS,
  type CalendarAnswer,
  type CalendarLimits,
  calendarRunReadLimit,
} from "../calendar.js";
import { readAutomationSettings } from "../effective-settings.js";
import { automationNotFound } from "../errors.js";
import { runOrderMoment } from "../store.js";
import type { Automation, TaskRun } from "../types.js";
import { runMoment } from "./helpers.js";
import type { AutomationsHost } from "./host.js";
import {
  type AutomationActor,
  type AutomationListItem,
  type AutomationNextRun,
  type AutomationView,
  type ChatTarget,
  DAY_MS,
  DM_THREAD_PREFIX,
  RUNS_DEFAULT,
  RUNS_MAX,
  type TaskLastRun,
} from "./types.js";

/** Each task with its creator as a person, in one query. */
async function withAccounts(host: AutomationsHost, tasks: Automation[]): Promise<AutomationView[]> {
  const people = await loadPeople(
    host.db,
    tasks.map((t) => t.accountId),
  );
  return tasks.map((t) => ({ ...t, account: people.get(t.accountId) ?? null }));
}

/** Each task with its latest settled non-trial run, in one query. */
async function withLastRuns(
  host: AutomationsHost,
  orgId: string,
  plain: Automation[],
): Promise<AutomationListItem[]> {
  if (plain.length === 0) return [];
  const tasks = await withAccounts(host, plain);
  const rows = await host.db
    .selectFrom("automation_runs")
    .select(["automation_id", "status", "skip_reason", "fired_at", "scheduled_for", "created_at"])
    .distinctOn("automation_id")
    .where("org_id", "=", orgId)
    .where(
      "automation_id",
      "in",
      tasks.map((t) => t.id),
    )
    .where("trial", "=", false)
    .where("status", "in", ["completed", "failed", "skipped"])
    .orderBy("automation_id")
    .orderBy(runOrderMoment, "desc")
    .orderBy("id", "desc")
    .execute();
  const last = new Map(rows.map((r) => [r.automation_id, r]));
  return tasks.map((t) => {
    const r = last.get(t.id);
    return {
      ...t,
      lastRun:
        r === undefined
          ? null
          : {
              status: r.status as TaskLastRun["status"],
              skipReason: r.skip_reason,
              at: runMoment(r.fired_at, r.scheduled_for, r.created_at),
            },
    };
  });
}

/** The creator, or an org admin. */
export async function getTask(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
): Promise<AutomationView> {
  const role = await host.liveRole(orgId, actor.accountId);
  const task = await host.store.getTask(host.db, orgId, id);
  if (!task || (task.accountId !== actor.accountId && !can(role, "automations.manage"))) {
    throw automationNotFound();
  }
  const [view] = await withAccounts(host, [task]);
  return view as AutomationView;
}

/** Every one of the actor's own tasks, newest first (the AutomationList tool). */
export async function listOwnTasks(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
): Promise<AutomationListItem[]> {
  await host.liveRole(orgId, actor.accountId);
  const tasks = await host.store.listForAccount(host.db, orgId, actor.accountId);
  return withLastRuns(host, orgId, tasks);
}

/**
 * One page of the actor's own tasks, newest first; `all` (org admins only, else `forbidden`):
 * every task of the org; `conversationId`: only those posting into it. By page number without a
 * snapshot (table pagination spec §2.3: tasks are edited in place).
 */
export async function listTasks(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  opts: { all?: boolean; conversationId?: string; page: number; size: number },
): Promise<Page<AutomationListItem>> {
  assertReadablePage(opts.page, opts.size);
  const role = await host.liveRole(orgId, actor.accountId);
  if (opts.all === true && !can(role, "automations.manage")) {
    throw new ApiError("forbidden", "Only org admins can list every automation");
  }
  const filter = {
    ...(opts.all !== true && { accountId: actor.accountId }),
    ...(opts.conversationId !== undefined && { conversationId: opts.conversationId }),
  };
  const counted = await cappedCount(
    host.db,
    host.store.matching(host.db, orgId, filter),
    PAGED_TOTAL_CAP,
  );
  const tasks = await host.store.listMatching(host.db, orgId, filter, {
    offset: pageOffset(opts.page, opts.size),
    limit: opts.size,
  });
  return pageOf(await withLastRuns(host, orgId, tasks), opts, counted);
}

/**
 * Every one of the actor's own live tasks, or with `all` (org admins only, else `forbidden`)
 * every live task of the org, newest first, in the compact `AutomationNextRun` shape (the
 * calendar's empty state; the task tables read `list`).
 */
export async function listNextRuns(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  opts: { all?: boolean },
): Promise<AutomationNextRun[]> {
  const role = await host.liveRole(orgId, actor.accountId);
  if (opts.all === true && !can(role, "automations.manage")) {
    throw new ApiError("forbidden", "Only org admins can list every automation");
  }
  const tasks =
    opts.all === true
      ? await host.store.listForOrg(host.db, orgId)
      : await host.store.listForAccount(host.db, orgId, actor.accountId);
  return tasks.map((t) => ({ id: t.id, status: t.status, nextRunAt: t.nextRunAt }));
}

/**
 * The calendar between two instants (calendar spec §5): the runs and planned occurrences of the
 * actor's own tasks, or with `all` (org admins only, else `forbidden`) every task of the org; with
 * `taskId` only that task (one the actor may see, else `automation.not_found`), never collapsed.
 * Another creator's runs come without `conversationId`, `error` and `missingGrants` (§15 Q3).
 * A range longer than 43 days (2 with `taskId`), or not forward, is `validation_failed`. `now`
 * is for tests.
 */
export async function readCalendar(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  q: { from: Date; to: Date; timeZone: string; all?: boolean; taskId?: string },
  now: Date = new Date(),
  limits: CalendarLimits = CALENDAR_LIMITS,
): Promise<CalendarAnswer> {
  const role = await host.liveRole(orgId, actor.accountId);
  const manage = can(role, "automations.manage");
  if (q.all === true && !manage) {
    throw new ApiError("forbidden", "Only org admins can read every automation");
  }
  const span = q.to.getTime() - q.from.getTime();
  const maxDays = q.taskId === undefined ? CALENDAR_RANGE_DAYS : CALENDAR_TASK_RANGE_DAYS;
  if (!(span > 0)) throw new ApiError("validation_failed", "from must be before to");
  if (span > maxDays * DAY_MS) {
    throw new ApiError(
      "validation_failed",
      `The range is at most ${maxDays} days${q.taskId === undefined ? "" : " with taskId"}`,
    );
  }
  const t = host.db;
  let tasks: Automation[];
  if (q.taskId !== undefined) {
    const task = await host.store.getTask(t, orgId, q.taskId);
    if (!task || (task.accountId !== actor.accountId && !manage)) throw automationNotFound();
    tasks = [task];
  } else {
    tasks =
      q.all === true
        ? await host.store.listForOrg(t, orgId)
        : await host.store.listForAccount(t, orgId, actor.accountId);
  }
  const runs = await host.store.listRunsBetween(
    t,
    orgId,
    tasks.map((x) => x.id),
    q.from,
    q.to,
    // one row past the caps tells the assembly where to cut
    calendarRunReadLimit(limits),
  );
  const settings = await readAutomationSettings(t, host.config, orgId);
  return assembleCalendar(
    {
      tasks,
      runs,
      viewerAccountId: actor.accountId,
      from: q.from,
      to: q.to,
      timeZone: q.timeZone,
      now,
      plan: settings.enabled,
      catchUpWindowMinutes: settings.catchUpWindowMinutes,
      collapse: q.taskId === undefined,
    },
    limits,
  );
}

/** The task's runs, latest first (default 50, at most 200); visible as `get`. */
export async function listTaskRuns(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
  limit?: number,
): Promise<TaskRun[]> {
  const task = await host.get(orgId, actor, id);
  const n = Math.min(Math.max(Math.trunc(limit ?? RUNS_DEFAULT), 1), RUNS_MAX);
  return host.store.listRuns(host.db, task.id, n);
}

/**
 * The chats the caller can point a `chat` task at (spec §8): per active connection of the org
 * whose extension is enabled in it, their DM threads (archived included) and, on a channel with
 * threads, the groups they have a thread in. Members up (`automations.use`, the route's).
 */
export async function listChatTargets(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
): Promise<ChatTarget[]> {
  await host.liveRole(orgId, accountId);
  const db = host.db;
  const rows = await db
    .selectFrom("channel_threads")
    .innerJoin("channel_connections", "channel_connections.id", "channel_threads.connection_id")
    .select([
      "channel_connections.id as connection_id",
      "channel_connections.name",
      "channel_connections.plugin",
      "channel_connections.agent_id",
      "channel_threads.chat_id",
      "channel_threads.thread_key",
    ])
    .where("channel_connections.org_id", "=", orgId)
    .where(({ exists, ref }) =>
      exists(
        enabledExtensionsQuery(
          db,
          ref("channel_connections.org_id"),
          ref("channel_connections.plugin"),
        ),
      ),
    )
    .where("channel_connections.status", "=", "active")
    .where("channel_connections.deleted_at", "is", null)
    .where("channel_threads.account_id", "=", accountId)
    .orderBy("channel_connections.name")
    .orderBy("channel_threads.chat_id")
    .execute();
  const out = new Map<string, ChatTarget>();
  for (const r of rows) {
    const chatType = r.thread_key.startsWith(DM_THREAD_PREFIX) ? "dm" : "group";
    if (chatType === "group" && host.channelFeatures(r.plugin)?.threads !== true) continue;
    const key = `${r.connection_id}\u0000${r.chat_id}\u0000${chatType}`;
    if (out.has(key)) continue;
    out.set(key, {
      connectionId: r.connection_id,
      connectionName: r.name,
      plugin: r.plugin,
      agentId: r.agent_id,
      chatId: r.chat_id,
      chatType,
      label: chatType === "dm" ? r.name : `${r.name} · ${r.chat_id}`,
    });
  }
  return [...out.values()];
}
