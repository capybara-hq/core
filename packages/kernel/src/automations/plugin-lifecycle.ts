import { sql } from "kysely";
import { orgUsable } from "../catalog/org-intent.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { pauseTaskIn } from "./pause.js";
import { nextTick } from "./schedule-math.js";
import type { AutomationTrigger } from "./types.js";

/**
 * Plugin automations follow their plugin's catalog lifecycle (spec 2026-12-18 §4.5), in the
 * caller's transaction. Plain functions like {@link pauseTaskIn}, so the catalog writers need no
 * service of the automations domain.
 */

type Outbox = Pick<OutboxService, "add">;

/**
 * After a platform update moved plugin `plugin` to a version serving `templates`: an automation
 * whose template is gone is paused (`template_removed`); one whose template hash differs is marked
 * `template_update = 'available'` and changes nothing else (its owner applies or dismisses it).
 */
// org-filter: a platform update applies to every org the plugin's automations live in
export async function onTemplatesUpgraded(
  t: KernelSchemaDb,
  outbox: Outbox,
  plugin: string,
  templates: readonly { name: string; hash: string }[],
): Promise<void> {
  const rows = await t
    .selectFrom("automations")
    .select(["id", "status", "pause_reason", "template_ref", "template_update"])
    .where("origin", "=", "plugin")
    .where("deleted_at", "is", null)
    .where(sql<string>`template_ref->>'plugin'`, "=", plugin)
    .execute();
  const byName = new Map(templates.map((x) => [x.name, x.hash]));
  for (const r of rows) {
    const ref = r.template_ref;
    if (ref === null) continue;
    const hash = byName.get(ref.name);
    if (hash === undefined) {
      // one paused because its plugin was off takes the new reason, so the plugin's return does
      // not resume an automation whose template is gone
      if (r.status === "paused" && r.pause_reason === "plugin_off") {
        await t
          .updateTable("automations")
          .set({ pause_reason: "template_removed", updated_at: sql`now()` })
          .where("id", "=", r.id)
          .execute();
      } else await pauseTaskIn(t, outbox, r.id, "template_removed", null);
      continue;
    }
    const update = hash === ref.hash ? null : "available";
    if (update === r.template_update) continue;
    await t
      .updateTable("automations")
      .set({ template_update: update, updated_at: sql`now()` })
      .where("id", "=", r.id)
      .execute();
  }
}

/**
 * After a write that may change where plugins are usable (a deployment disable, an org switch, a
 * scope or sharing change, a delisting, an uninstall in `orgId`): every plugin automation (in
 * `orgId` when given) is re-derived from its plugin's usability now, so a plugin that is usable only
 * through another one's dependency follows that one. Those whose plugin is no longer usable are
 * paused (`plugin_off`); those paused `plugin_off` whose plugin is usable again resume (paused that
 * way they were active, by definition). `forceOffItem` (an uninstall) counts that item as off
 * whatever its usability. Others' pauses are never touched.
 */
export async function syncPluginAutomations(
  t: KernelSchemaDb,
  outbox: Outbox,
  opts: { orgId?: string; forceOffItem?: string } = {},
): Promise<void> {
  let q = t
    .selectFrom("automations as a")
    .leftJoin("catalog_items as c", (j) =>
      j.on(sql<boolean>`c.name = a.template_ref->>'plugin'`).on("c.deleted_at", "is", null),
    )
    .select((eb) => [
      "a.id",
      "a.org_id",
      "a.status",
      "a.pause_reason",
      "a.trigger",
      "a.jitter_seconds",
      "c.id as item_id",
      orgUsable(t, eb.ref("a.org_id"), eb.ref("c.id")).as("usable"),
    ])
    .where("a.origin", "=", "plugin")
    .where("a.deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("a.status", "=", "active"),
        eb.and([eb("a.status", "=", "paused"), eb("a.pause_reason", "=", "plugin_off")]),
      ]),
    );
  if (opts.orgId !== undefined) q = q.where("a.org_id", "=", opts.orgId);
  const rows = await q.execute();
  for (const r of rows) {
    const usable = r.item_id !== null && r.usable === true && r.item_id !== opts.forceOffItem;
    if (!usable && r.status === "active") {
      await pauseTaskIn(t, outbox, r.id, "plugin_off", null);
    } else if (usable && r.status === "paused" && r.pause_reason === "plugin_off") {
      await resumeIn(t, r.id, r.org_id, r.trigger as AutomationTrigger, r.jitter_seconds);
    }
  }
}

async function resumeIn(
  t: KernelSchemaDb,
  id: string,
  orgId: string,
  trigger: AutomationTrigger,
  jitterSeconds: number,
): Promise<void> {
  const tick = trigger.kind === "event" ? null : nextTick(trigger, new Date());
  await t
    .updateTable("automations")
    .set({
      status: "active",
      pause_reason: null,
      paused_by: null,
      consecutive_failures: 0,
      next_run_at: tick === null ? null : new Date(tick.getTime() + jitterSeconds * 1000),
      updated_at: sql`now()`,
    })
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .where("pause_reason", "=", "plugin_off")
    .execute();
  await audit(t, {
    actorAccountId: null,
    orgId,
    action: "automation.resumed",
    target: id,
    detail: { reason: "plugin_on" },
  });
}

/** Whether plugin `plugin` (its live catalog item) is usable in org `orgId` now. */
export async function pluginUsableIn(
  t: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<boolean> {
  const row = await t
    .selectFrom("catalog_items as c")
    .select((eb) => [orgUsable(t, orgId, eb.ref("c.id")).as("usable")])
    .where("c.name", "=", plugin)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  return row?.usable === true;
}
