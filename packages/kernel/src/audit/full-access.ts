import { sql } from "kysely";
import type { BrowserKillExposure } from "../client/kill-exposure.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  alwaysOnExtensions,
  enabledExtensionsByOrg,
  isExtensionEnabled,
} from "../extensions/enabled.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";

/**
 * Full-access audit in the affected orgs (extension permission model spec, "Revocation, audit and
 * people"; plan task 1.4c). Full access entrusts code with a realm's privileges that org scope
 * cannot confine, so every org it reaches sees its full-access events in its own audit log:
 *
 * | Action | When it is a full-access event | Affected orgs |
 * | --- | --- | --- |
 * | `extension.revision_granted` | the grant confers a full-access realm | the grant's |
 * | `extension.full_access_continued` | always | the grant's |
 * | `extension.grant_revoked` | the revoked grant had a full-access realm | the grant's |
 * | `extension.full_access_retired` | always | the grant's |
 * | `extension.browser_killed` | always (emitted by plan task 1.5b) | the grant's |
 * | `extension.browser_kill_exposure` | the worker records the exposure | the report's |
 * | `extension.browser_kill_contained` | an admin acts on the report | the report's |
 * | `extension.permission_keys_restored` | a restored key is a realm's full access | the grant's |
 * | `extension.full_access_enabled` | an org enables an optional plugin whose revision has full access | that org |
 *
 * "The grant's" orgs are its named orgs for a named approval scope, otherwise the orgs where the
 * plugin is on when the event is written. This is per plugin, not per revision: an org running
 * another revision of the plugin also sees it, and a revocation written after the plugin was
 * switched off everywhere reaches no org (none runs it any more; the deployment audit keeps it). The event is written once with no org (the deployment
 * audit, the admin console's log) and copied into each affected org in the same transaction, so an
 * org's log reads only its own rows (RLS and the org filter) and never sees another org's events.
 *
 * An org's copy carries an allowlisted detail only ({@link orgDetail}): the revision, realms,
 * forcing and withdrawn permission keys, the grant state and a link to the deployment event. Never
 * a secret value, session material, payload, free-text reason, review hash or publisher identity.
 *
 * The enablement event ({@link auditFullAccessEnabled}) is written in that org and in the deployment
 * audit when an org turns on an optional plugin whose installed revision has a live grant with a
 * full-access realm: the org's extension switch from off to on, or an org install of its catalog
 * item (derived from `plugin.org_installed`; a platform scope change installing it says `platform`).
 * Enablement adds no confirmation; this is the disclosure the spec asks for.
 */

/** The audit event the kernel writes (`identity/audit.ts`). */
export interface AuditEventInput {
  actorAccountId?: string | null;
  actorTokenId?: string;
  orgId?: string;
  action: string;
  target?: string;
  detail?: Record<string, unknown>;
}

export const FULL_ACCESS_ENABLED_ACTION = "extension.full_access_enabled";
/** Plan task 1.5b's browser kill switch (a scoped, revision-bound event); its audit action. */
export const BROWSER_KILLED_ACTION = "extension.browser_killed";
export const BROWSER_KILL_EXPOSURE_ACTION = "extension.browser_kill_exposure";
export const BROWSER_KILL_CONTAINED_ACTION = "extension.browser_kill_contained";

/** The revision event actions surfaced in the affected orgs, and when each is a full-access one. */
const REVISION_EVENTS: Readonly<Record<string, (detail: Record<string, unknown>) => boolean>> = {
  "extension.revision_granted": (d) => hasRealms(d.realms),
  "extension.full_access_continued": () => true,
  "extension.grant_revoked": (d) => hasRealms(d.realms),
  "extension.full_access_retired": () => true,
  [BROWSER_KILLED_ACTION]: () => true,
  // the operator restored revoked keys of a bootstrap revision: full access when a realm's key is
  // among them (`realms` lists the restored realms only)
  "extension.permission_keys_restored": (d) => hasRealms(d.realms),
};

/** Every action an org's log can receive from this registry (the web labels them for both logs). */
export const FULL_ACCESS_ORG_ACTIONS: readonly string[] = [
  ...Object.keys(REVISION_EVENTS),
  FULL_ACCESS_ENABLED_ACTION,
  BROWSER_KILL_CONTAINED_ACTION,
  BROWSER_KILL_EXPOSURE_ACTION,
];

const hasRealms = (realms: unknown): boolean =>
  typeof realms === "object" &&
  realms !== null &&
  !Array.isArray(realms) &&
  Object.values(realms).some((keys) => Array.isArray(keys) && keys.length > 0);

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** The realms object, keeping only known realms with string forcing keys. */
function realmsOf(value: unknown): Record<string, string[]> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, string[]> = {};
  for (const realm of ["server", "browser", "device"]) {
    const keys = (value as Record<string, unknown>)[realm];
    if (isStrings(keys)) out[realm] = keys;
  }
  return out;
}

function revisionOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["plugin", "version", "sha512"])
    if (typeof v[key] === "string") out[key] = v[key];
  if (typeof v.generation === "number") out.generation = v.generation;
  return Object.keys(out).length > 0 ? out : undefined;
}

const STRING_FIELDS = [
  "plugin",
  "version",
  "sha512",
  "state",
  "previousState",
  "realm",
  "forcingKey",
] as const;
const STRING_LIST_FIELDS = ["keys", "fullAccess", "remaining", "restored"] as const;

/**
 * An org's copy of a full-access event: an allowlist of the revision, realms, permission keys and
 * grant state, plus the deployment event it copies. Anything else in the deployment detail (a
 * reason typed by the admin, hashes, publisher identity, any value) stays out.
 */
export function orgDetail(
  detail: Record<string, unknown>,
  deploymentEventId: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { via: "platform", deploymentEventId };
  for (const key of STRING_FIELDS) if (typeof detail[key] === "string") out[key] = detail[key];
  for (const key of STRING_LIST_FIELDS) if (isStrings(detail[key])) out[key] = detail[key];
  if (typeof detail.generation === "number") out.generation = detail.generation;
  if (typeof detail.suspectedCompromise === "boolean") {
    out.suspectedCompromise = detail.suspectedCompromise;
  }
  if (typeof detail.realmRetired === "boolean") out.realmRetired = detail.realmRetired;
  const realms = realmsOf(detail.realms);
  if (realms) out.realms = realms;
  const continuedFrom = revisionOf(detail.continuedFrom);
  if (continuedFrom) out.continuedFrom = continuedFrom;
  return out;
}

// Tool execution, dispatch and policy denials (including title and suggestion jobs)
// share this write boundary. Resolve the reserved marker in the INSERT itself so a
// normal Bot keeps its audit identity without an extra round trip per tool call.
function auditDetail({ orgId, detail }: AuditEventInput) {
  const json = JSON.stringify(detail ?? {});
  const agentId = detail?.agentId;
  if (orgId === undefined || typeof agentId !== "string") return json;
  return sql<string>`${json}::jsonb - CASE WHEN EXISTS(
    SELECT 1 FROM capybara.agents WHERE org_id=${orgId} AND id=${agentId} AND is_direct
  ) THEN ARRAY['agentId','agentVersion'] ELSE ARRAY[]::text[] END`;
}

/**
 * Inserts one audit row as given (no fan-out); returns its id. A deployment row (no org) is written
 * in the platform scope. An org's row is written in the caller's scope (`caller`: every event an
 * `audit()` call writes, so RLS still refuses a caller writing into another org), except the
 * kernel's own copies of a deployment event (`copy`): each is computed by this registry from a
 * deployment-level source event and written in its target org's own scope, so `rls_admits` admits
 * it for exactly that org whatever scope the source event was raised in.
 */
async function insertRow(
  db: KernelSchemaDb,
  e: AuditEventInput,
  write: "caller" | "copy",
): Promise<string> {
  const query = db
    .insertInto("audit_events")
    .values({
      actor_account_id: e.actorAccountId ?? null,
      actor_token_id: e.actorTokenId ?? null,
      org_id: e.orgId ?? null,
      action: e.action,
      target: e.target ?? null,
      detail: auditDetail(e),
    })
    .returning("id");
  const orgId = e.orgId;
  let row: { id: number | string };
  if (orgId === undefined) {
    // org-filter: deployment-wide audit events have no org and may originate inside an org call.
    row = await asPlatform("Record an audit event without an org", () =>
      query.executeTakeFirstOrThrow(),
    );
  } else if (write === "copy") {
    row = await withOrgScope(orgId, () => query.executeTakeFirstOrThrow());
  } else {
    row = await query.executeTakeFirstOrThrow();
  }
  return String(row.id);
}

/**
 * Writes one audit event and, for a full-access event, its copies in the affected orgs (or, for an
 * org's enablement of a full-access plugin, the derived enablement event), all through `db` so
 * they commit or roll back with the write they record.
 */
export async function writeAuditEvent(db: KernelSchemaDb, e: AuditEventInput): Promise<string> {
  const id = await insertRow(db, e, "caller");
  const detail = e.detail ?? {};
  const surfaced = REVISION_EVENTS[e.action];
  if (surfaced && e.orgId === undefined && surfaced(detail)) {
    await copyToAffectedOrgs(db, e, detail, id);
    return id;
  }
  if (e.orgId !== undefined) await deriveEnablement(db, e, detail);
  return id;
}

/** Uses the reach captured before the kill changed the grant. */
export async function auditBrowserKilled(
  db: KernelSchemaDb,
  e: Omit<AuditEventInput, "orgId" | "action">,
  affectedOrgIds: string[],
): Promise<void> {
  const event = { ...e, action: BROWSER_KILLED_ACTION };
  const deploymentEventId = await insertRow(db, event, "caller");
  await copyToAffectedOrgs(db, event, event.detail ?? {}, deploymentEventId, affectedOrgIds);
}

/** Scope a deployment kill's people and shares to the receiving org. */
export async function scopedBrowserKillIds(
  db: KernelSchemaDb,
  orgId: string,
  accountIds: string[],
  shares: { id: string; orgId: string }[],
) {
  const members = accountIds.length
    ? await withOrgScope(orgId, () =>
        db
          .selectFrom("memberships")
          .select("account_id")
          .where("org_id", "=", orgId)
          .where(sql<boolean>`account_id = ANY(${accountIds}::text[])`)
          .orderBy("account_id")
          .execute(),
      )
    : [];
  return {
    accountIds: members.map(({ account_id }) => account_id),
    shareIds: shares.filter((share) => share.orgId === orgId).map(({ id }) => id),
  };
}

/** The report and these copies commit together. Only the deployment audit gets global counts. */
export async function auditBrowserKillExposure(
  db: KernelSchemaDb,
  plugin: string,
  reportId: string,
  report: BrowserKillExposure,
): Promise<void> {
  const event = { action: BROWSER_KILL_EXPOSURE_ACTION, target: plugin };
  const deploymentEventId = await insertRow(
    db,
    {
      ...event,
      detail: {
        reportId,
        accountCount: report.people.length,
        tokenCount: report.tokens.length,
        appSessionCount: report.appSessions.length,
        shareCount: report.shares.length,
        auditEventCount: report.auditEvents.length,
      },
    },
    "caller",
  );
  const people = report.people.map(({ accountId }) => accountId);
  for (const orgId of new Set([
    ...report.affectedOrgIds,
    ...report.shares.map(({ orgId }) => orgId),
  ])) {
    const { accountIds, shareIds } = await scopedBrowserKillIds(db, orgId, people, report.shares);
    await insertRow(
      db,
      {
        ...event,
        orgId,
        detail: {
          via: "platform",
          deploymentEventId,
          accountIds,
          accountCount: accountIds.length,
          shareIds,
          shareCount: shareIds.length,
        },
      },
      "copy",
    );
  }
}

/**
 * Records containment in the same transaction as the revocations. Each org receives only people
 * who are still its members and shares revoked in that org.
 */
export async function auditBrowserKillContainment(
  db: KernelSchemaDb,
  e: {
    actor: string;
    plugin: string;
    reportId: string;
    affectedOrgIds: string[];
    accountIds: string[];
    tokenIds: string[];
    shares: { id: string; orgId: string }[];
    revokedSessions: number;
    embedNotBefore: boolean;
  },
): Promise<void> {
  const event = {
    actorAccountId: e.actor,
    action: BROWSER_KILL_CONTAINED_ACTION,
    target: e.plugin,
  };
  const deploymentEventId = await insertRow(
    db,
    {
      ...event,
      detail: {
        reportId: e.reportId,
        accountIds: e.accountIds,
        tokenIds: e.tokenIds,
        shareIds: e.shares.map(({ id }) => id),
        revokedSessions: e.revokedSessions,
        embedNotBefore: e.embedNotBefore,
      },
    },
    "caller",
  );
  for (const orgId of new Set([...e.affectedOrgIds, ...e.shares.map((share) => share.orgId)])) {
    const { accountIds, shareIds } = await scopedBrowserKillIds(db, orgId, e.accountIds, e.shares);
    await insertRow(
      db,
      {
        ...event,
        orgId,
        detail: {
          via: "platform",
          deploymentEventId,
          accountIds,
          accountCount: accountIds.length,
          shareIds,
          shareCount: shareIds.length,
          embedNotBefore: e.embedNotBefore && accountIds.length > 0,
        },
      },
      "copy",
    );
  }
}

/** The deployment event's copies in every org it affects. */
async function copyToAffectedOrgs(
  db: KernelSchemaDb,
  e: AuditEventInput,
  detail: Record<string, unknown>,
  deploymentEventId: string,
  affectedOrgIds?: string[],
): Promise<void> {
  const plugin = typeof detail.plugin === "string" ? detail.plugin : e.target;
  if (plugin === undefined) return;
  const orgs = affectedOrgIds ?? (await affectedOrgs(db, plugin, detail));
  if (orgs.length === 0) return;
  const copy = orgDetail(detail, deploymentEventId);
  // one insert per org, each in that org's own scope: a copy is admitted for exactly its org
  for (const orgId of orgs) {
    await insertRow(
      db,
      {
        actorAccountId: e.actorAccountId ?? null,
        ...(e.actorTokenId !== undefined && { actorTokenId: e.actorTokenId }),
        orgId,
        action: e.action,
        target: e.target ?? plugin,
        detail: copy,
      },
      "copy",
    );
  }
}

/**
 * The orgs a revision event affects: the named orgs of its grant's named approval scope, otherwise
 * the live orgs where the plugin is on now. A detail without the grant's generation falls back to
 * the plugin's orgs.
 */
export async function affectedOrgs(
  db: KernelSchemaDb,
  plugin: string,
  detail: Record<string, unknown>,
): Promise<string[]> {
  // org-filter: deployment-wide: which orgs a platform grant reaches spans orgs.
  return asPlatform("Find the orgs a full-access audit event affects", async () => {
    const { version, sha512, generation } = detail;
    if (
      typeof version === "string" &&
      typeof sha512 === "string" &&
      typeof generation === "number"
    ) {
      const grant = await db
        .selectFrom("extension_revision_grants")
        .select("approval_scope")
        .where("plugin", "=", plugin)
        .where("version", "=", version)
        .where("sha512", "=", sha512)
        .where("generation", "=", generation)
        .executeTakeFirst();
      if (grant?.approval_scope === "named") {
        const named = await db
          .selectFrom("extension_revision_grant_orgs as g")
          .innerJoin("orgs as o", "o.id", "g.org_id")
          .select("g.org_id")
          .where("g.plugin", "=", plugin)
          .where("g.version", "=", version)
          .where("g.sha512", "=", sha512)
          .where("g.generation", "=", generation)
          .where("o.deleted_at", "is", null)
          .orderBy("g.org_id")
          .execute();
        return named.map((row) => row.org_id);
      }
    }
    const enabled = await db
      .selectFrom(enabledExtensionsByOrg(db, [plugin]).as("en"))
      .select("en.org_id")
      .orderBy("en.org_id")
      .execute();
    return enabled.map((row) => row.org_id);
  });
}

/** The extensions of an org install's catalog item that are on in the org after the install. */
async function enabledByInstall(
  db: KernelSchemaDb,
  orgId: string,
  detail: Record<string, unknown>,
): Promise<string[]> {
  if (typeof detail.itemId !== "string") return [];
  const itemId = detail.itemId;
  // org-filter: deployment-wide: the extensions of a catalog item are deployment rows.
  const rows = await asPlatform("Read the extensions of an installed catalog item", () =>
    db
      .selectFrom(extensionSourcesQuery(db).as("source"))
      .select("source.plugin")
      .where("source.item_id", "=", itemId)
      .execute(),
  );
  const out: string[] = [];
  for (const plugin of new Set(rows.map((row) => row.plugin))) {
    // an extension the org switched off stays off through an install: nothing was enabled
    if (await isExtensionEnabled(db, orgId, plugin)) out.push(plugin);
  }
  return out;
}

/** An org install: the full-access disclosure of each extension it turned on. */
async function deriveEnablement(
  db: KernelSchemaDb,
  e: AuditEventInput,
  detail: Record<string, unknown>,
): Promise<void> {
  const orgId = e.orgId;
  if (orgId === undefined || e.action !== "plugin.org_installed") return;
  // a platform scope change installs into every org it reaches: a platform action, not the org's
  const via = detail.via === "scope" ? "platform" : "org";
  for (const plugin of await enabledByInstall(db, orgId, detail)) {
    await auditFullAccessEnabled(db, {
      orgId,
      plugin,
      via,
      actorAccountId: e.actorAccountId ?? null,
      ...(e.actorTokenId !== undefined && { actorTokenId: e.actorTokenId }),
    });
  }
}

/**
 * The full-access disclosure of an optional plugin turned on in an org: an org install of its
 * catalog item (derived from `plugin.org_installed`), the org's extension switch turned from off to
 * on (`OrgExtensionConfigs.put`), or a platform scope change installing it (`via: "platform"`).
 * Written in that org and in the deployment audit when the plugin's installed revision has a live
 * grant with a full-access realm; nothing otherwise, nor for a required plugin (on everywhere).
 */
export async function auditFullAccessEnabled(
  db: KernelSchemaDb,
  e: {
    orgId: string;
    plugin: string;
    via: "org" | "platform";
    actorAccountId: string | null;
    actorTokenId?: string;
  },
): Promise<void> {
  const { orgId, plugin } = e;
  // org-filter: deployment-wide: an install's revision and its grant are deployment rows.
  const grant = await asPlatform("Read the full access of an installed revision", () =>
    db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .innerJoin("extension_revision_grants as g", (join) =>
        join
          .onRef("g.plugin", "=", "i.name")
          .onRef("g.version", "=", "i.version")
          .onRef("g.sha512", "=", "p.sha512"),
      )
      .select(["i.version", "p.sha512", "g.generation", "g.realms", "i.required"])
      .where("i.name", "=", plugin)
      .where("g.state", "in", ["approved", "partially_revoked"])
      .orderBy("g.generation", "desc")
      .executeTakeFirst(),
  );
  if (!grant || grant.required || grant.sha512 === null || !hasRealms(grant.realms)) return;
  // an always-on plugin (required, or a builtin platform plugin) is on everywhere: no org enables it
  // org-filter: deployment-wide: the always-on set is deployment state.
  const alwaysOn = await asPlatform("Read the always-on extensions", () => alwaysOnExtensions(db));
  if (alwaysOn.has(plugin)) return;
  const revision = {
    plugin,
    version: grant.version,
    sha512: grant.sha512,
    generation: grant.generation,
    realms: realmsOf(grant.realms) ?? {},
  };
  const actor = {
    actorAccountId: e.actorAccountId,
    ...(e.actorTokenId !== undefined && { actorTokenId: e.actorTokenId }),
  };
  const deploymentId = await insertRow(
    db,
    {
      ...actor,
      action: FULL_ACCESS_ENABLED_ACTION,
      target: plugin,
      detail: { ...revision, orgId, via: e.via },
    },
    "caller",
  );
  await insertRow(
    db,
    {
      ...actor,
      orgId,
      action: FULL_ACCESS_ENABLED_ACTION,
      target: plugin,
      // `via: "org"` for the org's own action; a copy of a platform action says `platform`
      detail: { ...orgDetail(revision, deploymentId), via: e.via },
    },
    "copy",
  );
}
