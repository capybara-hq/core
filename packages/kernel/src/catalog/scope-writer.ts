import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { syncPluginAutomations } from "../automations/plugin-lifecycle.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  oweWhereProviderWentOff,
  type ProviderOrg,
  providerOrgsOfItem,
} from "../device-access/provider-intent.js";
import { assertWithdrawalComplete } from "../devices/withdrawal-fence.js";
import { ApiError } from "../errors.js";
import { PluginInstallLock } from "../extensions/locks.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import {
  type HintPublisher,
  publishCapabilities,
  publishPlatformCapabilities,
} from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { ComponentKind } from "./component-state.js";
import { EFFECT_CANDIDATES_LOCK, oweEffectWork } from "./effect-work.js";
import {
  cancelEnableRequestsOfBundle,
  reconcileEnableRequestsOf,
  settleEnableRequests,
} from "./enable-requests.js";
import type { RequestActorOpts } from "./request-rules.js";
import type { PluginScope } from "./scope.js";

export const COMPONENT_SCOPE_TABLE = {
  skill: "platform_skills",
  agent_template: "platform_agent_templates",
  connector_template: "platform_connector_templates",
  theme: "platform_themes",
} as const satisfies Record<ComponentKind, string>;

type ScopeSubject = { kind: "plugin" | ComponentKind; id: string };
/** Persist one component choice in the caller's org transaction. */
export async function writeComponentSwitch(
  db: KernelSchemaDb,
  subject: { kind: ComponentKind | "extension"; id: string },
  orgId: string,
  enabled: boolean,
  actor: string | null,
): Promise<void> {
  if (enabled && subject.kind === "extension")
    await assertWithdrawalComplete(db, subject.id, orgId);
  await db
    .insertInto("component_org_switches")
    .values({
      kind: subject.kind,
      component_id: subject.id,
      org_id: orgId,
      enabled,
      updated_by: actor,
    })
    .onConflict((oc) =>
      oc.columns(["kind", "component_id", "org_id"]).doUpdateSet({
        enabled,
        updated_by: actor,
        updated_at: sql<Date>`now()`,
      }),
    )
    .execute();
}

type ScopeListChange =
  | { kind: "plugin"; id: string; scope: PluginScope; orgs: readonly string[] }
  | ({
      kind: ComponentKind;
      id: string;
      orgs: readonly string[];
    } & (
      | { scopeMode: "own" | "follow"; scope: PluginScope }
      | { scopeMode: "follow"; scope?: never }
    ));

/**
 * Apply a typed scope change in the caller's transaction and under its target lock. Every scope
 * write re-checks the pending enable requests of the subject in every org
 * ({@link reconcileEnableRequestsOf}), so no caller can narrow a scope and leave a stale request;
 * `hints` publishes the requests it settles.
 */
export async function writeScope(
  db: KernelSchemaDb,
  hints: HintPublisher,
  change: ScopeListChange,
): Promise<void> {
  await writeScopeRows(db, change);
  await reconcileEnableRequestsOf(db, hints, { kind: change.kind, id: change.id }, null);
}

async function writeScopeRows(db: KernelSchemaDb, change: ScopeListChange): Promise<void> {
  const { kind, id, scope, orgs } = change;
  const updated_at = sql<Date>`now()`;
  if (kind === "plugin") {
    await db.updateTable("catalog_items").set({ scope, updated_at }).where("id", "=", id).execute();
    // org-filter: a platform scope confirmation replaces the named list across organizations.
    await db.deleteFrom("catalog_item_scope_orgs").where("item_id", "=", id).execute();
    if (scope === "named" && orgs.length > 0) {
      await db
        .insertInto("catalog_item_scope_orgs")
        .values(orgs.map((org_id) => ({ item_id: id, org_id })))
        .execute();
    }
    return;
  }
  await db
    .updateTable(COMPONENT_SCOPE_TABLE[kind])
    .set({ ...(scope !== undefined && { scope }), scope_mode: change.scopeMode, updated_at })
    .where("id", "=", id)
    .execute();
  // org-filter: a platform scope confirmation replaces the named list across organizations.
  await db
    .deleteFrom("component_scope_orgs")
    .where("kind", "=", kind)
    .where("component_id", "=", id)
    .execute();
  if (change.scopeMode === "own" && orgs.length > 0) {
    await db
      .insertInto("component_scope_orgs")
      .values(orgs.map((org_id) => ({ kind, component_id: id, org_id })))
      .execute();
  }
}

/** Extend a named plugin scope under its item lock. */
export async function addNamedPluginOrg(
  db: KernelSchemaDb,
  itemId: string,
  orgId: string,
): Promise<boolean> {
  const inserted = await db
    .insertInto("catalog_item_scope_orgs")
    .values({ item_id: itemId, org_id: orgId })
    .onConflict((oc) => oc.doNothing())
    .returning("org_id")
    .executeTakeFirst();
  return inserted !== undefined;
}

type ScopeConfirmation =
  | { kind: "scope"; hash: string }
  | { kind: "disable"; hash: string | undefined }
  | { kind: "enable" };

interface ScopePreview<Conflict> {
  scopeHash: string;
  conflicts: Conflict[];
}

interface PreparedScopeWrite<Result, Conflict> {
  preview: ScopePreview<Conflict>;
  conflict: (conflicts: Conflict[]) => ApiError;
  apply: () => Promise<Result>;
}

export function assertScopePreview<Conflict>(
  confirmation: ScopeConfirmation,
  preview: ScopePreview<Conflict>,
  conflict: (conflicts: Conflict[]) => ApiError,
): void {
  if (confirmation.kind !== "enable" && confirmation.hash !== preview.scopeHash) {
    throw new ApiError(
      "plugin.scope_stale",
      "What this change affects has changed since the preview; preview it again and confirm the new hash",
    );
  }
  if (preview.conflicts.length > 0) throw conflict(preview.conflicts);
}

/** Authorize and confirm a platform scope change in the transaction that applies it. */
@Injectable()
export class ScopeWriter {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  @Transactional()
  async platformChange<Result, Conflict>(
    actor: string,
    confirmation: ScopeConfirmation,
    prepare: () => Promise<PreparedScopeWrite<Result, Conflict> | undefined>,
  ): Promise<Result | undefined> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await this.adminLock.lockAndAuthorize(actor);
    const change = await prepare();
    if (change === undefined) return undefined;
    assertScopePreview(confirmation, change.preview, change.conflict);
    return change.apply();
  }

  /**
   * The orgs where the extensions of catalog item `itemId` serve live devices as their provider
   * (only `orgId` when given), each with whether it is on there now; read before a write that may
   * switch them off, in the caller's transaction ({@link oweProvidersWentOff} after it).
   */
  @Transactional({ propagation: "mandatory" })
  async providerOrgsOf(itemId: string, orgId?: string): Promise<ProviderOrg[]> {
    return providerOrgsOfItem(this.kdb.db, itemId, orgId);
  }

  /**
   * After the write, in its transaction: owes the stops of the host services on the devices of
   * each provider of `before` that was on and is off now, and their machines' close
   * (`oweWhereProviderWentOff`).
   */
  /**
   * After a write that changes where plugins are usable outside this writer (a sharing change), in
   * its transaction: the plugin automations follow ({@link syncPluginAutomations}).
   */
  @Transactional({ propagation: "mandatory" })
  async syncPluginAutomations(): Promise<void> {
    await syncPluginAutomations(this.kdb.db, this.outbox);
  }

  @Transactional({ propagation: "mandatory" })
  async oweProvidersWentOff(before: readonly ProviderOrg[], reason: string): Promise<void> {
    await oweWhereProviderWentOff(this.kdb.db, this.outbox, before, reason);
  }

  /** Persist the scope and its named list together after platform confirmation. */
  @Transactional({ propagation: "mandatory" })
  async replaceScope(change: ScopeListChange): Promise<void> {
    const db = this.kdb.db;
    // org-filter: the platform scope change captures every previously listed organization.
    const previousOrgs =
      change.kind === "connector_template"
        ? (
            await db
              .selectFrom("component_scope_orgs")
              .select("org_id")
              .where("kind", "=", change.kind)
              .where("component_id", "=", change.id)
              .execute()
          ).map((row) => row.org_id)
        : [];
    // (writeScope re-checks the pending enable requests of the subject)
    await writeScope(db, this.hints, change);
    if (change.kind === "connector_template") {
      await this.oweConnectorTemplate(change.id, { previousOrgs });
    }
    if (change.kind === "plugin") await syncPluginAutomations(db, this.outbox);
    if (change.kind === "plugin" || change.kind === "connector_template") {
      this.refreshIsolatedOrgIntent();
    }
    // a skill or agent template owes no effect pairs (no affected-org set): `platform-caps`
    if (change.kind === "skill" || change.kind === "agent_template") {
      publishPlatformCapabilities(this.hints);
    }
  }

  /** Persist deployment enablement after platform confirmation. */
  @Transactional({ propagation: "mandatory" })
  async setDisabled(subject: ScopeSubject, disabled: boolean): Promise<void> {
    const table = subject.kind === "plugin" ? "catalog_items" : COMPONENT_SCOPE_TABLE[subject.kind];
    // a device provider among its extensions goes off where it was on (device model §5.2)
    const providers = subject.kind === "plugin" ? await this.providerOrgsOf(subject.id) : [];
    if (!disabled)
      for (const p of providers) await assertWithdrawalComplete(this.kdb.db, p.plugin, p.orgId);
    await this.kdb.db
      .updateTable(table)
      .set({ disabled, updated_at: sql<Date>`now()` })
      .where("id", "=", subject.id)
      .execute();
    await this.oweProvidersWentOff(providers, "a plugin disabled on the deployment");
    if (subject.kind === "plugin") await syncPluginAutomations(this.kdb.db, this.outbox);
    if (subject.kind === "connector_template") await this.oweConnectorTemplate(subject.id, {});
    await reconcileEnableRequestsOf(this.kdb.db, this.hints, subject, null);
    if ((subject.kind === "plugin" && disabled) || subject.kind === "connector_template") {
      this.refreshIsolatedOrgIntent();
    }
    if (subject.kind === "skill" || subject.kind === "agent_template") {
      publishPlatformCapabilities(this.hints);
    }
  }

  /**
   * Store local intent under the caller's transaction and org lock. The org's pending enable
   * requests follow in the same transaction: switching a plugin or component on settles the
   * requests that target it ({@link settleEnableRequests}); switching a plugin off cancels the
   * requests for an extension or component that needed it on ({@link cancelEnableRequestsOfBundle}).
   */
  @Transactional({ propagation: "mandatory" })
  async setOrgSwitch(
    subject: ScopeSubject,
    orgId: string,
    enabled: boolean,
    actor: string | null,
    /**
     * The token and audit detail of the write, for the settled requests' audit; `settle: false`
     * (an install failure recording the switch) leaves pending requests pending.
     */
    opts: RequestActorOpts & { settle?: boolean } = {},
  ): Promise<void> {
    const db = this.kdb.db;
    const values = { org_id: orgId, enabled, updated_by: actor };
    const update = { enabled, updated_by: actor, updated_at: sql<Date>`now()` };
    if (subject.kind === "plugin") {
      // a device provider among its extensions goes off in the org where it was on (§5.2)
      const providers = await this.providerOrgsOf(subject.id, orgId);
      if (enabled) for (const p of providers) await assertWithdrawalComplete(db, p.plugin, p.orgId);
      const sources = enabled
        ? []
        : await db
            .selectFrom(extensionSourcesQuery(db).as("source"))
            .select("source.plugin")
            .where("source.item_id", "=", subject.id)
            .orderBy("source.plugin")
            .execute();
      for (const { plugin } of sources) await this.installLock.shared(plugin);
      await db
        .insertInto("catalog_item_org_switches")
        .values({ item_id: subject.id, ...values })
        .onConflict((oc) => oc.columns(["item_id", "org_id"]).doUpdateSet(update))
        .execute();
      if (sources.length > 0) {
        await db
          .deleteFrom("component_org_switches")
          .where("org_id", "=", orgId)
          .where("kind", "=", "extension")
          .where(
            "component_id",
            "in",
            sources.map((source) => source.plugin),
          )
          .execute();
      }
      await oweEffectWork(this.outbox, db, { itemIds: [subject.id], orgId, previousOrgs: [orgId] });
      await this.oweProvidersWentOff(providers, "a plugin switched off in an org");
      await syncPluginAutomations(db, this.outbox, { orgId });
      if (enabled) {
        await settleEnableRequests(
          db,
          this.hints,
          orgId,
          { kind: "plugin", id: subject.id },
          actor,
          opts,
        );
      } else await cancelEnableRequestsOfBundle(db, this.hints, orgId, subject.id, actor);
    } else {
      await writeComponentSwitch(db, { kind: subject.kind, id: subject.id }, orgId, enabled, actor);
      if (subject.kind === "connector_template") {
        await this.oweConnectorTemplate(subject.id, { orgId, previousOrgs: [orgId] });
      }
      if (enabled && subject.kind !== "theme") {
        await settleEnableRequests(
          db,
          this.hints,
          orgId,
          { kind: subject.kind, id: subject.id },
          actor,
          opts,
        );
      }
    }
    if ((subject.kind === "plugin" && !enabled) || subject.kind === "connector_template") {
      // (its `catalog.org-intent-changed` publishes the org's `capabilities` hint too)
      this.refreshIsolatedOrgIntent(orgId);
    } else {
      // the org's committed intent changed: its members' pickers refetch
      publishCapabilities(this.hints, [orgId]);
    }
  }

  private async oweConnectorTemplate(
    id: string,
    scope: { orgId?: string; previousOrgs?: readonly string[] },
  ): Promise<void> {
    const db = this.kdb.db;
    const template = await db
      .selectFrom("platform_connector_templates")
      .select("catalog_item_id")
      .where("id", "=", id)
      .executeTakeFirst();
    if (template) {
      await oweEffectWork(this.outbox, db, { itemIds: [template.catalog_item_id], ...scope });
    }
  }

  /** Catalog switches can change the intent of extensions brought in through a dependency. */
  refreshIsolatedOrgIntent(orgId?: string): void {
    afterCommit(() =>
      this.events.emit("catalog.org-intent-changed", orgId === undefined ? {} : { orgId }),
    );
  }
}
