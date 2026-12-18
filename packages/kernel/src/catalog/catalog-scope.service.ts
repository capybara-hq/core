import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { ExtensionAdminOps, pendingGrantFromReview } from "../extensions/admin-ops.js";
import { approvedGrant } from "../extensions/full-access-disclosure.js";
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
import {
  assertNotPlatformDefault,
  type ThemeAfter,
  type ThemePreview,
  themesPreview,
} from "../themes/theme-usage.js";
import { type ActorOpts, type CatalogItemView, CatalogService } from "./catalog.service.js";
import { assertOrgsExist } from "./catalog-items.js";
import { nameConflictError } from "./component-scope.service.js";
import {
  agentsUsing,
  COMPONENT_KINDS,
  type ComponentKind,
  componentOffered,
  componentOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  skillNameClashes,
  switchOf,
  themeIdClashes,
} from "./component-state.js";
import { reconcileEnableRequestsOf } from "./enable-requests.js";
import { orgUsable } from "./org-intent.js";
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

/**
 * What a scope change or a deployment-level disable would take away (spec §5 rule 8): the orgs
 * that have the plugin on now (a live install) and would no longer want it, each with its agents
 * that use the plugin's skills, connectors or agent templates and the number of connectors it
 * created there, which stay as the org's own; and the orgs that would newly want it where its
 * extension has no valid config for the org: the sync installs it there too and it shows
 * `needs_config` until the org's config is set. `scopeHash` is confirmed with the change.
 */
export interface ScopePreview {
  affected: {
    orgId: string;
    orgName: string;
    agents: { id: string; name: string }[];
    /** The connectors the plugin's install created there: they stay as the org's own. */
    connectorsKept: number;
  }[];
  needsConfig: string[];
  /**
   * A scope change only: the plugin's components with their own scope, which the change replaces
   * (they follow the plugin again, spec §5 rule 2).
   */
  replaced: { kind: ComponentKind; id: string; name: string }[];
  /**
   * The orgs the change would newly offer a skill of the plugin whose own skills already use its
   * name, or turn a theme of the plugin on in where another theme with its id is on (rule 10,
   * themes spec §6; `kind: "theme"` with the clashing themes in `themes`, `skills` empty): the
   * change is refused while there are any.
   */
  conflicts: {
    orgId: string;
    orgName: string;
    name: string;
    skills: string[];
    plugins: string[];
    /** Set for a theme id clash; absent for a skill. */
    kind?: "theme";
    /** A theme id clash: the clashing themes on in the org. */
    themes?: string[];
  }[];
  /**
   * The plugin's themes the change takes away from some orgs (themes spec §6): the orgs among
   * them whose default each is and how many people picked it. Absent when no theme is taken away.
   */
  themes?: ThemePreview[];
  scopeHash: string;
  /**
   * The target scope reaches orgs the live grant of the plugin's approved extension revision was
   * not approved for: its approval scope, which a scope review must extend before applying the
   * change. Absent when the target scope is covered.
   */
  grantScope?: { mode: ApprovalScope["mode"]; orgs: string[] };
  /** The maximum scope the person needs to review before applying this target. */
  scopeReview?: { plugin: string; approvalScope: ApprovalScope };
}

/** A scope change (`orgs` only with `named`) or a disable. */
export type ScopeTarget = { scope: PluginScope; orgs?: string[] } | { disabled: true };

/** The state a preview is computed against. */
interface Target {
  scope: PluginScope;
  orgs: string[];
  disabled: boolean;
  /** A scope change: components with their own scope follow the plugin again (rule 2). */
  scopeChange: boolean;
}

interface ItemRow {
  id: string;
  name: string;

  scope: PluginScope;
  builtin: boolean;
  disabled: boolean;
  latest_version: string;
  owner_org_id: string | null;
  shareable: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
const builtinError = () =>
  new ApiError(
    "plugin.builtin",
    "This plugin is built in: it is on in every organization and its scope cannot be changed or disabled",
  );
/** The hash of a preview: sha256 over its sorted JSON, the target included. */
function scopeHash(target: Target, p: Omit<ScopePreview, "scopeHash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        target: { ...target, orgs: [...target.orgs].sort() },
        affected: [...p.affected]
          .sort((a, b) => a.orgId.localeCompare(b.orgId))
          .map((a) => ({
            ...a,
            agents: [...a.agents].sort((x, y) => x.id.localeCompare(y.id)),
          })),
        needsConfig: [...p.needsConfig].sort(),
        replaced: [...p.replaced].sort((a, b) => a.id.localeCompare(b.id)),
        conflicts: [...p.conflicts].sort((a, b) => a.orgId.localeCompare(b.orgId)),
        // only when present: a preview without themes keeps the hash it had before themes
        ...(p.themes !== undefined && { themes: p.themes }),
      }),
    )
    .digest("hex");
}

/**
 * The refusal of a preview's conflicts: skill ones as `plugin.skill_conflict`, theme ones as
 * `theme.id_taken`; both at once as `plugin.skill_conflict` listing every clash (the skill details
 * first, then the theme ones `{ theme, orgId, themes, plugins }`), so none waits for a retry.
 */
export function conflictsError(conflicts: ScopePreview["conflicts"]): ApiError {
  const skills = conflicts.filter((c) => c.kind !== "theme");
  const themes = conflicts.filter((c) => c.kind === "theme").map(({ kind: _k, ...c }) => c);
  if (themes.length === 0) return nameConflictError(skills);
  const t = nameConflictError(themes, "theme");
  if (skills.length === 0) return t;
  const s = nameConflictError(skills);
  return new ApiError(s.code, `${s.message}\n${t.message}`, [
    ...(s.details ?? []),
    ...(t.details ?? []),
  ]);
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
// org-filter: super admin's platform plugin scope: an item's scope list, org switches and installs
// span every org by design (keyed by the platform item id)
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
    const { name, version, sha256 } = await this.permissionTarget(itemId);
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
    const { name, version, sha256 } = await this.permissionTarget(itemId);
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
        (await this.permissionTarget(itemId)).sha256 !== sha256 ||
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

  private async permissionTarget(itemId: string) {
    if (!UUID_RE.test(itemId)) throw notFound();
    const item = await this.db
      .selectFrom("catalog_items as c")
      .leftJoin("catalog_item_versions as v", (join) =>
        join.onRef("v.item_id", "=", "c.id").onRef("v.version", "=", "c.latest_version"),
      )
      .leftJoin("extension_installs as i", "i.name", "c.name")
      .leftJoin("extension_packages as p", (join) =>
        join.on("p.sha256", "=", sql<string>`coalesce(i.sha256, v.extension_sha256)`),
      )
      .select(["c.name", "c.owner_org_id", "p.version", "p.sha256"])
      .where("c.id", "=", itemId)
      .where("c.deleted_at", "is", null)
      .executeTakeFirst();
    if (!item) throw notFound();
    if (item.owner_org_id !== null || !item.version || !item.sha256) {
      throw new ApiError("extension.not_pending", `Plugin ${item.name} has no extension to review`);
    }
    return { name: item.name, version: item.version, sha256: item.sha256 };
  }

  /** The preview of a scope change or a disable (nothing written). */
  async preview(itemId: string, target: ScopeTarget): Promise<ScopePreview> {
    const item = await this.item(itemId, false);
    const t = await this.targetOf(item, target);
    const p = await this.compute(item, t);
    if (!t.scopeChange) return p;
    return { ...p, ...(await this.scopeReview(item, await this.listed(itemId), t)) };
  }

  private async scopeReview(
    item: Pick<ItemRow, "name" | "scope">,
    from: string[],
    target: Pick<Target, "scope" | "orgs">,
  ): Promise<Pick<ScopePreview, "grantScope" | "scopeReview"> | undefined> {
    const current: ApprovalScope = { mode: item.scope, orgs: from } as ApprovalScope;
    const proposed: ApprovalScope = { mode: target.scope, orgs: target.orgs } as ApprovalScope;
    const widensCatalog = scopeWider(proposed, current);
    if (!widensCatalog && !scopeWider(current, proposed)) return;
    // A narrower catalog scope can still name organizations outside an older grant.
    const grant = await approvedGrant(this.db, this.grants, item.name);
    if (grant && !scopeWider(proposed, grant.approvalScope)) return;
    if (!grant) {
      if (!widensCatalog) return;
      const reviewed = await this.db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", item.name)
        .where("approved_version", "is not", null)
        .executeTakeFirst();
      if (!reviewed) return;
    }
    const covered = grant?.approvalScope ?? current;
    // A named replacement may also remove organizations. The grant review preserves the
    // organizations already covered until the separate catalog scope change applies.
    const approvalScope: ApprovalScope =
      proposed.mode === "named" && covered.mode === "named"
        ? { mode: "named", orgs: [...new Set([...covered.orgs, ...proposed.orgs])].sort() }
        : proposed;
    return {
      scopeReview: { plugin: item.name, approvalScope },
      ...(grant && {
        grantScope: {
          mode: grant.approvalScope.mode,
          orgs: grant.approvalScope.mode === "named" ? [...grant.approvalScope.orgs] : [],
        },
      }),
    };
  }

  private async assertScopeGranted(
    item: ItemRow,
    from: string[],
    target: Pick<Target, "scope" | "orgs">,
  ): Promise<void> {
    const current = { mode: item.scope, orgs: from } as ApprovalScope;
    const proposed = { mode: target.scope, orgs: target.orgs } as ApprovalScope;
    if (!scopeWider(proposed, current) && !scopeWider(current, proposed)) return;
    await this.installLock.lock(item.name);
    const review = (await this.scopeReview(item, from, target))?.scopeReview;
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
      const item = await this.item(itemId, true);
      const t = await this.targetOf(item, target);
      const from = await this.listed(itemId);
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
      await this.assertKeepsPlatformDefault(item.id, (c) =>
        c.disabled || item.disabled ? "gone" : t.scope === "all" ? "all" : "narrower",
      );
      const p = await this.compute(item, t);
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
        const item = await this.item(itemId, true);
        if (item.disabled === disabled) return;
        if (disabled) await this.assertKeepsPlatformDefault(item.id, () => "gone");
        const p = await this.compute(
          item,
          disabled
            ? await this.targetOf(item, { disabled: true })
            : { scope: item.scope, orgs: await this.listed(itemId), disabled, scopeChange: false },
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
   * Writes an org-owned plugin's 可共享 flag and copies it to its component rows (ruling P3-2).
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
    const item = await this.item(itemId, true);
    if (!item.builtin && item.scope === "named") {
      const from = await this.listed(itemId);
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
   * 409 `theme.platform_default` when a live theme of the item is the platform default and `after`
   * says the change leaves it narrower than `all` or gone (themes spec §7). In the caller's
   * transaction, before anything is written.
   */
  private async assertKeepsPlatformDefault(
    itemId: string,
    after: (c: { disabled: boolean }) => ThemeAfter,
  ): Promise<void> {
    const themes = await loadComponents(this.db, "theme", { itemId });
    await assertNotPlatformDefault(
      this.db,
      themes.map((c) => c.id),
      (id) => after(themes.find((c) => c.id === id) ?? { disabled: false }),
    );
  }

  /** The live item (row locked with `forUpdate`); missing -> 404, builtin -> `plugin.builtin`. */
  private async item(itemId: string, forUpdate: boolean): Promise<ItemRow> {
    if (!UUID_RE.test(itemId)) throw notFound();
    let q = this.db
      .selectFrom("catalog_items")
      .select([
        "id",
        "name",
        "scope",
        "builtin",
        "disabled",
        "latest_version",
        "owner_org_id",
        "shareable",
      ])
      .where("id", "=", itemId)
      .where("deleted_at", "is", null);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw notFound();
    if (row.builtin) throw builtinError();
    return row;
  }

  /** The `named` list of the item, sorted. */
  private async listed(itemId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .orderBy("org_id")
      .execute();
    return rows.map((r) => r.org_id);
  }

  /** The state after the change: `orgs` only with `named`, each a live org. */
  private async targetOf(item: ItemRow, target: ScopeTarget): Promise<Target> {
    if ("disabled" in target) {
      return {
        scope: item.scope,
        orgs: await this.listed(item.id),
        disabled: true,
        scopeChange: false,
      };
    }
    if (target.orgs !== undefined && target.scope !== "named") {
      throw new ApiError("validation_failed", "orgs: only allowed with scope named", [
        { path: "orgs", message: "only allowed with scope named" },
      ]);
    }
    const orgs = [...new Set(target.orgs ?? [])].sort();
    await assertOrgsExist(this.db, orgs);
    return { scope: target.scope, orgs, disabled: item.disabled, scopeChange: true };
  }

  /** The preview of moving `item` to `target` (read through the current context). */
  private async compute(item: ItemRow, target: Target): Promise<ScopePreview> {
    const db = this.db;
    // one after the other: `db` may be a transaction's single connection
    const orgs = await db
      .selectFrom("orgs")
      .select(["id", "name"])
      .select(({ ref }) => [
        orgUsable(db, ref("orgs.id"), item.id).as("onNow"),
        orgUsable(db, ref("orgs.id"), item.id, {
          itemId: item.id,
          scope: target.scope,
          orgs: target.orgs,
          disabled: target.disabled,
          resetComponents: target.scopeChange,
        }).as("onAfter"),
      ])
      .where("deleted_at", "is", null)
      .orderBy("id")
      .execute();
    const installs = await db
      .selectFrom("plugin_installs")
      .select(["id", "org_id"])
      .where("item_id", "=", item.id)
      .where("version", "is not", null)
      .execute();
    const live = new Map(installs.map((install) => [install.org_id, install.id]));
    const affected: ScopePreview["affected"] = [];
    const needsConfig: string[] = [];
    const onAfter = new Set(orgs.filter((org) => org.onAfter).map((org) => org.id));
    for (const org of orgs) {
      const installId = live.get(org.id);
      if (installId !== undefined && !org.onAfter) {
        const p = await this.installer.previewUninstall(org.id, installId);
        affected.push({
          orgId: org.id,
          orgName: org.name,
          agents: p.agents.map((a) => ({ id: a.id, name: a.name })),
          // A switch-off keeps every connector recorded on the install but disables it with the
          // plugin (spec §5 rule 8); reused ones (created: false) are disabled too
          connectorsKept: p.components.filter((c) => c.kind === "connector").length,
        });
        continue;
      }
      if (!org.onAfter || org.onNow || installId !== undefined) continue;
      let needs = false;
      try {
        needs = await this.sync.needsConfig(org.id, item.id, item.latest_version);
      } catch (e) {
        // Not installable as it is (a dependency unresolved): the sync reports it. Anything else
        // (a database error) propagates: inside the write's transaction it is not recoverable
        if (!(e instanceof ApiError)) throw e;
      }
      // the sync installs it either way (no install asks for input, plugin pages spec §5.2.2);
      // `needsConfig` names the orgs where its extension waits for the org's config
      if (needs) needsConfig.push(org.id);
    }
    const { replaced, conflicts, themesLost } = await this.componentChanges(
      item,
      target,
      orgs,
      onAfter,
      affected,
    );
    const themes = await themesPreview(db, themesLost);
    const p = {
      affected,
      needsConfig,
      replaced,
      conflicts,
      ...(themes !== undefined && { themes }),
    };
    return { ...p, scopeHash: scopeHash(target, p) };
  }

  /**
   * The component side of a plugin scope change or disable (spec §5 rules 2, 8, 10): the
   * components with their own scope a scope change replaces; the orgs where a skill or agent
   * template is on now and would be off after (agents merged into `affected`: a component with its
   * own scope that goes back to following the plugin, or one cut by the disable); and the orgs a
   * skill would newly be offered to whose own skills use its name, or a theme would come on in
   * where another theme with its id is on; and per theme the orgs it would go off in
   * (`themesLost`). `onAfter`: the orgs the plugin is on in after the change.
   */
  private async componentChanges(
    item: ItemRow,
    target: Target,
    orgs: { id: string; name: string }[],
    onAfter: Set<string>,
    affected: ScopePreview["affected"],
  ): Promise<
    Pick<ScopePreview, "replaced" | "conflicts"> & { themesLost: Map<string, Set<string>> }
  > {
    const db = this.db;
    const replaced: ScopePreview["replaced"] = [];
    const conflicts: ScopePreview["conflicts"] = [];
    const themesLost = new Map<string, Set<string>>();
    const lose = new Map<string, Map<string, string>>();
    for (const kind of COMPONENT_KINDS) {
      const comps = await loadComponents(db, kind, { itemId: item.id });
      if (comps.length === 0) continue;
      if (target.scopeChange) {
        for (const c of comps) {
          if (c.scopeMode === "own") replaced.push({ kind, id: c.id, name: c.name });
        }
      }
      if (kind === "connector_template") continue;
      const st = await loadScopeState(db, kind, comps);
      for (const c of comps) {
        const cAfter = target.scopeChange ? { ...c, scopeMode: "follow" as const } : c;
        for (const org of orgs) {
          const pNow = pluginFactsOf(st, c.itemId, org.id);
          const pAfter = pNow && {
            ...pNow,
            scope: target.scope,
            disabled: target.disabled,
            listed: target.orgs.includes(org.id),
            usable: onAfter.has(org.id),
          };
          const listed = listedIn(st, c.id, org.id);
          const s = switchOf(st, c.id, org.id);
          const onNow = componentOn(c, pNow, listed, s);
          const onAfterChange = componentOn(cAfter, pAfter, listed, s);
          if (kind === "theme") {
            if (onNow && !onAfterChange) {
              const set = themesLost.get(c.id) ?? new Set<string>();
              set.add(org.id);
              themesLost.set(c.id, set);
            }
            if (onAfterChange && !onNow) {
              const clash = await themeIdClashes(db, org.id, c, c.name);
              if (clash.length > 0) {
                conflicts.push({
                  orgId: org.id,
                  orgName: org.name,
                  name: c.name,
                  skills: [],
                  themes: clash.map((x) => x.id),
                  plugins: clash.map((x) => x.plugin ?? "platform"),
                  kind: "theme",
                });
              }
            }
            continue;
          }
          if (onNow && !onAfterChange) {
            for (const a of await agentsUsing(db, org.id, kind, [c.id])) {
              const m = lose.get(org.id) ?? new Map<string, string>();
              m.set(a.id, a.name);
              lose.set(org.id, m);
            }
            if (!lose.has(org.id)) lose.set(org.id, new Map());
          }
          if (
            kind === "skill" &&
            componentOffered(cAfter, pAfter, listed) &&
            !componentOffered(c, pNow, listed)
          ) {
            const clash = await skillNameClashes(db, org.id, c, c.name);
            if (clash.skills.length > 0) {
              conflicts.push({ orgId: org.id, orgName: org.name, name: c.name, ...clash });
            }
          }
        }
      }
    }
    for (const org of orgs) {
      const m = lose.get(org.id);
      if (!m) continue;
      let e = affected.find((a) => a.orgId === org.id);
      if (!e) {
        e = { orgId: org.id, orgName: org.name, agents: [], connectorsKept: 0 };
        affected.push(e);
      }
      for (const [id, name] of m) {
        if (!e.agents.some((a) => a.id === id)) e.agents.push({ id, name });
      }
    }
    return { replaced, conflicts, themesLost };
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
