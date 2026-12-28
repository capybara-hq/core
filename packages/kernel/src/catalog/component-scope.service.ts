import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { PluginGuides } from "../extensions/plugin-guides.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgRole } from "../orgs/roles.js";
import {
  ComponentPromotion,
  PROMOTION_ATTEMPTS,
  type PreparedPromotion,
  PromotionStale,
  promotionStaleError,
} from "./component-promotion.js";
import { loadComponentRow, notFound } from "./component-scope/helpers.js";
import type { ComponentScopeHost } from "./component-scope/host.js";
import * as orgSwitchOps from "./component-scope/org-switch.js";
import * as platformWriteOps from "./component-scope/platform-writes.js";
import * as previewOps from "./component-scope/preview.js";
import * as queryOps from "./component-scope/queries.js";
import type {
  AuditOpts,
  ComponentScopePreview,
  ComponentSwitchResult,
  ComponentTarget,
  ComponentVersionView,
  ComponentView,
  OrgOfferedComponentView,
  ResolvedComponent,
  SwitchPreviewResult,
  Target,
} from "./component-scope/types.js";
import { type ComponentKind, type ComponentRow, loadComponents } from "./component-state.js";
import { PluginInstaller } from "./plugin-install.js";
import type { PluginScope } from "./scope.js";
import { ScopeWriter } from "./scope-writer.js";

export { nameConflictError } from "./component-scope/helpers.js";
export type {
  ComponentScopePreview,
  ComponentSwitchResult,
  ComponentTarget,
  ComponentVersionView,
  ComponentView,
  OrgComponentView,
  OrgOfferedComponentView,
} from "./component-scope/types.js";

/**
 * Component scope and org switches (plugin scope phase 2, Task 6; spec §5 rules 2, 5, 8, 10, 11,
 * §13.5). The super admin gives a platform component its own scope (`all` / `optional` / `named`),
 * sends it back to following its plugin, disables it on the whole deployment or shows it to other
 * orgs; each change that takes something away is previewed and confirmed with `scopeHash`
 * (recomputed under the component row lock; a difference -> 409 `plugin.scope_stale`), and one that
 * would offer a skill to an org whose own skill has its name is refused (409 `plugin.skill_conflict`).
 * An org admin switches one component on or off in the org (only that component, rule 5); one of a
 * builtin plugin -> 409 `plugin.scope_locked` (an `all` one may go off, layering spec §4); switching
 * off something in use is previewed with its agents first.
 * Name clashes are checked for skills, agent templates by their roster type, and themes by their
 * id among the themes on in an org (themes spec §6). A change that would take the platform default
 * theme away from an org is refused (409 `theme.platform_default`, themes spec §7). Components are
 * resolved at read time (skills/usable.ts, agents/templates.ts), so nothing is enqueued.
 * Stateless, shared by every replica.
 */
@Injectable()
export class ComponentScopeService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(ScopeWriter) private readonly scopeWriter: ScopeWriter,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    /** Promote on share (ruling P3-3): an org row shown or associated becomes a platform row. */
    @Inject(ComponentPromotion) private readonly promotion: ComponentPromotion,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The connector templates' setup guides (the org list's `guide`). */
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "templateGuides">,
    /** A connector template switched on where its plugin is installed gets its connector. */
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): ComponentScopeHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get adminLock() {
        return self.adminLock;
      },
      get scopeWriter() {
        return self.scopeWriter;
      },
      get orgLock() {
        return self.orgLock;
      },
      get promotion() {
        return self.promotion;
      },
      get guides() {
        return self.guides;
      },
      get installer() {
        return self.installer;
      },
      get hints() {
        return self.hints;
      },
      list: (...a) => self.list(...a),
      view: (...a) => self.view(...a),
      resolve: (...a) => self.resolve(...a),
      withPromotion: (...a) => self.withPromotion(...a),
      component: (...a) => self.component(...a),
      targetOf: (...a) => self.targetOf(...a),
      compute: (...a) => self.compute(...a),
      writeScope: (...a) => self.writeScope(...a),
      writeDisabled: (...a) => self.writeDisabled(...a),
      writeShown: (...a) => self.writeShown(...a),
    };
  }

  /**
   * What the admin routes act on (ruling P3-23): the platform component `id`, an org row the org
   * promoted already (its platform row), or an org's own row not promoted yet. A connector
   * template or a theme has no org rows; anything else -> 404 `component.not_found`.
   */
  private async resolve(kind: ComponentKind, id: string): Promise<ResolvedComponent> {
    const [c] = await loadComponents(this.db, kind, { ids: [id] });
    if (c) return { c };
    if (kind === "connector_template" || kind === "theme") throw notFound();
    const org = await this.promotion.orgRow(kind, id);
    if (!org) throw notFound();
    if (org.link === null) return { org };
    const [linked] = await loadComponents(this.db, kind, { ids: [org.link] });
    if (!linked) throw notFound();
    return { c: linked };
  }

  /**
   * Runs `write` with the org row prepared for promotion ({@link ComponentPromotion.prepare}, files
   * copied before the transaction), preparing again when the row changed meanwhile.
   */
  private async withPromotion<T>(
    kind: "skill" | "agent_template",
    orgRowId: string,
    write: (p: PreparedPromotion) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const prepared = await this.promotion.prepare(kind, orgRowId);
      try {
        return await write(prepared);
      } catch (e) {
        await this.promotion.discard(prepared);
        if (!(e instanceof PromotionStale)) throw e;
        if (attempt >= PROMOTION_ATTEMPTS) throw promotionStaleError();
      }
    }
  }

  /** The platform components of `kind`, with their effective scope and the orgs they are on in. */
  async list(kind: ComponentKind): Promise<ComponentView[]> {
    return queryOps.listComponents(this.host(), kind);
  }

  /**
   * The platform components offered to the org (`kind` / `itemId`: only those), by kind then name:
   * on there, or visible to it and not stopped on the deployment (spec §5 rules 5, 11, §13.5).
   */
  async orgList(
    orgId: string,
    filter: { kind?: ComponentKind; itemId?: string },
  ): Promise<OrgOfferedComponentView[]> {
    return queryOps.listOrgComponents(this.host(), orgId, filter);
  }

  /**
   * The picker projection of {@link orgList}'s rows for a reader of `role` (org-usable spec
   * "Members and guests"): each skill, agent template or connector template that is off, not
   * locked, and whose owning switch the reader may ask an org admin to turn on gets
   * `requestable: true` and the org's pending request for that switch. The selectable set (`on`)
   * is unchanged.
   */
  async withRequestable<T extends OrgOfferedComponentView>(
    orgId: string,
    role: OrgRole,
    rows: T[],
  ): Promise<T[]> {
    return queryOps.attachRequestable(this.host(), orgId, role, rows);
  }

  /** The preview of a scope change, a disable or a return to following the plugin (nothing written). */
  async preview(
    kind: ComponentKind,
    id: string,
    target: ComponentTarget,
  ): Promise<ComponentScopePreview> {
    return previewOps.previewComponentScope(this.host(), kind, id, target);
  }

  /** Gives the component its own scope, or makes it follow its plugin again, after its preview. */
  async setScope(
    actor: string,
    kind: ComponentKind,
    id: string,
    body: ({ scope: PluginScope; orgs?: string[] } | { follow: true }) & { scopeHash: string },
    opts: AuditOpts = {},
  ): Promise<ComponentView> {
    return platformWriteOps.setComponentScope(this.host(), actor, kind, id, body, opts);
  }

  /**
   * Disables the component on the whole deployment (after its preview, `scopeHash` required) or
   * enables it again (no hash; refused while an org it would be offered to has a skill of its name).
   */
  async setDisabled(
    actor: string,
    kind: ComponentKind,
    id: string,
    body: { disabled: boolean; scopeHash?: string },
    opts: AuditOpts = {},
  ): Promise<ComponentView> {
    return platformWriteOps.setComponentDisabled(this.host(), actor, kind, id, body, opts);
  }

  /** Shows or hides the component to orgs outside its `named` list (never makes it usable). */
  async setShown(
    actor: string,
    kind: ComponentKind,
    id: string,
    shown: boolean,
    opts: AuditOpts = {},
  ): Promise<ComponentView> {
    return platformWriteOps.setComponentShown(this.host(), actor, kind, id, shown, opts);
  }

  /**
   * The org admin's switch of one component (`PUT orgs/:orgId/components/:kind/:id/switch`): only
   * this component (rule 5). A component not offered to the org -> 404. On: refused while the
   * component or its plugin is disabled (`plugin.disabled`) or an own skill of the org has its name
   * (`plugin.skill_conflict`, rule 10; a theme: `theme.id_taken`). Off: the platform default theme
   * while it is on -> `theme.platform_default`; of a builtin plugin -> `plugin.scope_locked`; while it
   * is on, without `confirm` the preview (agents that use it) and its hash are returned, with the
   * current hash the switch is written (a changed preview -> `plugin.switch_stale`).
   */
  @Transactional()
  async setSwitch(
    orgId: string,
    actor: string,
    kind: ComponentKind,
    id: string,
    body: { enabled: boolean; confirm?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<ComponentSwitchResult> {
    return orgSwitchOps.setOrgComponentSwitch(
      this.host(),
      orgId,
      actor,
      kind,
      id,
      body,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * What {@link setSwitch} would do to the org's switch, read-only (the Platform tool's preview):
   * the component as the org sees it, whether it is `stopped` on the deployment, and for one that
   * is on and can be switched off the preview of the agents that lose it with the `confirm` hash
   * the switch-off needs (both null otherwise). Unknown or not offered -> 404 `component.not_found`.
   */
  async switchPreview(
    orgId: string,
    kind: ComponentKind,
    id: string,
  ): Promise<SwitchPreviewResult> {
    return orgSwitchOps.previewOrgComponentSwitch(this.host(), orgId, kind, id);
  }

  /**
   * A live component's versions, newest first. A connector template keeps no history: its one entry
   * is the current version. Missing (or removed) -> 404 `component.not_found`.
   */
  async versions(kind: ComponentKind, id: string): Promise<ComponentVersionView[]> {
    return queryOps.listComponentVersions(this.host(), kind, id);
  }

  private async writeScope(
    actor: string,
    kind: ComponentKind,
    id: string,
    target: { scope: PluginScope; orgs?: string[] } | { follow: true },
    hash: string,
    opts: AuditOpts,
    x: { hashId: string; promote?: PreparedPromotion },
  ): Promise<string> {
    return platformWriteOps.writeComponentScope(
      this.host(),
      actor,
      kind,
      id,
      target,
      hash,
      opts,
      x,
    );
  }

  private async writeDisabled(
    actor: string,
    kind: ComponentKind,
    id: string,
    disabled: boolean,
    hash: string | undefined,
    opts: AuditOpts,
  ): Promise<void> {
    return platformWriteOps.writeComponentDisabled(
      this.host(),
      actor,
      kind,
      id,
      disabled,
      hash,
      opts,
    );
  }

  /** `promote`: the org row to promote first, in this transaction. Returns the id written. */
  @Transactional()
  private async writeShown(
    actor: string,
    kind: ComponentKind,
    id: string,
    shown: boolean,
    opts: AuditOpts,
    promote?: PreparedPromotion,
  ): Promise<string> {
    return platformWriteOps.writeComponentShown(this.host(), actor, kind, id, shown, opts, promote);
  }

  private async view(kind: ComponentKind, id: string): Promise<ComponentView> {
    const v = (await this.list(kind)).find((x) => x.id === id);
    if (!v) throw notFound();
    return v;
  }

  /** The live component (row locked with `forUpdate`); missing -> 404, of a builtin plugin -> 409. */
  private async component(
    kind: ComponentKind,
    id: string,
    forUpdate: boolean,
  ): Promise<ComponentRow> {
    return loadComponentRow(this.db, kind, id, forUpdate);
  }

  private async targetOf(
    c: ComponentRow,
    target: ComponentTarget,
    listed?: string[],
  ): Promise<Target> {
    return previewOps.resolveTarget(this.host(), c, target, listed);
  }

  private async compute(
    c: ComponentRow,
    target: Target,
    x: { hashId?: string; listed?: string[] } = {},
  ): Promise<ComponentScopePreview> {
    return previewOps.computeScopePreview(this.host(), c, target, x);
  }
}
