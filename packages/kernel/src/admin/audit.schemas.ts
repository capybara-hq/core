import { z } from "zod";
import { bigserialAsOf, PageQueryFields } from "../infra/paging/paged-read.js";
import type { RouteSchemas } from "../platform/route-schemas.js";

/** `orgId` of the platform routes: read that org's log instead of the platform's. */
const OrgIdField = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe("Read this org's events instead of the platform's.");

/**
 * The filters of an audit log (table pagination spec §3), combined with AND. `from` / `to` are a
 * half-open time range (`from <= at < to`).
 */
const AuditFilterFields = {
  from: z.iso
    .datetime({ offset: true })
    .optional()
    .describe("Only events at or after this time (ISO 8601)."),
  to: z.iso
    .datetime({ offset: true })
    .optional()
    .describe("Only events before this time (ISO 8601)."),
  actor: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9_.:-]+$/, "actor must be an account id, system or token:<token id>")
    .optional()
    .describe(
      "Only events by this actor: an account id, system (the kernel itself: no account and no token), or token:<token id> (done with that access token).",
    ),
  action: z
    .string()
    .regex(/^[a-z][a-z0-9_.]{0,63}$/, "action must be an action name or its prefix (a-z 0-9 _ .)")
    .optional()
    .describe("Only actions starting with this, e.g. connector. or org.member.added."),
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Only events whose target is exactly this id, or whose target's name contains it (case-insensitive): accounts, orgs, plugins, extensions, connectors, agents, agent templates, automations, devices, skills, channels, eval sets, service tokens, marketplaces.",
    ),
};

/** A page of an audit log: page numbers on a snapshot of event ids (spec §2.3), and the filters. */
const AuditPageQuery = z.object({
  ...PageQueryFields,
  asOf: bigserialAsOf("an event id"),
  ...AuditFilterFields,
});

/** `GET /api/v1/admin/audit`: the platform's events, or with `orgId` that org's. */
export const AuditListQuery = AuditPageQuery.extend({ orgId: OrgIdField });

/** `GET /api/v1/orgs/:orgId/audit`: the org's own events (org admins). */
export const OrgAuditListQuery = AuditPageQuery;

/** `GET /api/v1/admin/audit/actors`: who acted in the platform's log, or with `orgId` an org's. */
export const AuditActorsQuery = z.object({ orgId: OrgIdField });

/** `GET /api/v1/orgs/:orgId/audit/actors`: who acted in the org's log. */
export const OrgAuditActorsQuery = z.object({});

export const AUDIT_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/audit", query: AuditListQuery },
  { route: "GET /api/v1/orgs/:orgId/audit", query: OrgAuditListQuery },
  { route: "GET /api/v1/admin/audit/actors", query: AuditActorsQuery },
  { route: "GET /api/v1/orgs/:orgId/audit/actors", query: OrgAuditActorsQuery },
];
