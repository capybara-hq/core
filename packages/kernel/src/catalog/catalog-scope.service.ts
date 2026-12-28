import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { ExtensionAdminOps, pendingGrantFromReview } from "../extensions/admin-ops.js";
import { PluginInstallLock } from "../extensions/locks.js";
import type { PermissionConfirmBody } from "../extensions/permissions.schemas.js";
import { ExtensionPermissions } from "../extensions/permissions.service.js";
import { scopeWider } from "../extensions/revision-approvals.js";
import { type ApprovalScope, ExtensionRevisionGrants } from "../extensions/revision-grants.js";
import { assertReviewConfirmable, checkAcknowledgement } from "../extensions/revision-review.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { notifyItemShared } from "../inbox/org-notices.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { ThemeAfter } from "../themes/theme-usage.js";
import { type ActorOpts, type CatalogItemView, CatalogService } from "./catalog.service.js";
import { computeScopePreview } from "./catalog-scope/preview.js";
import {
  assertKeepsPlatformDefault,
  computeScopeReview,
  findPermissionTarget,
  listScopeOrgs,
  loadCatalogItem,
  resolveScopeTarget,
} from "./catalog-scope/review.js";
import {
  conflictsError,
  notFound,
  type ScopeComputedTarget,
  type ScopeItemRow,
  type ScopePreview,
  type ScopeTarget,
  UUID_RE,
} from "./catalog-scope/types.js";
import { COMPONENT_KINDS, loadComponents } from "./component-state.js";
import { reconcileEnableRequestsOf } from "./enable-requests.js";
import {
  assertOwnerListed,
  assertShareable,
  assertShareableTarget,
  newlySharedWith,
} from "./ownership.js";
import { type PluginConfirmResult, PluginImport } from "./plugin-import.js";
import { PluginInstaller } from "./plugin-install.js";
import type { PluginScope } from "./scope.js";
import { addScopeOrg } from "./scope-orgs.js";
import { PluginScopeSync } from "./scope-sync.js";
import { ScopeWriter } from "./scope-writer.js";
import { narrowComponentOnUnshare, narrowItemOnUnshare } from "./unshare.js";

export { conflictsError, type ScopePreview, type ScopeTarget } from "./catalog-scope/types.js";

function themeAfterScopeChange(
  componentDisabled: boolean,
  itemDisabled: boolean,
  targetScope: PluginScope,
): ThemeAfter {
  if (componentDisabled || itemDisabled) return "gone";
  return targetScope === "all" ? "all" : "narrower";
}

/**
 * The super admin's plugin scope and deployment-level disable (plugin and component management
 * spec §4.1, §5 rules 2-4 and 8), and the import confirm that owes the scope sync of the item it
 * wrote. A change is previewed, then confirmed with the preview's `scopeHash`, recomputed under the
 * item row lock (a difference -> 409 `plugin.scope_stale`); it audits `catalog.scope_changed` and owes the item's scope sync in the same transaction, which installs or
 * uninstalls in every org. Disabling keeps the scope, its org list and the org switches, so
 * re-enabling (no hash needed) reinstalls where it was on. Builtin items -> 409 `plugin.builtin`.
 * Stateless, shared by every replica.
 */
@Injectable()
export class CatalogScopeService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(ScopeWriter) private readonly scopeWriter: ScopeWriter,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(ExtensionPermissions) private readonly permissions: ExtensionPermissions,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(PluginScopeSync) private readonly sync: PluginScopeSync,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    /** The approved extension revision's grant: a scope beyond its approval scope is shown (1.4a). */
    @Inject(ExtensionRevisionGrants)
    private readonly grants: Pick<ExtensionRevisionGrants, "live">,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Confirms a staged import ({@link PluginImport.confirm}: installs and enables the extension,
   * writes the new item's scope). The item's scope sync is owed by the import's commit, or by its
   * extension's deploy when it has one to deploy.
   */
  async confirmImport(
    actor: string,
    stagingId: string,
    input: Parameters<PluginImport["confirm"]>[2],
    opts: ActorOpts = {},
  ): Promise<PluginConfirmResult> {
    return this.pluginImport.confirm(actor, stagingId, input, opts);
  }

  /** The pending catalog revision's permission review, including a package not installed yet. */
  async permissionReview(itemId: string) {
    const { name, version, sha256 } = await findPermissionTarget(this.db, itemId);
    const review = await this.permissions.reviewTarget(name, {
      version,
      sha256,
      catalogItemId: itemId,
    });
    return {
      revision: { version: review.revision.version, sha512: review.revision.sha512 },
      review: {
        hash: review.hash,
        consent: review.consent,
        acknowledge: review.acknowledge,
        ...(review.blocked !== undefined && { blocked: review.blocked }),
        display: review.display,
      },
    };
  }

  /** Installs the reviewed catalog package when necessary, approves its revision, then enables it. */
  async confirmPermissions(
    actor: string,
    itemId: string,
    body: z.infer<typeof PermissionConfirmBody>,
  ): Promise<CatalogItemView> {
    const { name, version, sha256 } = await findPermissionTarget(this.db, itemId);
    const current = await this.db
      .selectFrom("extension_installs")
      .select(["sha256", "desired_state", "catalog_item_id"])
      .where("name", "=", name)
      .executeTakeFirst();
    if (
      current?.sha256 === sha256 &&
      current?.desired_state === "enabled" &&
      !(await this.catalog.get(itemId)).item.pending
    ) {
      throw new ApiError(
        "extension.not_pending",
        `Plugin ${name} has no extension waiting for confirmation`,
      );
    }
    const rebuild = await this.permissions.prepareTargetReview(name, {
      version,
      sha256,
      catalogItemId: itemId,
    });
    let checkedReview: Awaited<ReturnType<typeof rebuild>> | undefined;
    const checkTargetConsent = async () => {
      const review = await rebuild();
      if (
        (await findPermissionTarget(this.db, itemId)).sha256 !== sha256 ||
        review.hash !== body.reviewHash ||
        review.revision.version !== body.revision.version ||
        review.revision.sha512 !== body.revision.sha512
      ) {
        throw new ApiError(
          "extension.permission_review_stale",
          `Review the current revision of extension ${name} again`,
        );
      }
      assertReviewConfirmable(review);
      checkAcknowledgement(review, body.fullAccessAcknowledgement);
      checkedReview = review;
    };
    await checkTargetConsent();
    if (current?.sha256 !== sha256 || current.catalog_item_id !== itemId) {
      await this.ops.install(name, sha256, actor, undefined, {
        catalogItemId: itemId,
        liveItem: true,
        checkTargetConsent,
        verifiedEvidence: {
          reviewedGrant: () =>
            checkedReview !== undefined ? pendingGrantFromReview(checkedReview) : undefined,
        },
      });
    }
    await this.permissions.approve(actor, name, body);
    if (current?.desired_state !== "enabled") await this.ops.enableUnlessOccupied(name, actor);
    return (await this.catalog.get(itemId)).item;
  }

  /** The preview of a scope change or a disable (nothing written). */
  async preview(itemId: string, target: ScopeTarget): Promise<ScopePreview> {
    const item = await loadCatalogItem(this.db, itemId, false);
    const t = await resolveScopeTarget(this.db, item, target);
    const p = await computeScopePreview(this.db, this.installer, this.sync, item, t);
    if (!t.scopeChange) return p;
    return {
      ...p,
      ...(await computeScopeReview(
        this.db,
        this.grants,
        item,
        await listScopeOrgs(this.db, itemId),
        t,
      )),
    };
  }

  private async assertScopeGranted(
    item: ScopeItemRow,
    from: string[],
    target: Pick<ScopeComputedTarget, "scope" | "orgs">,
  ): Promise<void> {
    const current = { mode: item.scope, orgs: from } as ApprovalScope;
    const proposed = { mode: target.scope, orgs: target.orgs } as ApprovalScope;
    if (!scopeWider(proposed, current) && !scopeWider(current, proposed)) return;
    await this.installLock.lock(item.name);
    const review = (await computeScopeReview(this.db, this.grants, item, from, target))
      ?.scopeReview;
    if (review) {
      throw new ApiError(
        "plugin.scope_review_required",
        `Review and approve a wider organization scope for plugin ${item.name} before applying this change`,
        [review],
      );
    }
  }

  /** Changes the scope after its preview (`scopeHash`); returns the item. */
  async setScope(
    actor: string,
    itemId: string,
    body: { scope: PluginScope; orgs?: string[]; scopeHash: string },
    opts: ActorOpts & {
      /**
       * A Platform or token write may only narrow (AGENTS.md "Platform tool"): a scope reaching orgs
       * the current one does not -> 403 `plugin.scope_widening_not_allowed`; widen on the web.
       */
      onlyNarrows?: boolean;
    } = {},
  ): Promise<CatalogItemView> {
    if (!UUID_RE.test(itemId)) throw notFound();
    const target = { scope: body.scope, ...(body.orgs !== undefined && { orgs: body.orgs }) };
    await this.writeScope(actor, itemId, target, body.scopeHash, opts);
    return (await this.catalog.get(itemId)).item;
  }

  /**
   * Disables the plugin on the whole deployment (after its preview, `scopeHash` required) or
   * enables it again (no hash); returns the item.
   */
  async setDisabled(
    actor: string,
    itemId: string,
    body: { disabled: boolean; scopeHash?: string },
    opts: ActorOpts = {},
  ): Promise<CatalogItemView> {
    if (!UUID_RE.test(itemId)) throw notFound();
    if (body.disabled && body.scopeHash === undefined) {
      throw new ApiError(
        "validation_failed",
        "scopeHash: required when disabling (from POST scope/preview with disabled: true)",
        [{ path: "scopeHash", message: "required when disabling" }],
      );
    }
    await this.writeDisabled(actor, itemId, body.disabled, body.scopeHash, opts);
    return (await this.catalog.get(itemId)).item;
  }

  /** Shows or hides the item to orgs outside its `named` list; returns the item. */
  async setShown(
    actor: string,
    itemId: string,
    shown: boolean,
    opts: ActorOpts = {},
  ): Promise<CatalogItemView> {
    if (!UUID_RE.test(itemId)) throw notFound();
    await this.writeShown(actor, itemId, shown, opts);
    return (await this.catalog.get(itemId)).item;
  }

  @Transactional()
  private async writeShown(
    actor: string,
    itemId: string,
    shown: boolean,
    opts: ActorOpts,
  ): Promise<void> {
    await this.adminLock.lockAndAuthorize(actor);
    // A builtin item is `all`: the flag is irrelevant there but harmless, so it is not refused
    const item = await this.db
      .selectFrom("catalog_items")
      .select(["name", "shown_to_others", "owner_org_id", "shareable"])
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!item) throw notFound();
    // Showing goes through the share gate (P3-16); hiding is always allowed
    if (shown) assertShareable(item);
    if (item.shown_to_others === shown) return;
    await this.db
      .updateTable("catalog_items")
      .set({ shown_to_others: shown, updated_at: sql<Date>`now()` as unknown as Date })
      .where("id", "=", itemId)
      .execute();
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "catalog.shown_changed",
      target: itemId,
      detail: { name: item.name, from: item.shown_to_others, to: shown, ...opts.auditDetail },
    });
  }

  private async writeScope(
    actor: string,
    itemId: string,
    target: { scope: PluginScope; orgs?: string[] },
    hash: string,
    opts: ActorOpts & { onlyNarrows?: boolean },
  ): Promise<void> {
    await this.scopeWriter.platformChange(actor, { kind: "scope", hash }, async () => {
      const item = await loadCatalogItem(this.db, itemId, true);
      const t = await resolveScopeTarget(this.db, item, target);
      const from = await listScopeOrgs(this.db, itemId);
      if (
        opts.onlyNarrows &&
        scopeWider(
          { mode: t.scope, orgs: t.orgs } as ApprovalScope,
          { mode: item.scope, orgs: from } as ApprovalScope,
        )
      ) {
        throw new ApiError(
          "plugin.scope_widening_not_allowed",
          `This change widens who can use plugin ${item.name}; widen a plugin's scope in the admin console`,
        );
      }
      // The owner stays listed (P3-17); widening goes through the share gate (P3-16)
      assertOwnerListed(item, t);
      assertShareableTarget(item, { scope: item.scope, orgs: from }, t);
      await this.assertScopeGranted(item, from, t);
      // A scope change sends every theme back to following the plugin (rule 2): each is `all` after
      // only when the plugin is (themes spec §7)
      await assertKeepsPlatformDefault(this.db, item.id, (c) =>
        themeAfterScopeChange(c.disabled, item.disabled, t.scope),
      );
      const p = await computeScopePreview(this.db, this.installer, this.sync, item, t);
      return {
        preview: p,
        conflict: conflictsError,
        apply: async () => {
          if (item.scope === t.scope && from.join() === t.orgs.join() && p.replaced.length === 0)
            return;
          await this.followAgain(actor, itemId, p.replaced, opts);
          await this.scopeWriter.replaceScope({
            kind: "plugin",
            id: itemId,
            scope: t.scope,
            orgs: t.orgs,
          });
          const shared = newlySharedWith({ scope: item.scope, orgs: from }, t);
          if (shared === "all_orgs" || shared.length > 0) {
            await notifyItemShared(
              this.db,
              this.hints,
              item.owner_org_id,
              { kind: "plugin", id: itemId },
              item.name,
              shared,
            );
          }
          await audit(this.db, {
            actorAccountId: actor,
            ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
            action: "catalog.scope_changed",
            target: itemId,
            detail: {
              name: item.name,
              from: { scope: item.scope, orgs: from },
              to: { scope: t.scope, orgs: t.orgs },
              ...opts.auditDetail,
            },
          });
          await this.enqueue(itemId, from);
        },
      };
    });
  }

  private async writeDisabled(
    actor: string,
    itemId: string,
    disabled: boolean,
    hash: string | undefined,
    opts: ActorOpts,
  ): Promise<void> {
    await this.scopeWriter.platformChange(
      actor,
      disabled ? { kind: "disable", hash } : { kind: "enable" },
      async () => {
        const item = await loadCatalogItem(this.db, itemId, true);
        if (item.disabled === disabled) return;
        if (disabled) await assertKeepsPlatformDefault(this.db, item.id, () => "gone");
        const p = await computeScopePreview(
          this.db,
          this.installer,
          this.sync,
          item,
          disabled
            ? await resolveScopeTarget(this.db, item, { disabled: true })
            : {
                scope: item.scope,
                orgs: await listScopeOrgs(this.db, itemId),
                disabled,
                scopeChange: false,
              },
        );
        return {
          preview: p,
          conflict: conflictsError,
          apply: async () => {
            await this.scopeWriter.setDisabled({ kind: "plugin", id: itemId }, disabled);
            await audit(this.db, {
              actorAccountId: actor,
              ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
              action: "catalog.scope_changed",
              target: itemId,
              detail: {
                name: item.name,
                disabled: { from: item.disabled, to: disabled },
                ...opts.auditDetail,
              },
            });
            await this.enqueue(itemId);
          },
        };
      },
    );
  }

  /**
   * Writes an org-owned plugin's shareable flag and copies it to its component rows (ruling P3-2).
   * Turning it off narrows an `optional` / `all` plugin, and each component with its own such
   * scope, to the owner plus the orgs where it is on now (ruling P3-25), and owes the item's
   * scope sync with it. The caller authorizes (the owner org's admin, Task 7). A platform
   * item (no owner) or a missing one -> 404.
   */
  @Transactional()
  async setShareable(itemId: string, shareable: boolean, actor: string | null = null) {
    if (!UUID_RE.test(itemId)) throw notFound();
    const item = await this.db
      .selectFrom("catalog_items")
      .select(["id", "name", "scope", "builtin", "owner_org_id", "shareable"])
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!item || item.owner_org_id === null) throw notFound();
    // a device provider among its extensions goes off in the orgs that only see it shared: read
    // where it is on before the flag changes (the flag alone takes it from them)
    const providers = shareable ? [] : await this.scopeWriter.providerOrgsOf(itemId);
    await this.db
      .updateTable("catalog_items")
      .set({ shareable })
      .where("id", "=", itemId)
      .execute();
    for (const table of [
      "platform_skills",
      "platform_agent_templates",
      "platform_connector_templates",
      "platform_themes",
    ] as const) {
      await this.db
        .updateTable(table as "platform_skills")
        .set({ shareable })
        .where("catalog_item_id", "=", itemId)
        .where("deleted_at", "is", null)
        .execute();
    }
    if (shareable) return;
    const narrowed = await narrowItemOnUnshare(this.db, this.hints, actor, item);
    await this.scopeWriter.oweProvidersWentOff(providers, "a plugin no longer shared");
    await this.scopeWriter.syncPluginAutomations();
    for (const kind of COMPONENT_KINDS) {
      for (const c of await loadComponents(this.db, kind, { itemId, forUpdate: true })) {
        await narrowComponentOnUnshare(this.db, this.hints, actor, c);
      }
    }
    // other orgs' pending enable requests for it (the share gate hides it from them now)
    await reconcileEnableRequestsOf(this.db, this.hints, { kind: "plugin", id: itemId }, actor);
    if (narrowed) await this.enqueue(itemId);
    this.scopeWriter.refreshIsolatedOrgIntent();
  }

  /**
   * Adds one org to a `named` item's list in the caller's transaction (an approved `access`
   * request, spec §5.1 rule 2): nobody loses access, so no preview. The item row is locked; it
   * must be live and not builtin (404 / `plugin.builtin`). Audits `catalog.scope_changed` and owes the item's scope sync in that transaction. Returns whether
   * the list changed (false: not `named`, or listed already).
   */
  @Transactional({ propagation: "mandatory" })
  async addOrg(
    actor: string,
    itemId: string,
    orgId: string,
    opts: ActorOpts & { requestId?: string } = {},
  ): Promise<boolean> {
    const item = await loadCatalogItem(this.db, itemId, true);
    if (!item.builtin && item.scope === "named") {
      const from = await listScopeOrgs(this.db, itemId);
      if (from.includes(orgId)) return false;
      if (opts.actorTokenId !== undefined) {
        throw new ApiError(
          "plugin.scope_widening_not_allowed",
          `Approving this request widens who can use plugin ${item.name}; approve it in the admin console`,
        );
      }
      await this.assertScopeGranted(item, from, { scope: "named", orgs: [...from, orgId] });
    }
    const changed = await addScopeOrg(this.db, this.hints, actor, item, orgId, opts);
    if (changed) await this.enqueue(itemId);
    return changed;
  }

  /**
   * Owes the item's scope sync in the caller's transaction (an ownership transfer, an org upload's
   * confirm in `OrgPluginUploads`).
   */
  @Transactional({ propagation: "mandatory" })
  async enqueueSync(itemId: string): Promise<void> {
    await this.enqueue(itemId);
  }

  /** Owes the item's scope sync in the transaction that changes its scope (outbox spec §8.1). */
  @Transactional({ propagation: "mandatory" })
  private async enqueue(itemId: string, previousOrgs: readonly string[] = []): Promise<void> {
    await this.sync.enqueueItem(itemId, previousOrgs);
  }

  /**
   * Sends the components of the item with their own scope back to following it (a plugin scope
   * change, spec §5 rule 2): `scope_mode = follow`, their own lists dropped, one
   * `component.scope_changed` audit each. In the caller's transaction.
   */
  private async followAgain(
    actor: string,
    itemId: string,
    replaced: ScopePreview["replaced"],
    opts: ActorOpts,
  ): Promise<void> {
    for (const r of replaced) {
      await this.scopeWriter.replaceScope({
        kind: r.kind,
        id: r.id,
        scopeMode: "follow",
        orgs: [],
      });
      await audit(this.db, {
        actorAccountId: actor,
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        action: "component.scope_changed",
        target: r.id,
        detail: { kind: r.kind, name: r.name, itemId, to: { scopeMode: "follow" }, via: "plugin" },
      });
    }
  }
}
