import { InboxError, type TriggerEventDeclaration } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { TriggerSourceWithDeadline } from "../../../extensions/isolated/codecs/trigger-source.js";
import { audit } from "../../../identity/audit.js";
import { publishAccountInbox } from "../../../invalidation/audiences.js";
import { pluginDisplayNames } from "../../../tools/display-names.js";
import {
  type EffectiveAutomationSettings,
  readAutomationSettings,
} from "../../effective-settings.js";
import { withDeadline } from "../deadline.js";
import { deliverEvent, type EventRow } from "../deliver.js";
import {
  agentName,
  audienceProblem,
  directedSources,
  ensureAutomation,
  oweDeclined,
} from "./shared.js";
import {
  type AcceptanceHost,
  type AutomationOfferView,
  directedTypes,
  inAppLink,
  OFFER_TTL_SECONDS,
  OFFERS_LIST_MAX,
  offerClosed,
  offerNotFound,
  offerUnavailable,
  UUID_RE,
  webLink,
} from "./types.js";

/**
 * The caller's open, unexpired offers, newest first (the inbox's `automation_offer` entries).
 */
export async function listOpenOffers(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
): Promise<AutomationOfferView[]> {
  const db = host.db;
  const rows = await db
    .selectFrom("automation_offers as o")
    .innerJoin("trigger_events as e", "e.id", "o.event_id")
    .select([
      "o.id",
      "o.source",
      "o.agent_id",
      "o.inbox_item_id",
      "o.created_at",
      "e.type",
      "e.subject",
      "e.summary",
    ])
    .where("o.org_id", "=", orgId)
    .where("o.account_id", "=", accountId)
    .where("o.state", "=", "open")
    .where("o.created_at", ">", sql<Date>`now() - make_interval(secs => ${OFFER_TTL_SECONDS})`)
    .orderBy("o.created_at", "desc")
    .orderBy("o.id")
    .limit(OFFERS_LIST_MAX)
    .execute();
  if (rows.length === 0) return [];
  const names = await pluginDisplayNames(
    db,
    rows.map((r) => r.source),
  );
  const agentNames = new Map<string, string>();
  for (const id of new Set(rows.map((r) => r.agent_id)))
    agentNames.set(id, await agentName(host, orgId, id));
  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    sourceName: names.get(r.source) ?? { zh: r.source, en: r.source },
    agent: { id: r.agent_id, name: agentNames.get(r.agent_id) ?? "" },
    eventType: r.type,
    subject: r.subject,
    summary: r.summary,
    inboxItemId: r.inbox_item_id,
    createdAt: r.created_at.toISOString(),
    expiresAt: new Date(r.created_at.getTime() + OFFER_TTL_SECONDS * 1000).toISOString(),
  }));
}

/**
 * The person accepts their own open offer (`POST automations/offers/:id/accept`): the guards of
 * routing are checked again (`automation.offer_unavailable` when one fails: the source no longer
 * serves the org or shows the subject, the agent cannot be used, automations are off, or the
 * acceptance automation is paused), then the acceptance automation is made or reused and the event
 * delivered to it, and the offer is `accepted`. Another person's offer or an unknown id is
 * `automation.offer_not_found`; one decided or expired is `automation.offer_closed`.
 */
export async function acceptOffer(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
): Promise<{ automationId: string }> {
  const { offer, ev } = await loadOpenOffer(host, orgId, accountId, offerId);
  const db = host.db;
  const settings = await readAutomationSettings(db, host.config, orgId);
  if (!settings.enabled) throw offerUnavailable("Automations are turned off in this organization");
  const problem = await audienceProblem(host, orgId, accountId, offer.agent_id);
  if (problem !== null) throw offerUnavailable(`This work cannot be accepted: ${problem}`);
  const source = (await directedSources(host, orgId, settings)).find(
    (s) => s.source === offer.source,
  );
  const decl = source?.declared.find((d) => d.type === ev.type && d.directed);
  if (source === undefined || decl === undefined) {
    throw offerUnavailable(
      `${offer.source} no longer assigns this work in this organization (it is off, or no longer declares the event)`,
    );
  }
  const ms = host.config.get().tools.timeoutMs;
  let seen: string[];
  try {
    seen = await withDeadline(offer.source, "visible()", ms, (deadline) =>
      (source.impl as TriggerSourceWithDeadline).visible(
        {
          orgId,
          accountIds: [accountId],
          subject: ev.subject,
          config: source.config,
        },
        deadline,
      ),
    );
  } catch (err) {
    // a source that times out or fails cannot confirm the person still sees the item
    host.log.warn("trigger source visible() failed while accepting an offer", {
      orgId,
      offerId,
      plugin: offer.source,
      err,
    });
    throw offerUnavailable(
      `${offer.source} did not confirm that you can still see this item; try again later`,
    );
  }
  if (!seen.includes(accountId))
    throw offerUnavailable(`${offer.source} no longer shows you this item`);
  return host.acceptIn(
    orgId,
    accountId,
    offerId,
    ev,
    decl,
    directedTypes(source.declared),
    settings,
  );
}

/** Transactional accept of an open offer. */
export async function acceptOfferIn(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
  ev: EventRow,
  decl: TriggerEventDeclaration,
  types: string[],
  settings: EffectiveAutomationSettings,
): Promise<{ automationId: string }> {
  const db = host.db;
  const offer = await lockOpenOffer(host, orgId, accountId, offerId);
  const automationId = await ensureAutomation(
    host,
    orgId,
    accountId,
    offer.agent_id,
    offer.source,
    types,
  );
  // the accepting person is the audience; no cause run check: accepting is their own act
  const added = await deliverEvent({ db, outbox: host.outbox, log: host.log }, ev, [automationId], {
    decl,
    cause: null,
    coalesceSeconds: settings.coalesceSeconds,
    coalesceSecondsCap: settings.coalesceSecondsCap,
  });
  if (added === 0) {
    throw offerUnavailable(
      "Your automation that accepts this work is paused or ended; resume it in your automations, then accept again",
    );
  }
  await db
    .updateTable("automation_offers")
    .set({ state: "accepted", automation_id: automationId, decided_at: sql<Date>`now()` })
    .where("org_id", "=", orgId)
    .where("id", "=", offerId)
    .execute();
  publishAccountInbox(host.hints, [accountId]);
  if (offer.inbox_item_id !== null) await host.inbox.close(orgId, offer.inbox_item_id);
  await audit(db, {
    actorAccountId: accountId,
    orgId,
    action: "automation.offer_accepted",
    target: offerId,
    detail: { source: offer.source, agentId: offer.agent_id, automationId, eventId: ev.id },
  });
  return { automationId };
}

/**
 * The person declines their own open offer (`POST automations/offers/:id/decline`): the offer is
 * `declined`, its inbox item resolved, and the person who caused the event (the event's
 * `cause_account_id`, else the trigger account of the run that caused it; nobody when neither,
 * or when it is the decliner) gets a kernel inbox item `automation_offer_declined`. Errors as
 * {@link acceptOffer}'s.
 */
export async function declineOffer(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
): Promise<void> {
  const { ev } = await loadOpenOffer(host, orgId, accountId, offerId);
  await host.declineIn(orgId, accountId, offerId, ev);
}

/** Transactional decline of an open offer. */
export async function declineOfferIn(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
  ev: EventRow,
): Promise<void> {
  const db = host.db;
  const offer = await lockOpenOffer(host, orgId, accountId, offerId);
  await db
    .updateTable("automation_offers")
    .set({ state: "declined", decided_at: sql<Date>`now()` })
    .where("org_id", "=", orgId)
    .where("id", "=", offerId)
    .execute();
  publishAccountInbox(host.hints, [accountId]);
  if (offer.inbox_item_id !== null) await host.inbox.close(orgId, offer.inbox_item_id);
  await audit(db, {
    actorAccountId: accountId,
    orgId,
    action: "automation.offer_declined",
    target: offerId,
    detail: { source: offer.source, agentId: offer.agent_id, eventId: ev.id },
  });
  await oweDeclined(host, ev, { accountId, agentId: offer.agent_id }, "declined");
  const causer = await causerOf(host, orgId, ev);
  if (causer === null || causer === accountId) return;
  const [person, resolvedAgentName] = await Promise.all([
    db.selectFrom("accounts").select("display_name").where("id", "=", accountId).executeTakeFirst(),
    agentName(host, orgId, offer.agent_id),
  ]);
  const link = inAppLink(ev.subject.url);
  // a subject outside the app (an absolute URL) is kept as a fact the web opens itself
  const subjectUrl = link === undefined ? webLink(ev.subject.url) : undefined;
  try {
    await host.inbox.post(
      { kind: "kernel" },
      {
        orgId,
        accountId: causer,
        kind: "automation_offer_declined",
        title: ev.subject.title.slice(0, 200) || ev.type,
        body: `${person?.display_name || "The person"} declined this work for ${resolvedAgentName || "their agent"}.`,
        ...(link !== undefined && { link }),
        dedupeKey: `automation-offer-declined-${offerId}`,
      },
      {
        detail: {
          declinedBy: { id: accountId, name: person?.display_name ?? "" },
          agent: { id: offer.agent_id, name: resolvedAgentName },
          ...(subjectUrl !== undefined && { subjectUrl }),
        },
      },
    );
  } catch (err) {
    if (!(err instanceof InboxError)) throw err;
    host.log.info("declined offer notice not posted", { orgId, offerId, err });
  }
}

/** Who caused `ev`: its cause account, else its cause run's trigger account, else null. */
async function causerOf(host: AcceptanceHost, orgId: string, ev: EventRow): Promise<string | null> {
  if (ev.cause_account_id !== null) return ev.cause_account_id;
  if (ev.cause_run_id === null) return null;
  const run = await host.db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .select("runs.trigger_account_id")
    .where("runs.id", "=", ev.cause_run_id)
    .where("conversations.org_id", "=", orgId)
    .executeTakeFirst();
  return run?.trigger_account_id ?? null;
}

/**
 * Marks the open offer `offerId` `expired` when it was made at or before `cutoff` (default: its
 * seven days ago, on the database's clock), resolves its inbox item and tells the event's source
 * plugin (`run.lifecycle` `offer_declined`, reason `expired`), all in one transaction; the trigger
 * event sweep calls it for every stale open offer, and {@link loadOpenOffer} for one it finds
 * stale. False when the offer was not open or not yet stale (nothing written).
 */
export async function expireOfferIn(
  host: AcceptanceHost,
  orgId: string,
  offerId: string,
  cutoff?: Date,
): Promise<boolean> {
  const db = host.db;
  const row = await db
    .updateTable("automation_offers")
    .set({ state: "expired", decided_at: sql<Date>`now()` })
    .where("org_id", "=", orgId)
    .where("id", "=", offerId)
    .where("state", "=", "open")
    .where(
      "created_at",
      "<=",
      cutoff ?? sql<Date>`now() - make_interval(secs => ${OFFER_TTL_SECONDS})`,
    )
    .returning(["event_id", "account_id", "agent_id", "inbox_item_id"])
    .executeTakeFirst();
  if (row === undefined) return false;
  publishAccountInbox(host.hints, [row.account_id]);
  if (row.inbox_item_id !== null) await host.inbox.close(orgId, row.inbox_item_id);
  const ev = await db
    .selectFrom("trigger_events")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", row.event_id)
    .executeTakeFirst();
  if (ev !== undefined)
    await oweDeclined(host, ev, { accountId: row.account_id, agentId: row.agent_id }, "expired");
  return true;
}

/**
 * The caller's offer `offerId` and its event, open and unexpired (see {@link acceptOffer}'s errors);
 * an offer past its life is marked `expired` ({@link AcceptanceHost.expireOffer}).
 */
async function loadOpenOffer(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
) {
  if (!UUID_RE.test(offerId)) throw offerNotFound();
  const db = host.db;
  const offer = await db
    .selectFrom("automation_offers")
    .selectAll()
    .select(
      sql<boolean>`created_at <= now() - make_interval(secs => ${OFFER_TTL_SECONDS})`.as("past"),
    )
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("id", "=", offerId)
    .executeTakeFirst();
  if (offer === undefined) throw offerNotFound();
  if (offer.state === "open" && offer.past) {
    await host.expireOffer(orgId, offerId);
    throw offerClosed();
  }
  if (offer.state !== "open") throw offerClosed();
  const ev = await db
    .selectFrom("trigger_events")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", offer.event_id)
    .executeTakeFirst();
  if (ev === undefined) throw offerClosed();
  return { offer, ev };
}

/** The caller's offer, locked, still open and unexpired; else `automation.offer_closed`. */
async function lockOpenOffer(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  offerId: string,
) {
  const row = await host.db
    .selectFrom("automation_offers")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("id", "=", offerId)
    .where("state", "=", "open")
    .where("created_at", ">", sql<Date>`now() - make_interval(secs => ${OFFER_TTL_SECONDS})`)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined) throw offerClosed();
  return row;
}
