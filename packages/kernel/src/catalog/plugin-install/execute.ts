import { randomUUID } from "node:crypto";
import type { PluginEffectError } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { lockOrgForActions, requiredActions } from "../catalog-content.js";
import { assertItemInstallable, resolveRequestsByInstall } from "../request-rules.js";
import { ScopeNoLongerWanted, wantedByScope } from "../scope-state.js";
import { oweTemplateConnectors } from "../template-connector-jobs.js";
import {
  alreadyInstalled,
  appliesOrgEffects,
  dependencyDisabled,
  installNotFound,
  planActions,
  unresolved,
} from "./helpers.js";
import type { ExecuteCtx, PluginInstallHost } from "./host.js";
import {
  type Component,
  type InstallActorOpts,
  InstallFailure,
  type InstallPlan,
  type PluginInstallInput,
  type PluginInstallView,
  type Step,
} from "./types.js";

export async function installPluginFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  itemId: string,
  version: string,
  input: PluginInstallInput,
  opts: InstallActorOpts & { switchOn?: boolean; via?: "scope" } = {},
): Promise<PluginInstallView | null> {
  const { switchOn, via, ...actorOpts } = opts;
  const plan = await host.plan(orgId, actor, itemId, version, input, "", undefined);
  await host.assertNoSkillConflicts(orgId, plan);
  await host.assertNoThemeClashes(orgId, itemId);
  const attemptedGeneration =
    actor !== null && via === undefined ? await host.effectGeneration(orgId, itemId) : undefined;
  let installId: string | null;
  try {
    installId = await host.execute(orgId, actor, plan, actorOpts, {
      actions: planActions(plan),
      ...(switchOn === true && { switchOn }),
      ...(via !== undefined && { via }),
    });
  } catch (e) {
    if (!(e instanceof InstallFailure)) throw e;
    if (actor !== null && via === undefined) {
      await host.recordInstallFailure(
        orgId,
        actor,
        plan,
        e,
        switchOn === true,
        attemptedGeneration,
        actorOpts,
      );
    }
    // Retryable: a dependency another install is still installing, or the connector this install
    // would reuse went away meanwhile: a 409 as it is, with the message saying what to do
    if (
      e.cause instanceof ApiError &&
      (e.cause.code === "plugin.install_in_progress" ||
        e.cause.code === "catalog.connector_removed")
    ) {
      throw e.cause;
    }
    const dep = e.dependency.length > 0 ? ` in dependency ${e.dependency.join(" > ")}` : "";
    throw new ApiError(
      "plugin.install_failed",
      `Installing the plugin failed at step ${e.step}${dep} (${e.code}); the components it created were removed`,
      [
        {
          step: e.step,
          code: e.code,
          ...(e.dependency.length > 0 && { dependency: e.dependency.join(" > ") }),
          ...(e.cause instanceof ApiError && { message: e.cause.message }),
          ...(e.cause instanceof ApiError &&
            e.cause.details !== undefined && { causeDetails: e.cause.details }),
          rolledBack: e.rolledBack,
        },
      ],
    );
  }
  if (installId === null) return null;
  const [view] = await host.list(orgId, installId);
  if (!view) throw installNotFound();
  return view;
}

export async function readEffectGeneration(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
): Promise<string | undefined> {
  const work = await host.db
    .selectFrom("plugin_effect_work")
    .select("generation")
    .where("item_id", "=", itemId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return work?.generation;
}

export async function recordInstallFailureIn(
  host: PluginInstallHost,
  orgId: string,
  actor: string,
  plan: InstallPlan,
  failure: InstallFailure,
  switchOn: boolean,
  attemptedGeneration: string | undefined,
  opts: InstallActorOpts,
): Promise<void> {
  await lockOrgForActions(host.orgLock, orgId, actor, planActions(plan));
  await assertItemInstallable(host.db, orgId, plan.itemId);
  if ((await host.effectGeneration(orgId, plan.itemId)) !== attemptedGeneration) return;
  const existing = await host.db
    .selectFrom("plugin_installs")
    .select("version")
    .where("item_id", "=", plan.itemId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (existing?.version != null) return;
  if (switchOn) {
    // the setup failed: pending enable requests stay pending (never "approved" for a failed
    // setup); the failure shows in the org's setup diagnostics
    await host.scopeWriter.setOrgSwitch({ kind: "plugin", id: plan.itemId }, orgId, true, actor, {
      ...opts,
      settle: false,
    });
  }
  const work = await host.db
    .updateTable("plugin_effect_work")
    .set({ state: "settled", updated_at: new Date() })
    .where("item_id", "=", plan.itemId)
    .where("org_id", "=", orgId)
    .returning("generation")
    .executeTakeFirst();
  const error: PluginEffectError = {
    generation: work?.generation ?? "0",
    operation: "install",
    code: failure.code,
    message: `Plugin setup failed at the ${failure.step} step (${failure.code}). Check the plugin's configuration and dependencies.`,
    attemptedAt: new Date().toISOString(),
  };
  await host.db
    .insertInto("plugin_installs")
    .values({
      id: randomUUID(),
      item_id: plan.itemId,
      org_id: orgId,
      version: null,
      installed_by: actor,
      status: "install_failed",
      error: JSON.stringify(error),
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "item_id"]).doUpdateSet({
        status: "install_failed",
        error: JSON.stringify(error),
      }),
    )
    .execute();
  await audit(host.db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "plugin.org_install_failed",
    target: plan.itemId,
    detail: { ...error, ...opts.auditDetail },
  });
}

async function installDependenciesStep(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  plan: InstallPlan,
  installId: string,
  approvedBy: string,
  opts: InstallActorOpts,
  ctx: ExecuteCtx,
  record: (c: Component) => Promise<void>,
): Promise<void> {
  for (const { dep, plan: depPlan } of plan.dependencies) {
    // Installed already (before, or by an earlier dependency): recorded, not reinstalled
    if ((await host.recordDependency(orgId, dep, record)) !== undefined) continue;
    if (depPlan === null) {
      throw unresolved(
        dep.name,
        dep.range,
        "its install in this organization was removed meanwhile; try again",
      );
    }
    let child: string | null;
    try {
      child = await host.execute(orgId, actor, depPlan, opts, {
        actions: requiredActions(depPlan.manifest),
        approvedBy,
        parent: installId,
        ...(ctx.via !== undefined && { via: ctx.via }),
      });
    } catch (e) {
      if (e instanceof InstallFailure) {
        throw new InstallFailure(e.step, e.cause, [dep.name, ...e.dependency], e.rolledBack);
      }
      throw new InstallFailure("dependencies", e, [dep.name], true);
    }
    if (child !== null) await host.recordDependency(orgId, dep, record, child);
  }
}

async function installConnectorsStep(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  plan: InstallPlan,
  opts: InstallActorOpts,
  record: (c: Component) => Promise<void>,
): Promise<void> {
  const { itemId } = plan;
  for (const ct of plan.templates) {
    // An earlier switch-off kept this template's connector (its agents use it): the plugin
    // takes it back instead of creating a second one, whose default slug the first holds
    const existing = await host.liveTemplateConnector(orgId, itemId, ct.id);
    if (existing !== undefined) {
      // Switching the plugin back on switches back on the connectors it switched off; one an
      // admin disabled by hand stays off
      await host.connectors.enableIfPluginDisabledIn(orgId, existing, itemId);
      await record({
        kind: "connector",
        ref: existing,
        created: false,
        skillVersion: null,
        templateId: ct.id,
      });
      continue;
    }
    const ci = plan.connectors.get(ct.id);
    if (!ci) {
      // The plan skipped this template because a live connector existed, and it went away
      // since (deleted between planning and this step): fail honestly, so the install is
      // retried and the new plan creates the connector
      throw new ApiError(
        "catalog.connector_removed",
        `The connector this install would reuse for connector template ${ct.id} was removed meanwhile; start the install again`,
      );
    }
    // No outbound call: the row is written with an empty tool list, which the outbox lists
    // after the commit when the connector is ready (plugin pages spec §5.2.1)
    const connectorId = await host.connectors.createDeferredIn(orgId, actor, ci, {
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      ...(opts.auditDetail !== undefined && { auditDetail: opts.auditDetail }),
    });
    await record({
      kind: "connector",
      ref: connectorId,
      created: true,
      skillVersion: null,
      templateId: ct.id,
    });
  }
}

/**
 * Runs a plan: the install row, then the steps. Throws {@link InstallFailure} once the row exists
 * (after rolling back); errors before it propagate as they are. Returns the install id.
 */
export async function executePlan(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  plan: InstallPlan,
  opts: InstallActorOpts,
  ctx: ExecuteCtx,
): Promise<string | null> {
  const { itemId } = plan;
  // The install row (role and item policy re-checked under the lock; one live install per org
  // and item)
  const installId = await host.createInstallRow(orgId, actor, plan, opts, ctx);

  if (installId === null) return null;
  const done: Component[] = [];
  // Records a component in the transaction of the context (none: on its own; the install row
  // already cleaned up -> the FK fails, the install aborts and rolls back)
  const record = async (c: Component) => {
    // Into `done` first: a component that exists is rolled back even when recording it fails
    // (enabling an extension and recording it share one transaction and fail together)
    done.push(c);
    await host.db
      .insertInto("plugin_install_components")
      .values({
        install_id: installId,
        kind: c.kind,
        ref: c.ref,
        created: c.created,
        skill_version: c.skillVersion,
        template_id: c.templateId ?? null,
      })
      .onConflict((oc) => oc.columns(["install_id", "kind", "ref"]).doNothing())
      .execute();
  };
  const approvedBy = ctx.approvedBy ?? itemId;
  const nested = ctx.approvedBy !== undefined;
  let step: Step = "dependencies";
  try {
    await installDependenciesStep(
      host,
      orgId,
      actor,
      plan,
      installId,
      approvedBy,
      opts,
      ctx,
      record,
    );
    step = "extension";
    if (plan.extension !== null) {
      await host.enableExtension(
        orgId,
        plan.extension,
        { enabled: true },
        actor,
        opts.actorTokenId,
        { viaItem: itemId, ...(nested && { approvedBy }) },
      );
    }
    step = "connectors";
    await installConnectorsStep(host, orgId, actor, plan, opts, record);
    // Skills and agent templates are platform components (plugin scope phase 2): stored once for
    // the deployment and on in the org while the plugin is, so the install writes no org rows
    await host.markInstalled(orgId, actor, installId, plan, done, ctx, opts);
    return installId;
  } catch (e) {
    const failure = e instanceof InstallFailure ? e : undefined;
    throw new InstallFailure(
      failure ? failure.step : step,
      failure ? failure.cause : e,
      failure ? failure.dependency : [],
      true,
    );
  }
}

export async function createInstallRowIn(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  plan: InstallPlan,
  opts: InstallActorOpts,
  ctx: ExecuteCtx,
): Promise<string | null> {
  const { itemId, version } = plan;
  const t = host.db;
  await lockOrgForActions(host.orgLock, orgId, actor, ctx.actions);
  // The scope sync decided outside this lock: a person's switch-off or a scope change committed
  // since then wins (nothing written, converged)
  if (
    ctx.via === "scope" &&
    ctx.approvedBy === undefined &&
    !(await wantedByScope(t, orgId, itemId))
  ) {
    throw new ScopeNoLongerWanted(orgId, itemId);
  }
  if (ctx.approvedBy !== undefined) {
    // A dependency disabled (or removed) since it was planned
    const own = await t
      .selectFrom("catalog_items")
      .select(["disabled", "deleted_at"])
      .where("id", "=", itemId)
      .forShare()
      .executeTakeFirst();
    if (!own || own.deleted_at !== null) {
      throw unresolved(plan.name, plan.version, "it was removed from the platform catalog");
    }
    if (own.disabled) throw dependencyDisabled(plan.name);
  }
  await assertItemInstallable(t, orgId, itemId, ctx.approvedBy ?? itemId);
  if (ctx.switchOn === true && ctx.parent === undefined) {
    await host.scopeWriter.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, true, actor, opts);
  }
  if (!appliesOrgEffects(plan)) {
    if (ctx.parent === undefined) {
      await resolveRequestsByInstall(t, host.hints, orgId, itemId, actor, opts);
      if (ctx.switchOn === true) {
        await audit(t, {
          actorAccountId: actor,
          ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
          orgId,
          action: "catalog.scope_changed",
          target: itemId,
          detail: { enabled: true, ...opts.auditDetail },
        });
      }
    }
    return null;
  }
  const existing = await t
    .selectFrom("plugin_installs")
    .select(["id", "version"])
    .where("org_id", "=", orgId)
    .where("item_id", "=", itemId)
    .executeTakeFirst();
  if (existing?.version != null) throw alreadyInstalled();
  const installId = existing?.id ?? randomUUID();
  await t
    .insertInto("plugin_installs")
    .values({
      id: installId,
      org_id: orgId,
      item_id: itemId,
      version,
      status: "on",
      installed_by: actor,
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "item_id"]).doUpdateSet({
        version,
        status: "on",
        error: null,
        installed_by: actor,
      }),
    )
    .execute();
  return installId;
}

/** The install `installed` and its `plugin.org_installed` audit, under the org row lock. */
export async function markInstalledIn(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  installId: string,
  plan: InstallPlan,
  done: Component[],
  ctx: { parent?: string; via?: "scope" },
  opts: InstallActorOpts,
): Promise<void> {
  const { itemId, version } = plan;
  const t = host.db;
  await host.orgLock.lock(orgId);
  // The platform version current at commit (one per deployment): a platform update that
  // committed while this install ran moved the row already, or did not see it yet
  const updated = await t
    .updateTable("plugin_installs")
    .set((eb) => ({
      status: "on",
      version: eb.fn.coalesce(
        eb
          .selectFrom("catalog_items as i")
          .select("i.platform_synced_version")
          .where("i.id", "=", itemId),
        eb.ref("plugin_installs.version"),
      ),
    }))
    .where("id", "=", installId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  // The install row was already cleaned up as stale: do not audit plugin.org_installed, roll
  // back
  if (updated.numUpdatedRows === 0n) {
    throw new ApiError(
      "plugin.install_not_found",
      "The install record was cleaned up as stale while the install was running",
    );
  }
  await resolveRequestsByInstall(t, host.hints, orgId, itemId, actor, opts);
  // The org's choice of connector templates is written with the install too: the chosen ones on,
  // the ones left out off (they stay available on the connectors page)
  for (const sw of ctx.via === "scope" ? [] : plan.templateSwitches) {
    await host.scopeWriter.setOrgSwitch(
      { kind: "connector_template", id: sw.componentId },
      orgId,
      sw.to,
      actor,
    );
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "component.org_switched",
      target: sw.componentId,
      detail: {
        kind: "connector_template",
        name: sw.name,
        plugin: sw.plugin,
        from: sw.from,
        to: sw.to,
        viaInstall: installId,
        ...opts.auditDetail,
      },
    });
  }
  // The org's template connectors it never had, after the commit (ruling R27): an extension
  // this install enabled may provide the connector kind of another plugin's template, and it
  // loads on the replica only after the commit
  await oweTemplateConnectors(host.outbox, t, orgId);
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "plugin.org_installed",
    target: installId,
    detail: {
      itemId,
      name: plan.name,
      version,
      components: done,
      ...(ctx.parent !== undefined && { dependencyOf: ctx.parent }),
      ...(ctx.via !== undefined && { via: ctx.via }),
      ...opts.auditDetail,
    },
  });
}

/** The org's plugin installs (failed ones included), newest first; `installId` picks one. */
export async function listInstalls(
  host: PluginInstallHost,
  orgId: string,
  installId?: string,
): Promise<PluginInstallView[]> {
  let q = host.db
    .selectFrom("plugin_installs as a")
    .innerJoin("catalog_items as i", "i.id", "a.item_id")
    .select([
      "a.id",
      "a.item_id",
      "i.name",
      "a.version",
      "a.status",
      "a.installed_by",
      "a.installed_at",
      "a.error",
    ])
    .where("a.org_id", "=", orgId);
  if (installId !== undefined) q = q.where("a.id", "=", installId);
  const rows = await q.orderBy("a.installed_at", "desc").orderBy("a.id").execute();
  if (rows.length === 0) return [];
  const comps = await host.db
    .selectFrom("plugin_install_components")
    .select(["install_id", "kind", "ref", "created", "skill_version", "dropped"])
    .where(
      "install_id",
      "in",
      rows.map((r) => r.id),
    )
    .execute();
  return rows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    name: r.name,
    version: r.version,
    status: r.status,
    installedBy: r.installed_by,
    installedAt: r.installed_at.toISOString(),
    error: r.error,
    components: comps
      .filter((c) => c.install_id === r.id)
      .map((c) => ({
        kind: c.kind,
        ref: c.ref,
        created: c.created,
        skillVersion: c.skill_version,
        dropped: c.dropped,
      })),
    upgradeAvailable: null,
    deploymentPending: false,
  }));
}
