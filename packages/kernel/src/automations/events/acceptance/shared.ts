import { randomUUID } from "node:crypto";
import type { RunLifecycleDeclineReason, TriggerSource } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { AcceptanceMode } from "../../../db/kernel-schema.js";
import { ApiError } from "../../../errors.js";
import { oweOfferDeclinedIn } from "../../../extensions/run-lifecycle-owe.js";
import { audit } from "../../../identity/audit.js";
import { roleAtLeast } from "../../../orgs/roles.js";
import type { EffectiveAutomationSettings } from "../../effective-settings.js";
import { withDeadline } from "../deadline.js";
import type { EventRow } from "../deliver.js";
import { ACCEPTANCE_PROMPT, type AcceptanceHost, type DirectedSource } from "./types.js";

/**
 * Tells the event's source plugin that directed work was not run (`run.lifecycle`
 * `offer_declined`), owed in the caller's transaction; nothing when the plugin does not
 * subscribe in the org.
 */
export function oweDeclined(
  host: AcceptanceHost,
  ev: EventRow,
  audience: { accountId: string; agentId: string },
  reason: RunLifecycleDeclineReason,
): Promise<void> {
  return oweOfferDeclinedIn(host.db, host.outbox, {
    orgId: ev.org_id,
    plugin: ev.plugin,
    eventId: ev.id,
    dedupeKey: ev.dedupe_key,
    accountId: audience.accountId,
    agentId: audience.agentId,
    subject: ev.subject,
    reason,
  });
}

/**
 * Why the audience cannot receive work, or null: an active member (member role or above) of the
 * org who may use the agent.
 */
export async function audienceProblem(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  agentId: string,
): Promise<string | null> {
  const member = await host.db
    .selectFrom("memberships")
    .innerJoin("accounts", "accounts.id", "memberships.account_id")
    .select("memberships.role")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.account_id", "=", accountId)
    .where("accounts.status", "=", "active")
    .executeTakeFirst();
  if (member === undefined || !roleAtLeast(member.role, "member"))
    return "the person is not an active member who may use automations";
  try {
    await host.agents.get(orgId, agentId, accountId);
  } catch (err) {
    if (err instanceof ApiError) return "the person may not use the agent";
    throw err;
  }
  return null;
}

/** The person's rule for `source`, else the org's default. */
export async function modeFor(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  source: string,
  settings: EffectiveAutomationSettings,
): Promise<AcceptanceMode> {
  const row = await host.db
    .selectFrom("automation_acceptance")
    .select("mode")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("source", "=", source)
    .executeTakeFirst();
  return row?.mode ?? settings.directedDefault;
}

/**
 * The live acceptance automation of (org, person, source, agent), made when missing; an existing
 * one gains directed types its source declares since. The caller runs it in a transaction; the
 * partial unique index makes two concurrent first events make one.
 */
export async function ensureAutomation(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  agentId: string,
  source: string,
  types: string[],
): Promise<string> {
  const db = host.db;
  const find = () =>
    db
      .selectFrom("automations")
      .select(["id", "trigger"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("agent_id", "=", agentId)
      .where("origin", "=", "acceptance")
      .where("deleted_at", "is", null)
      .where(sql<boolean>`trigger->>'source' = ${source}`)
      .forUpdate()
      .executeTakeFirst();
  const found = await find();
  if (found !== undefined) {
    const t = found.trigger;
    const have = t.kind === "event" ? t.types : [];
    if (types.some((x) => !have.includes(x))) {
      await db
        .updateTable("automations")
        .set({
          trigger: JSON.stringify({
            kind: "event",
            source,
            types: [...new Set([...have, ...types])].sort(),
            filter: [],
          }),
          updated_at: sql<Date>`now()`,
        })
        .where("org_id", "=", orgId)
        .where("id", "=", found.id)
        .execute();
    }
    return found.id;
  }
  const [sourceNames, agent] = await Promise.all([
    host.displayNames.many([source]),
    host.agents.get(orgId, agentId, accountId),
  ]);
  const sourceName = sourceNames.get(source)?.en ?? source;
  const name = `${sourceName} · ${agent.definition.name}`.slice(0, 200);
  const id = randomUUID();
  const inserted = await db
    .insertInto("automations")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      agent_id: agentId,
      name,
      prompt: ACCEPTANCE_PROMPT,
      trigger: JSON.stringify({ kind: "event", source, types, filter: [] }),
      mode: "subject",
      conversation_id: null,
      chat: null,
      model: null,
      effort: null,
      device_id: null,
      unattended_ask: "wait",
      origin: "acceptance",
      principal: JSON.stringify({ kind: "member", accountId }),
      status: "active",
      next_run_at: null,
      jitter_seconds: 0,
      expires_at: null,
    })
    // only the acceptance index can conflict (the id is new): another event made it first
    .onConflict((oc) => oc.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (inserted === undefined) {
    const winner = await find();
    if (winner === undefined) throw new Error("acceptance automation insert conflicted");
    return winner.id;
  }
  await audit(db, {
    orgId,
    action: "automation.created",
    target: id,
    detail: { name, agentId, mode: "subject", origin: "acceptance", source, grants: [] },
  });
  return id;
}

export async function agentName(
  host: AcceptanceHost,
  orgId: string,
  agentId: string,
): Promise<string> {
  const row = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select(sql<string | null>`agent_versions.definition->>'name'`.as("name"))
    .where("agents.org_id", "=", orgId)
    .where("agents.id", "=", agentId)
    .executeTakeFirst();
  return row?.name ?? "";
}

export async function settleEvent(
  host: AcceptanceHost,
  orgId: string,
  eventId: string,
  state: "dispatched" | "undelivered",
): Promise<boolean> {
  const result = await host.db
    .updateTable("trigger_events")
    .set({ state })
    .where("org_id", "=", orgId)
    .where("id", "=", eventId)
    .where("state", "=", "pending")
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/** Eligible trigger sources allowed by both scopes that declare a directed type. */
export async function directedSources(
  host: AcceptanceHost,
  orgId: string,
  settings: EffectiveAutomationSettings,
): Promise<DirectedSource[]> {
  const { providers } = await host.points.providersFor<TriggerSource>(orgId, "trigger-source");
  const ms = host.config.get().tools.timeoutMs;
  const out = await Promise.all(
    providers
      .filter((p) => !settings.eventSourcesOff.includes(p.extension))
      .map(async (p) => {
        if (!(await host.availability.platformAllows("trigger-source", p.extension))) {
          return null;
        }
        try {
          const declared = await withDeadline(p.extension, "events()", ms, () => p.impl.events());
          return declared.some((d) => d.directed)
            ? { source: p.extension, declared, impl: p.impl, config: p.config }
            : null;
        } catch (err) {
          host.log.warn("trigger source events() failed; left out of the acceptance rules", {
            orgId,
            plugin: p.extension,
            err,
          });
          return null;
        }
      }),
  );
  return out.filter((s) => s !== null).sort((a, b) => (a.source < b.source ? -1 : 1));
}
