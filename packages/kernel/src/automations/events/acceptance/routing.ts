import { randomUUID } from "node:crypto";
import { InboxError } from "@capybara-hq/plugin-sdk";
import type { AcceptanceMode } from "../../../db/kernel-schema.js";
import { publishAccountInbox } from "../../../invalidation/audiences.js";
import { pluginDisplayNames } from "../../../tools/display-names.js";
import { deliverEvent, type EventRow } from "../deliver.js";
import { isSelfTriggered } from "../guards.js";
import {
  agentName,
  audienceProblem,
  ensureAutomation,
  modeFor,
  oweDeclined,
  settleEvent,
} from "./shared.js";
import {
  type AcceptanceHost,
  directedTypes,
  OFFER_TTL_SECONDS,
  type RouteContext,
  type RouteOutcome,
} from "./types.js";

/**
 * Routes the pending directed event `ev` (the dispatcher's guards for depth, the source and its
 * declarations already passed). The event ends `dispatched` (fired, offered, off or
 * self-triggered) or `undelivered`.
 */
export async function routeEvent(
  host: AcceptanceHost,
  ev: EventRow,
  ctx: RouteContext,
): Promise<RouteOutcome> {
  const audience = ev.audience;
  if (audience === null) throw new Error(`trigger event ${ev.id} is not directed`);
  const orgId = ev.org_id;
  const log = { orgId, eventId: ev.id, plugin: ev.plugin, type: ev.type };
  const refuse = (why: string): Promise<RouteOutcome> => {
    host.log.info(`directed trigger event undelivered: ${why}`, log);
    return host.refuseIn(ev, audience);
  };
  if (!ctx.decl.directed) return refuse("its type is not declared directed");
  if (!ctx.settings.enabled) return refuse("automations are off in the org");
  const problem = await audienceProblem(host, orgId, audience.accountId, audience.agentId);
  if (problem !== null) return refuse(problem);
  if (isSelfTriggered(audience, ctx.cause)) {
    host.log.info("directed trigger event caused by its own audience agent; nothing runs", log);
    await settleEvent(host, orgId, ev.id, "dispatched");
    return "skipped";
  }
  const seen = await ctx.visible([audience.accountId]);
  if (seen === undefined) return refuse("the source gave no answer on who may see the subject");
  if (!seen.includes(audience.accountId)) return refuse("the source does not show the subject");
  const mode = await modeFor(host, orgId, audience.accountId, ev.plugin, ctx.settings);
  return host.routeIn(ev, mode, ctx);
}

/** Settle a routing refusal and owe its notice in the caller's transaction. */
export async function refuseEventIn(
  host: AcceptanceHost,
  ev: EventRow,
  audience: NonNullable<EventRow["audience"]>,
): Promise<RouteOutcome> {
  if (!(await settleEvent(host, ev.org_id, ev.id, "undelivered"))) return "skipped";
  await oweDeclined(host, ev, audience, "undelivered");
  return "undelivered";
}

/** {@link routeEvent}'s writes, in one transaction under the event row's lock. */
export async function routeEventIn(
  host: AcceptanceHost,
  ev: EventRow,
  mode: AcceptanceMode,
  ctx: RouteContext,
): Promise<RouteOutcome> {
  const db = host.db;
  const orgId = ev.org_id;
  const audience = ev.audience as { accountId: string; agentId: string };
  const held = await db
    .selectFrom("trigger_events")
    .select("state")
    .where("org_id", "=", orgId)
    .where("id", "=", ev.id)
    .forUpdate()
    .executeTakeFirst();
  // another dispatch of the event settled it first
  if (held?.state !== "pending") return "skipped";
  if (mode === "off") {
    await oweDeclined(host, ev, audience, "off");
    host.log.info("directed trigger event: the person's acceptance rule is off", {
      orgId,
      eventId: ev.id,
      plugin: ev.plugin,
    });
    await settleEvent(host, orgId, ev.id, "dispatched");
    return "off";
  }
  if (mode === "confirm") {
    await createOffer(host, ev, audience);
    await settleEvent(host, orgId, ev.id, "dispatched");
    return "offered";
  }
  const automationId = await ensureAutomation(
    host,
    orgId,
    audience.accountId,
    audience.agentId,
    ev.plugin,
    directedTypes(ctx.declared),
  );
  const added = await deliverEvent({ db, outbox: host.outbox, log: host.log }, ev, [automationId], {
    decl: ctx.decl,
    cause: ctx.cause,
    coalesceSeconds: ctx.settings.coalesceSeconds,
    coalesceSecondsCap: ctx.settings.coalesceSecondsCap,
  });
  await settleEvent(host, orgId, ev.id, "dispatched");
  if (added === 0) {
    // the event row is held and the cause checked: only a paused or ended automation takes none
    await oweDeclined(host, ev, audience, "paused");
    host.log.info("directed trigger event: the person's acceptance automation is paused", {
      orgId,
      eventId: ev.id,
      automationId,
    });
    return "paused";
  }
  return "fired";
}

/** Posts the work offer for `ev` and its inbox item (one offer per event). */
async function createOffer(
  host: AcceptanceHost,
  ev: EventRow,
  audience: { accountId: string; agentId: string },
): Promise<void> {
  const db = host.db;
  const orgId = ev.org_id;
  const id = randomUUID();
  const row = await db
    .insertInto("automation_offers")
    .values({
      id,
      org_id: orgId,
      account_id: audience.accountId,
      event_id: ev.id,
      source: ev.plugin,
      agent_id: audience.agentId,
    })
    .onConflict((oc) => oc.column("event_id").doNothing())
    .returning("id")
    .executeTakeFirst();
  if (row === undefined) return;
  // the offer lists in its person's inbox
  publishAccountInbox(host.hints, [audience.accountId]);
  const [names, resolvedAgentName] = await Promise.all([
    pluginDisplayNames(db, [ev.plugin]),
    agentName(host, orgId, audience.agentId),
  ]);
  const sourceName = names.get(ev.plugin)?.en ?? ev.plugin;
  try {
    const { itemId } = await host.inbox.post(
      { kind: "kernel" },
      {
        orgId,
        accountId: audience.accountId,
        kind: "automation_offer",
        title: ev.subject.title.slice(0, 200) || ev.type,
        body: `${sourceName} offers this work to ${resolvedAgentName || "your agent"}. Accept to let the agent work on it as you, or decline.`,
        link: "/inbox",
        dedupeKey: `automation-offer-${id}`,
        expiresInSeconds: OFFER_TTL_SECONDS,
      },
    );
    await db
      .updateTable("automation_offers")
      .set({ inbox_item_id: itemId })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
  } catch (err) {
    if (!(err instanceof InboxError)) throw err;
    // the offer still lists in the inbox; only its push item is missing
    host.log.warn("work offer inbox item not posted", { orgId, offerId: id, err });
  }
}
