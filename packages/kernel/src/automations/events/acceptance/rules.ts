import { sql } from "kysely";
import type { AcceptanceMode } from "../../../db/kernel-schema.js";
import { ApiError } from "../../../errors.js";
import { audit } from "../../../identity/audit.js";
import { authorizeAcceptance } from "../../computer-policy.js";
import { readAutomationSettings } from "../../effective-settings.js";
import { eventSourceUnavailable } from "../../errors.js";
import type { AutomationCaller } from "../../service/types.js";
import { directedSources } from "./shared.js";
import type { AcceptanceHost, AcceptanceRulesView } from "./types.js";

function acceptanceModeRank(mode: AcceptanceMode): number {
  switch (mode) {
    case "off":
      return 0;
    case "confirm":
      return 1;
    case "auto":
      return 2;
  }
}

/**
 * The caller's rules (`GET automations/acceptance`): each trigger source that serves the org
 * (not switched off) and declares a directed type, with the caller's rule or null, and the org's
 * default. A source whose `events()` fails or times out is left out.
 */
export async function getAcceptanceRules(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
): Promise<AcceptanceRulesView> {
  const db = host.db;
  const settings = await readAutomationSettings(db, host.config, orgId);
  const sources = await directedSources(host, orgId, settings);
  const stored = await db
    .selectFrom("automation_acceptance")
    .select(["source", "mode"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .execute();
  const mine = new Map(stored.map((r) => [r.source, r.mode]));
  const names = await host.displayNames.many(sources.map((s) => s.source));
  return {
    items: sources.map((s) => ({
      source: s.source,
      name: names.get(s.source) ?? { zh: s.source, en: s.source },
      mode: mine.get(s.source) ?? null,
    })),
    directedDefault: settings.directedDefault,
  };
}

/**
 * Sets the caller's rules (`PUT automations/acceptance`): each `{ source, mode }` stores the
 * rule, `mode: null` removes it (the org default applies again). A rule for a source that is not
 * a serving source with directed types is `automation.event_source_unavailable`; removing one is
 * always allowed. Returns {@link getAcceptanceRules}.
 */
export async function setAcceptanceRules(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  rules: readonly { source: string; mode: AcceptanceMode | null }[],
  caller: AutomationCaller,
  actorTokenId?: string,
): Promise<AcceptanceRulesView> {
  const settings = await readAutomationSettings(host.db, host.config, orgId);
  const setting = rules.filter((r) => r.mode !== null);
  if (setting.length > 0) {
    const known = new Set((await directedSources(host, orgId, settings)).map((s) => s.source));
    const unknown = setting.find((r) => !known.has(r.source));
    if (unknown !== undefined) {
      throw eventSourceUnavailable(
        `${unknown.source} cannot assign work in this organization. Ask an org admin to check whether it is enabled and declares directed events, or a super admin to check for a platform pause.`,
      );
    }
  }
  await host.writeRules(orgId, accountId, rules, caller, actorTokenId);
  return getAcceptanceRules(host, orgId, accountId);
}

/** Transactional write of acceptance rules under the org lock. */
export async function writeAcceptanceRulesIn(
  host: AcceptanceHost,
  orgId: string,
  accountId: string,
  rules: readonly { source: string; mode: AcceptanceMode | null }[],
  caller: AutomationCaller,
  actorTokenId?: string,
): Promise<void> {
  const db = host.db;
  // Serialize even the first override with other writers and org default changes.
  await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  await authorizeAcceptance(db, orgId, caller, rules);
  if (actorTokenId !== undefined) {
    const { directedDefault } = await readAutomationSettings(db, host.config, orgId);
    const stored = await db
      .selectFrom("automation_acceptance")
      .select(["source", "mode"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .execute();
    const current = new Map(stored.map((r) => [r.source, r.mode]));
    for (const { source, mode } of rules) {
      const next = mode ?? directedDefault;
      if (acceptanceModeRank(next) > acceptanceModeRank(current.get(source) ?? directedDefault)) {
        throw new ApiError("auth.session_required", "Use a web session to widen acceptance rules");
      }
      current.set(source, next);
    }
  }
  for (const r of rules) {
    if (r.mode === null) {
      await db
        .deleteFrom("automation_acceptance")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .where("source", "=", r.source)
        .execute();
    } else {
      await db
        .insertInto("automation_acceptance")
        .values({ org_id: orgId, account_id: accountId, source: r.source, mode: r.mode })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "account_id", "source"])
            .doUpdateSet({ mode: r.mode as AcceptanceMode, updated_at: sql<Date>`now()` }),
        )
        .execute();
    }
  }
  await audit(db, {
    actorAccountId: accountId,
    orgId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    action: "automation.acceptance_changed",
    detail: { rules: rules.map((r) => ({ source: r.source, mode: r.mode })) },
  });
}
