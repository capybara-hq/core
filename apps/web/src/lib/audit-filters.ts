import { AUDIT_ACTION_KEYS, auditActionScope } from "./audit-actions";
import type { PagedArgs } from "./paged-url";

/**
 * The audit logs' filters as the address holds them (table pagination spec §3, §2.5): one string
 * each, "" for none. Pure (no hooks): the pages' server props, the route table and the views read
 * the same state.
 *
 * - `range`: the time filter. A preset (`24h`, `7d`, `30d`) is kept as its name, so a reload or a
 *   shared link means "the last 7 days from now": the read turns it into `from` when it runs (the
 *   cache key holds the name, so the server's prefetch and the browser agree). `custom` takes
 *   `from` / `to`; "" is all time.
 * - `from` / `to`: the custom range's ends, ISO instants (the local midnights of the days the
 *   person picked, `to` exclusive: the midnight after the last day); used only with `custom`.
 * - `actor`: an account id, `system` or `token:<token id>`.
 * - `action`: an action name or a group's prefix (`plugin.`).
 * - `q`: the Target search (a target id, or a part of its name).
 */
export type AuditFilters = {
  range: string;
  from: string;
  to: string;
  actor: string;
  action: string;
  q: string;
};

/** The platform log adds the org whose events are read ("" is the platform's own). */
export type PlatformAuditFilters = AuditFilters & { orgId: string };

export const AUDIT_BLANK: AuditFilters = {
  range: "",
  from: "",
  to: "",
  actor: "",
  action: "",
  q: "",
};

export const PLATFORM_AUDIT_BLANK: PlatformAuditFilters = { ...AUDIT_BLANK, orgId: "" };

/** The time presets and how far back each reaches. */
export const AUDIT_RANGE_HOURS: Readonly<Record<string, number>> = {
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
};

/** The time choices in the order the select lists them ("" is all time). */
export const AUDIT_RANGES = ["24h", "7d", "30d", "", "custom"] as const;

// The kernel's rules for the values (audit.schemas.ts); a value from a hand-edited address that
// breaks one is left out of the read instead of failing it.
const ACTOR = /^[A-Za-z0-9_.:-]{1,120}$/;
const ACTION = /^[a-z][a-z0-9_.]{0,63}$/;
const AS_OF = /^[0-9]{1,19}$/;

/** `v` as an ISO instant, or undefined when it is not a time. */
const instant = (v: string): string | undefined => {
  if (v === "") return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};

/**
 * The query string of an audit page's read (`page` and `size` always, so it is never empty):
 * the snapshot, the filters, a preset time turned into `from` against `now` (the read's time).
 */
export function auditSearchOf(
  args: PagedArgs<AuditFilters & { orgId?: string }>,
  now: number,
): string {
  const s = new URLSearchParams();
  s.set("page", String(args.page));
  s.set("size", String(args.size));
  if (args.asOf !== undefined && AS_OF.test(args.asOf)) s.set("asOf", args.asOf);
  const f = args.filters;
  const hours = Object.hasOwn(AUDIT_RANGE_HOURS, f.range) ? AUDIT_RANGE_HOURS[f.range] : undefined;
  if (hours !== undefined) {
    s.set("from", new Date(now - hours * 3_600_000).toISOString());
  } else if (f.range === "custom") {
    const from = instant(f.from);
    const to = instant(f.to);
    if (from !== undefined) s.set("from", from);
    if (to !== undefined) s.set("to", to);
  }
  if (ACTOR.test(f.actor)) s.set("actor", f.actor);
  if (ACTION.test(f.action)) s.set("action", f.action);
  const q = f.q.trim().slice(0, 200);
  if (q !== "") s.set("q", q);
  if (f.orgId !== undefined && f.orgId !== "") s.set("orgId", f.orgId);
  return s.toString();
}

/** How many filters are set, the Target search aside (the compact Filter button's count). */
export const auditFilterCount = (f: AuditFilters & { orgId?: string }): number =>
  [f.range, f.actor, f.action, f.orgId ?? ""].filter((v) => v !== "").length;

/** The area of an action: its first segment (`org.member.added` → `org`). */
export const auditAreaOf = (action: string): string => action.split(".")[0] ?? action;

/**
 * The labelled actions of one log grouped by area, in the order `AUDIT_ACTION_KEYS` lists them:
 * each area with its prefix (`<area>.`, the whole-group filter) and its actions with their message
 * keys. `log` keeps the actions written to that log (the platform's, or an org's: an action
 * written to both is in both); an area with none of them is left out.
 */
export function auditActionAreas(log: "platform" | "org"): {
  area: string;
  prefix: string;
  actions: { action: string; key: string }[];
}[] {
  const areas = new Map<string, { action: string; key: string }[]>();
  for (const [action, key] of Object.entries(AUDIT_ACTION_KEYS)) {
    const scope = auditActionScope(action);
    if (scope !== "both" && scope !== log) continue;
    const area = auditAreaOf(action);
    const list = areas.get(area) ?? [];
    list.push({ action, key });
    areas.set(area, list);
  }
  return [...areas].map(([area, actions]) => ({ area, prefix: `${area}.`, actions }));
}
