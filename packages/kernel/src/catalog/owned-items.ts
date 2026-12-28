// The owner org's own catalog items (plugin scope phase 3, spec §14, rulings P3-2, P3-17 to
// P3-20; pre-flight F13 to F16, F19): shareable flag, delete after a preview, and the one rule an
// owner delete and an org deletion share: an item another org uses is transferred to the platform,
// any other one is removed (a plugin's extension then taken out by `OwnedPluginCleanup`). Plugins
// and, since Task 8, the org's own skills and agent templates (promoted ones through their
// platform rows, ruling P3-3).
import { Inject, Injectable } from "@nestjs/common";
import { softDeleteTemplateIn } from "../agents/templates.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { SkillsService } from "../skills/skills.service.js";
import { type ActorOpts, CatalogService } from "./catalog.service.js";
import { CatalogScopeService } from "./catalog-scope.service.js";
import { EFFECT_CANDIDATES_LOCK } from "./effect-work.js";
import {
  computeComponentDeletePreview,
  computePluginDeletePreview,
  findUsedByOthers,
  readOrgSkill,
  readOwnedComponent,
  readOwnedRow,
} from "./owned-items/queries.js";
import {
  lockOrgOwnedRefs,
  setComponentShareableIn,
  transferOrRemoveComponentIn,
  transferPluginOwnershipIn,
} from "./owned-items/transfer.js";
import {
  notFound,
  type OwnedDeletePreview,
  type OwnedSkillDeletePreview,
  type OwnerLeaveReason,
  previewStale,
} from "./owned-items/types.js";
import { type OwnedRef, orgsUsing } from "./ownership.js";
import { PluginInstaller } from "./plugin-install.js";
import { ScopeStillWanted } from "./scope-state.js";

export type {
  OwnedDeletePreview,
  OwnedSkillDeletePreview,
  OwnerLeaveReason,
} from "./owned-items/types.js";

/**
 * The owner org's actions on the items it owns (P3-17: it toggles shareable, switches the item off
 * in its own org and deletes it; it never changes the scope or the list). The org admin is
 * re-checked under the org row lock; another org's or a platform item -> 404. Stateless, shared by
 * every replica.
 */
@Injectable()
export class OwnedItems {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(CatalogScopeService) private readonly scope: CatalogScopeService,
    /** The owner org's own uninstall of a removed plugin (ruling P3-41). */
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    /** The owner's org skill row, soft-deleted after its promoted platform row leaves it. */
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * The owner org's shareable flag of its item, written on the item and (a plugin) every component
   * row in one transaction (ruling P3-2; turning it off narrows as ruling P3-25 says). A skill or
   * an agent template is named by the org row's id (`skills.manage` / `agents.manage`): only the
   * org's own rows (ruling P3-6: not an agent's skill, not a copy of another owner's platform item:
   * 409 `catalog.not_owned`); one it promoted writes its platform row too (pre-flight F16). Audits
   * `catalog.shareable_changed`.
   */
  @Transactional()
  async setShareable(
    orgId: string,
    actor: string,
    ref: OwnedRef,
    shareable: boolean,
    opts: ActorOpts & { auditDetail?: Record<string, unknown> } = {},
  ): Promise<void> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    if (ref.kind !== "plugin") {
      // the action that manages the kind (the component scope ACTION map; ruling P4-12 for
      // templates, like their edit and delete)
      await this.orgLock.lockAndAuthorize(
        orgId,
        actor,
        ref.kind === "skill" ? "skills.manage" : "agents.manage",
      );
      const row = await readOwnedComponent(this.db, orgId, ref.kind, ref.id, true);
      await setComponentShareableIn(
        this.db,
        this.hints,
        orgId,
        actor,
        ref.kind,
        row,
        shareable,
        opts,
      );
      return;
    }
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.upload");
    const item = await readOwnedRow(this.db, orgId, ref.id, true);
    await this.scope.setShareable(item.id, shareable, actor);
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.shareable_changed",
      target: item.id,
      detail: { name: item.name, shareable, ...opts.auditDetail },
    });
  }

  /** The other live orgs the item is on in (P3-18, {@link orgsUsing}), by name. */
  async usedByOthers(ref: OwnedRef): Promise<{ id: string; name: string }[]> {
    return findUsedByOthers(this.db, ref);
  }

  /**
   * What deleting the org's skill `skillId` does (pre-flight F19, P3-19): one it promoted that
   * another org uses is `transferred` (`orgs`: those orgs), else `removed`; `agents`: the org's
   * agents that lose it (by its id, or its platform id). Not an org-scope skill of the org -> 404
   * `skill.not_found`.
   */
  async previewSkillDelete(orgId: string, skillId: string): Promise<OwnedSkillDeletePreview> {
    const row = await readOrgSkill(this.db, orgId, skillId, false);
    return computeComponentDeletePreview(this.db, orgId, "skill", row);
  }

  /**
   * The owner deletes its org skill (`DELETE orgs/:orgId/skills/:id`, `skills.manage` re-checked
   * under the org row lock): one it promoted goes through {@link transferOrRemove} with reason
   * `owner_deleted` (another org using it keeps it, now the platform's), then the org row is
   * soft-deleted as before (audit `skill.deleted`). Not an org-scope skill of the org -> 404.
   */
  @Transactional()
  async deleteSkill(
    orgId: string,
    actor: string,
    skillId: string,
    opts: ActorOpts & { auditDetail?: Record<string, unknown> } = {},
  ): Promise<"transferred" | "removed"> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "skills.manage");
    const row = await readOrgSkill(this.db, orgId, skillId, true);
    const outcome =
      row.link === null
        ? "removed"
        : await this.transferOrRemove(
            { kind: "skill", id: row.link },
            "owner_deleted",
            actor,
            opts,
          );
    await this.skills.deleteOrgSkillIn(orgId, row.id, actor, opts.actorTokenId, opts.auditDetail);
    return outcome;
  }

  /**
   * What deleting the org's own agent template `id` does (ruling P4-12, as
   * {@link previewSkillDelete}): one it promoted that another org uses is `transferred` (`orgs`:
   * those orgs), else `removed`; `agents`: the org's agents whose roster loses it. Not the org's
   * own -> 409 `catalog.not_owned`; missing -> 404 `component.not_found`.
   */
  async previewAgentTemplateDelete(orgId: string, id: string): Promise<OwnedSkillDeletePreview> {
    const row = await readOwnedComponent(this.db, orgId, "agent_template", id, false);
    return computeComponentDeletePreview(this.db, orgId, "agent_template", row);
  }

  /**
   * The owner deletes its org template (`DELETE orgs/:orgId/agent-templates/:id`, ruling P4-12;
   * `agents.manage` re-checked under the org row lock), by the P3 owner rules: one it promoted
   * goes through {@link transferOrRemove} with reason `owner_deleted` (another org using it keeps
   * it, now the platform's, ruling P3-19), then the org row is soft-deleted (sub-agents already
   * started keep their frozen definition; the roster skips it). Agents created from it are never
   * touched (ruling P4-3). Audits `agent_template.deleted`. Not the org's own -> 409
   * `catalog.not_owned`; missing -> 404.
   */
  @Transactional()
  async deleteAgentTemplate(
    orgId: string,
    actor: string,
    id: string,
    opts: ActorOpts = {},
  ): Promise<"transferred" | "removed"> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "agents.manage");
    const row = await readOwnedComponent(this.db, orgId, "agent_template", id, true);
    const outcome =
      row.link === null
        ? "removed"
        : await this.transferOrRemove(
            { kind: "agent_template", id: row.link },
            "owner_deleted",
            actor,
            opts,
          );
    await softDeleteTemplateIn(this.db, orgId, row.id);
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "agent_template.deleted",
      target: row.id,
      detail: {
        name: row.name,
        outcome,
        ...(row.link !== null && { platformId: row.link }),
        ...opts.auditDetail,
      },
    });
    return outcome;
  }

  /** The preview of deleting the org's own plugin (nothing written). */
  async previewDelete(orgId: string, itemId: string): Promise<OwnedDeletePreview> {
    return computePluginDeletePreview(
      this.db,
      orgId,
      await readOwnedRow(this.db, orgId, itemId, false),
    );
  }

  /**
   * Deletes the org's own plugin after its preview (P3-19): the preview recomputed under the item
   * row lock must give `previewHash` (else 409 `catalog.preview_stale`), then
   * {@link transferOrRemove} with reason `owner_deleted`.
   */
  @Transactional()
  async delete(
    orgId: string,
    actor: string,
    itemId: string,
    previewHash: string,
    opts: ActorOpts = {},
  ): Promise<"transferred" | "removed"> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.upload");
    const item = await readOwnedRow(this.db, orgId, itemId, true);
    if ((await computePluginDeletePreview(this.db, orgId, item)).previewHash !== previewHash) {
      throw previewStale();
    }
    return this.transferOrRemove({ kind: "plugin", id: itemId }, "owner_deleted", actor, opts);
  }

  /**
   * The owner leaves its item, in the caller's transaction (P3-19, P3-20; pre-flight F14, F15).
   * Another live org uses it ({@link orgsUsing}) -> `transferred`: the item and its components
   * become platform-owned, `shown_to_others` is turned off when the owner had not made it
   * shareable (no exposure the owner switched off), the former owner leaves the list and its
   * switches (an `all` scope, the item's or a component's own, is narrowed to `named` = the orgs
   * using it, ruling P3-39; an `optional` item stays `optional`, ruling P3-40: it passed the share
   * gate already, so every org could see it, and the former owner is then an ordinary org that may
   * switch it on again), written using the scope writer under the ownership transaction (ruling
   * P3-27); platform notice `ownership_transferred`, audit `catalog.ownership_transferred`, the
   * scope sync owed with it (it uninstalls the former owner's install). Otherwise -> `removed`:
   * the soft delete of `catalog.remove` ({@link CatalogService.removeIn}); an owner delete
   * (`owner_deleted`) also uninstalls it in the owner org through the normal uninstall, keeping
   * the connectors it created as the org's own (ruling P3-41). A gone or platform item -> 404.
   */
  @Transactional({ propagation: "mandatory" })
  async transferOrRemove(
    ref: OwnedRef,
    reason: OwnerLeaveReason,
    actor: string | null,
    opts: ActorOpts = {},
  ): Promise<"transferred" | "removed"> {
    if (ref.kind !== "plugin") {
      return transferOrRemoveComponentIn(
        this.db,
        this.hints,
        ref.kind,
        ref.id,
        reason,
        actor,
        opts,
      );
    }
    const item = await this.db
      .selectFrom("catalog_items")
      .select(["id", "name", "owner_org_id", "shareable", "scope"])
      .where("id", "=", ref.id)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!item || item.owner_org_id === null) throw notFound();
    const owner = item.owner_org_id;
    const others = await orgsUsing(this.db, ref, { except: owner });
    if (others.length === 0) {
      await this.catalog.removeIn(actor, item.id, { ...opts, reason });
      if (reason === "owner_deleted") await this.uninstallInOwner(owner, actor, item.id, opts);
      return "removed";
    }
    await transferPluginOwnershipIn(this.db, this.hints, item, owner, others, reason, actor, opts);
    await this.scope.enqueueSync(item.id);
    if (reason === "owner_deleted") {
      afterCommit(() => this.events.emit("catalog.org-intent-changed", {}));
    }
    return "transferred";
  }

  /**
   * An org is deleted (P3-20), in `OrgsService.softDeleteIn`'s transaction (PG writes only; the
   * org row is already marked deleted, so it counts as no user): the org's live plugins and the
   * platform skills and agent templates it promoted (ruling P3-3) are locked `FOR UPDATE`, then
   * each goes through {@link transferOrRemove} with reason `org_deleted`. Unpromoted rows
   * (the org's own skills, copies and installs) are left for org deletion.
   * `OrgsService` calls this method, so do not inject it here.
   */
  @Transactional({ propagation: "mandatory" })
  async onOrgDeleted(
    orgId: string,
    actor: string | null,
    opts: ActorOpts = {},
  ): Promise<{ transferred: number; removed: number }> {
    const refs = await lockOrgOwnedRefs(this.db, orgId);
    const counts = { transferred: 0, removed: 0 };
    for (const ref of refs) {
      counts[await this.transferOrRemove(ref, "org_deleted", actor, opts)] += 1;
    }
    return counts;
  }

  /**
   * The owner org's live install of a removed plugin, uninstalled in the caller's transaction
   * through the normal uninstall (ruling P3-41): `via: "scope"` (the item is gone, so no scope
   * wants it), which keeps the connectors it created as the org's own. One that another install
   * still depends on, or one still installing, stays (logged).
   */
  private async uninstallInOwner(
    owner: string,
    actor: string | null,
    itemId: string,
    opts: ActorOpts,
  ): Promise<void> {
    const live = await this.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("org_id", "=", owner)
      .where("item_id", "=", itemId)
      .where("version", "is not", null)
      .executeTakeFirst();
    if (live === undefined) return;
    try {
      await this.installer.uninstall(owner, actor, live.id, {
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        via: "scope",
      });
    } catch (e) {
      if (!(e instanceof ScopeStillWanted)) throw e;
      this.log.info("the removed plugin's install stays: another install depends on it", {
        orgId: owner,
        itemId,
      });
    }
  }
}
