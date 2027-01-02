import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { EFFECT_CANDIDATES_LOCK } from "../catalog/effect-work.js";
import { OwnedItems } from "../catalog/owned-items.js";
import { cancelPendingRequests } from "../catalog/request-rules.js";
import { PluginScopeSync } from "../catalog/scope-sync.js";
import { EXTENSION_QUEUE_EFFECT_JOB } from "../ctx/durable-job.js";
import type { OrgsTable } from "../db/kernel-schema.js";
import { fenceWithdrawal } from "../devices/withdrawal-fence.js";
import { ErasureRequests } from "../erasure/requests.js";
import { ApiError } from "../errors.js";
import { EvalBudget } from "../evals/budget.js";
import { LifecycleHooks } from "../extensions/lifecycle-hooks.js";
import type { Account } from "../identity/accounts.js";
import { ApiTokenService } from "../identity/api-tokens.js";
import { audit } from "../identity/audit.js";
import { lockAccountForAdmission } from "../identity/erasure-admission.js";
import { SettingsService } from "../identity/settings.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { STOP_DELETED_ORG_JOB, type StopDeletedOrgData } from "../runtime/run-deletion.js";
import { USAGE_REPORT_QUEUE } from "../runtime/usage-report-jobs.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { StorageService } from "../storage/storage.service.js";
import { OrgLock } from "./org-lock.js";
import type { OrgRole } from "./roles.js";

export type DeletionPreview = { count: number; revision: string };
export type Org = { id: string; slug: string; name: string; createdAt: Date };

/** One org as the super admin's org pickers and names need it (`GET /admin/orgs/directory`). */
export type OrgDirectoryEntry = Pick<Org, "id" | "slug" | "name">;

/** 组织 slug：小写字母数字与 `-`，首尾不能是 `-`，1–40 个字符。 */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const MAX_SLUG = 40;
const MAX_NAME = 100;

function toOrg(r: Pick<Selectable<OrgsTable>, "id" | "slug" | "name" | "created_at">): Org {
  return { id: r.id, slug: r.slug, name: r.name, createdAt: r.created_at };
}

/** 由名字生成 slug：转小写、非字母数字换 `-`、去首尾 `-`；为空则 `org-<6 位随机>`。 */
export function slugFromName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG)
    .replace(/^-+|-+$/g, "");
  if (s) return s;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const rand = [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join("");
  return `org-${rand}`;
}

function checkSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new ApiError(
      "validation_failed",
      "Slug must be 1-40 lowercase letters, digits or '-', not starting or ending with '-'",
    );
  }
}

function checkName(name: string): string {
  const n = name.trim();
  if (n.length < 1 || n.length > MAX_NAME) {
    throw new ApiError("validation_failed", `Organization name must be 1-${MAX_NAME} characters`);
  }
  return n;
}

/** 仅当违反「存活组织 slug 唯一」索引时为 true。 */
function isSlugTaken(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err.code === "23505" && err.constraint === "orgs_slug_live_uq";
}

async function slugGuard<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (isSlugTaken(e)) throw new ApiError("org.slug_taken", "Slug is already taken");
    throw e;
  }
}

/**
 * Organizations: create, read, update and soft delete. A new org's plugin scope sync is enqueued
 * after the commit; a soft delete emits `org.deleted` on {@link KernelEvents} after the commit.
 */
@Injectable()
export class OrgsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(ApiTokenService) private readonly apiTokens: ApiTokenService,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    /** Cancels the deleted org's running eval runs (in the delete's transaction). */
    @Inject(EvalBudget) private readonly evalBudget: Pick<EvalBudget, "cancelRuns">,
    /** A new org gets the plugins its scope offers it (the scope sync, owed with the org). */
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(PluginScopeSync) private readonly scopeSync: Pick<PluginScopeSync, "enqueueOrg">,
    /** What the deleted org owns is transferred or removed in the delete's transaction (P3-20). */
    @Inject(OwnedItems) private readonly ownedItems: Pick<OwnedItems, "onOrgDeleted">,
    /** Records `org.deleted` for the subscribing plugins in the delete's transaction. */
    @Inject(LifecycleHooks)
    private readonly lifecycle: Pick<LifecycleHooks, "recordIn">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(ErasureRequests) private readonly erasure: Pick<ErasureRequests, "enqueue">,
    @Inject(StorageService) private readonly storage: Pick<StorageService, "erasureIdentity">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  /**
   * Creates an org with the actor as owner, in the caller's transaction when there is one (the
   * setup wizard creates it with the account); a slug conflict is `org.slug_taken` either way, but
   * a caller's transaction is then aborted and can only roll back.
   */
  async create(
    input: { name: string; slug?: string | undefined },
    actor: Account,
    opts: { actorTokenId?: string | undefined } = {},
  ): Promise<Org> {
    return slugGuard(this.createIn(input, actor, opts.actorTokenId));
  }

  @Transactional()
  private async createIn(
    input: { name: string; slug?: string | undefined },
    actor: Account,
    actorTokenId: string | undefined,
  ): Promise<Org> {
    // read in the context's transaction: a caller holding a connection asking the pool for a
    // second one could exhaust it under load
    const { orgCreation } = await this.settings.get();
    if (orgCreation === "super_admin" && !actor.isSuperAdmin) {
      throw new ApiError("org.creation_disabled", "Only super admins can create organizations");
    }
    const name = checkName(input.name);
    const slug = input.slug ?? slugFromName(name);
    checkSlug(slug);
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await lockAccountForAdmission(this.db, actor.id);
    const row = await this.db
      .insertInto("orgs")
      .values({ id: randomUUID(), slug, name, created_by: actor.id })
      .returning(["id", "slug", "name", "created_at"])
      .executeTakeFirstOrThrow();
    await withOrgScope(row.id, async () => {
      await this.db
        .insertInto("memberships")
        .values({ org_id: row.id, account_id: actor.id, role: "owner" })
        .execute();
      await audit(this.db.db, {
        actorAccountId: actor.id,
        ...(actorTokenId !== undefined && { actorTokenId }),
        orgId: row.id,
        action: "org.created",
        target: row.id,
        detail: { slug, name },
      });
      await this.scopeSync.enqueueOrg(row.id);
    });
    return toOrg(row);
  }

  /** The account's live organizations and roles in creation order. */
  async listForAccount(accountId: string): Promise<(Org & { role: OrgRole })[]> {
    // org-filter: deployment-wide list of organizations where the account holds a membership.
    const rows = await asPlatform("List the account's memberships across organizations", () =>
      this.db
        .selectFrom("memberships")
        .innerJoin("orgs", "orgs.id", "memberships.org_id")
        .select(["orgs.id", "orgs.slug", "orgs.name", "orgs.created_at", "memberships.role"])
        .where("memberships.account_id", "=", accountId)
        .where("orgs.deleted_at", "is", null)
        .orderBy("orgs.created_at")
        .orderBy("orgs.id")
        .execute(),
    );
    return rows.map((r) => ({ ...toOrg(r), role: r.role }));
  }

  /** Every live org with its member count, oldest first (internal callers that need them all). */
  async listAll(): Promise<(Org & { memberCount: number })[]> {
    const rows = await this.db
      .selectFrom("orgs")
      .leftJoin("memberships", "memberships.org_id", "orgs.id")
      .select(["orgs.id", "orgs.slug", "orgs.name", "orgs.created_at"])
      .select((eb) => eb.fn.count<string>("memberships.account_id").as("member_count"))
      .where("orgs.deleted_at", "is", null)
      .groupBy(["orgs.id", "orgs.slug", "orgs.name", "orgs.created_at"])
      .orderBy("orgs.created_at")
      .orderBy("orgs.id")
      .execute();
    return rows.map((r) => ({ ...toOrg(r), memberCount: Number(r.member_count) }));
  }

  /**
   * Every live org in the compact directory shape, oldest first (the super admin's org filters,
   * pickers and names; the orgs table reads {@link page}).
   */
  async directory(): Promise<OrgDirectoryEntry[]> {
    // listAll's order without its member counts (and so without reading memberships)
    return this.db
      .selectFrom("orgs")
      .select(["id", "slug", "name"])
      .where("deleted_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
  }

  /**
   * One page of the live orgs with their member counts (the super admin's orgs list), newest first
   * (`created_at`, then id), by page number without a snapshot (table pagination spec §2.3: orgs
   * are edited in place); `q` keeps those whose name or slug contains it (case-insensitive).
   */
  async page(q: {
    page: number;
    size: number;
    q?: string;
  }): Promise<Page<Org & { memberCount: number }>> {
    assertReadablePage(q.page, q.size);
    let matching = this.db.selectFrom("orgs").where("orgs.deleted_at", "is", null);
    // an empty search (the route trims it) is no search
    if (q.q !== undefined && q.q !== "") {
      const like = `%${q.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      matching = matching.where(
        sql<boolean>`(orgs.name ILIKE ${like} ESCAPE '\\' OR orgs.slug ILIKE ${like} ESCAPE '\\')`,
      );
    }
    const counted = await cappedCount(this.db.db, matching, PAGED_TOTAL_CAP);
    const rows = await matching
      .select(["orgs.id", "orgs.slug", "orgs.name", "orgs.created_at"])
      .select(
        sql<string>`(SELECT count(*) FROM capybara.memberships m WHERE m.org_id = orgs.id)`.as(
          "member_count",
        ),
      )
      .orderBy("orgs.created_at", "desc")
      .orderBy("orgs.id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    return pageOf(
      rows.map((r) => ({ ...toOrg(r), memberCount: Number(r.member_count) })),
      q,
      counted,
    );
  }

  /** 未软删除的组织；不存在或已软删除为 undefined。 */
  async get(orgId: string): Promise<Org | undefined> {
    const row = await this.db
      .selectFrom("orgs")
      .select(["id", "slug", "name", "created_at"])
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row && toOrg(row);
  }

  /** Renames / re-slugs (needs admin, decided live under the org lock). */
  async update(
    orgId: string,
    patch: { name?: string | undefined; slug?: string | undefined },
    actor: Account,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<Org> {
    const values: { name?: string; slug?: string } = {};
    if (patch.name !== undefined) values.name = checkName(patch.name);
    if (patch.slug !== undefined) {
      checkSlug(patch.slug);
      values.slug = patch.slug;
    }
    return slugGuard(this.updateIn(orgId, values, actor, actorTokenId, auditDetail));
  }

  @Transactional()
  private async updateIn(
    orgId: string,
    values: { name?: string; slug?: string },
    actor: Account,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<Org> {
    const { org: before } = await this.orgLock.lockAndAuthorize(orgId, actor.id, "org.update");
    if (Object.keys(values).length === 0) {
      const row = await this.db
        .selectFrom("orgs")
        .select(["id", "slug", "name", "created_at"])
        .where("id", "=", orgId)
        .executeTakeFirstOrThrow();
      return toOrg(row);
    }
    const row = await this.db
      .updateTable("orgs")
      .set(values)
      .where("id", "=", orgId)
      .returning(["id", "slug", "name", "created_at"])
      .executeTakeFirstOrThrow();
    await audit(this.db.db, {
      actorAccountId: actor.id,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.updated",
      target: orgId,
      detail: { before, after: values, ...auditDetail },
    });
    return toOrg(row);
  }

  /** Detached account recovery can outlive its source allocation. Count their union once.
   * The revision covers state changes as well as replacements, without returning identifiers. */
  async deletionPreview(orgId: string, lock = false): Promise<DeletionPreview> {
    const fence = lock ? sql`for update` : sql``;
    const { rows } = await sql`
      with allocations as (
        select allocation_id,state from capybara.device_provider_allocations
        where org_id=${orgId} and state <> 'retired' order by allocation_id ${fence}
      ), intents as (
        select allocation_id, phase, dispatched_at is not null as dispatched
        from capybara.device_create_intents
        where org_id=${orgId} and phase in ('pending','identified') order by allocation_id ${fence}
      )
      select allocation_id, state, phase, dispatched
      from allocations full join intents using (allocation_id)
      order by allocation_id
    `.execute(this.db.db);
    return {
      count: rows.length,
      revision: createHash("sha256")
        .update(JSON.stringify([orgId, rows]))
        .digest("hex"),
    };
  }

  /**
   * Soft delete (needs owner, decided live under the org lock): in the same transaction revokes
   * the org's service tokens, cancels its running eval runs and pending catalog requests, clears
   * sessions' current org pointing at it, and transfers or removes the plugins and promoted
   * components it owns ({@link OwnedItems.onOrgDeleted}, P3-20: shared ones become the platform's,
   * the others are removed, a removed plugin's extension taken out by its cleanup job after the
   * commit) and owes the `org.deleted` lifecycle hook deliveries (outbox jobs); after the commit
   * emits `org.deleted` (channel connections go with the org: the runtime's connection reads filter
   * deleted orgs).
   */
  async softDelete(
    orgId: string,
    actor: Account,
    actorTokenId?: string,
    preview?: DeletionPreview,
  ): Promise<void> {
    await this.softDeleteIn(orgId, actor, actorTokenId, preview);
  }

  @Transactional()
  private async softDeleteIn(
    orgId: string,
    actor: Account,
    actorTokenId: string | undefined,
    preview?: DeletionPreview,
  ): Promise<void> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    // the org admission lock exclusively before the org row (it waits for the run writes the fence admitted
    // shared, which see the org deleted after this commits), then the org row, which admits the
    // other fenced run writes (`RunExecution`)
    // an unauthorized call is refused before it holds off the org's run writes
    await this.orgLock.precheck(orgId, actor.id, "org.delete");
    await this.orgLock.lockForRemoval(orgId);
    await this.orgLock.lockAndAuthorize(orgId, actor.id, "org.delete");
    const current = await this.deletionPreview(orgId, true);
    if (
      preview === undefined
        ? current.count !== 0
        : preview.count !== current.count || preview.revision !== current.revision
    ) {
      throw new ApiError(
        "org.deletion_preview_changed",
        "Review the current cloud cleanup count and confirm deletion again.",
      );
    }
    await this.ceilings.lock({ orgId }, "org");
    await this.ceilings.publishLocked({ orgId }, "org");
    await this.db
      .updateTable("orgs")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", orgId)
      .execute();
    await this.db
      .insertInto("extension_effect_cancellations")
      .columns(["id", "plugin", "reason"])
      .expression((eb) =>
        eb
          .selectFrom("outbox")
          .select([
            "job_id as id",
            sql<string>`data->>'plugin'`.as("plugin"),
            sql<string>`'organization_deleted'`.as("reason"),
          ])
          .where("org_id", "=", orgId)
          .where("job_name", "=", EXTENSION_QUEUE_EFFECT_JOB)
          .where("dead_at", "is", null),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    // the org's owed jobs go with it; dead letters stay for the overview, and the deletion's own
    // cleanup work carries no org_id (transactional outbox spec §9). Usage reports stay owed: the
    // usage happened, and billing plugins are still told about a deleted org's usage
    await this.db
      .deleteFrom("outbox")
      .where("org_id", "=", orgId)
      .where("dead_at", "is", null)
      .where("queue", "<>", USAGE_REPORT_QUEUE)
      .where("job_name", "not in", [
        "device-withdraw",
        "device-grant",
        "sandbox-operation-revoke",
        "device-host-services-stop",
      ])
      .execute();
    await fenceWithdrawal(this.db.db, this.outbox, orgId, null);
    await this.outbox.add<StopDeletedOrgData>({
      queue: MAINTENANCE_QUEUE_NAME,
      name: STOP_DELETED_ORG_JOB,
      jobId: `stop-deleted-org-${orgId}`,
      data: { orgId, byAccountId: actor.id },
    });
    const installs = await this.db
      .selectFrom("plugin_installs as i")
      .innerJoin("catalog_items as c", "c.id", "i.item_id")
      .select("c.name")
      .where("i.org_id", "=", orgId)
      .distinct()
      .orderBy("c.name")
      .execute();
    // after the org is marked deleted, so it counts as no user of what it shared (P3-18)
    await this.ownedItems.onOrgDeleted(orgId, actor.id, {
      ...(actorTokenId !== undefined && { actorTokenId }),
    });
    await this.apiTokens.revokeAllForOrg(orgId);
    // eval runs of a deleted org stop spending: cancelled explicitly (audited with the reason)
    await this.evalBudget.cancelRuns(
      { orgId },
      { accountId: actor.id, ...(actorTokenId !== undefined && { tokenId: actorTokenId }) },
      "org_deleted",
    );
    // pending catalog requests (including those passed to super admins) are cancelled too
    await cancelPendingRequests(
      this.db.db,
      this.hints,
      { orgId },
      actor.id,
      "org_deleted",
      actorTokenId !== undefined ? { actorTokenId } : {},
    );
    await this.db
      .updateTable("sessions")
      .set({ current_org_id: null })
      .where("current_org_id", "=", orgId)
      .execute();
    await this.db.deleteFrom("sidebar_pins").where("org_id", "=", orgId).execute();
    await audit(this.db.db, {
      actorAccountId: actor.id,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.deleted",
      target: orgId,
    });
    // owed with the delete, carrying no org id, so the org's own outbox cleanup keeps them
    const lifecyclePlugins = await this.lifecycle.recordIn("org.deleted", { orgId });
    await this.erasure.enqueue("org", orgId, {
      plugins: [
        ...new Set([...installs.map((install) => install.name), ...lifecyclePlugins]),
      ].sort(),
      lifecyclePlugins,
      storageIdentity: this.storage.erasureIdentity(),
    });
    // channel connections follow the org after the root commit (none after a rollback)
    afterCommit(() => this.events.emit("org.deleted", { orgId }));
  }
}
