import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { AgentDefinition } from "../../agents/definition.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { roleAtLeast } from "../../orgs/roles.js";
import { loadComponents } from "../component-state.js";
import { resolveSubjects } from "../enable-requests.js";
import {
  decodeModelId,
  type EnableTarget,
  readEnableDetail,
  targetKey,
} from "../enable-targets.js";
import { DEPLOYMENT_KINDS } from "../request-hints.js";
import { itemsSeenBy } from "../scope-state.js";
import {
  compareDecidedViews,
  DECIDED_STATUSES,
  decidedForRequester,
  NIL_UUID,
  NOT_FOUND_CODES,
  ORG_KINDS,
  personalize,
  requestNotFound,
  toView,
  UUID_RE,
} from "./helpers.js";
import type { RequestsHost } from "./host.js";
import {
  CATALOG_REQUESTS_LIST_MAX,
  type CatalogRequestKind,
  type CatalogRequestStatus,
  type CatalogRequestView,
  type EnableName,
  type RequestRow,
} from "./types.js";

/** Super admin's request list (`access` / `import`; `status` defaults to `pending`), newest first. */
export async function listDeploymentRequests(
  host: RequestsHost,
  q: { status?: CatalogRequestStatus },
): Promise<CatalogRequestView[]> {
  const rows = await host
    .baseQuery()
    .where("r.kind", "in", [...DEPLOYMENT_KINDS])
    .where("r.status", "=", q.status ?? "pending")
    .where("o.deleted_at", "is", null)
    .orderBy("r.created_at", "desc")
    .orderBy("r.id")
    .limit(CATALOG_REQUESTS_LIST_MAX)
    .execute();
  return host.toViews(rows);
}

/** Count of pending requests awaiting super admin action (admin overview). */
export async function countPendingDeploymentRequests(host: RequestsHost): Promise<number> {
  const r = await host.db
    .selectFrom("catalog_requests as r")
    .innerJoin("orgs as o", "o.id", "r.org_id")
    .select(sql<string>`count(*)`.as("n"))
    .where("r.kind", "in", [...DEPLOYMENT_KINDS])
    .where("r.status", "=", "pending")
    .where("o.deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

function isVisibleToOrgAdmin(
  r: RequestRow,
  seen: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): boolean {
  if (r.kind === "connector_setup") {
    return r.agent_id !== null && r.agent_deleted_at === null;
  }
  if (r.kind === "enable") {
    return !hidden.has(r.id) && (r.item_id === null || seen.has(r.item_id));
  }
  return r.item_id !== null && seen.has(r.item_id);
}

/**
 * The inbox: when the account is an org admin of the org (the role read live), the members'
 * pending `enable` requests and the pending `connector_setup` requests, newest first; else none.
 */
export async function listOrgAdminRequests(
  host: RequestsHost,
  orgId: string,
  accountId: string,
): Promise<CatalogRequestView[]> {
  const m = await host.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  if (!m || !roleAtLeast(m.role, "admin")) return [];
  const rows = await host
    .baseQuery()
    .where("r.org_id", "=", orgId)
    .where("r.kind", "in", [...ORG_KINDS])
    .where("r.status", "=", "pending")
    .orderBy("r.created_at", "desc")
    .orderBy("r.id")
    .limit(CATALOG_REQUESTS_LIST_MAX)
    .execute();
  // A request on an item the org can no longer see (its scope hid it since) is left out, so
  // nothing reveals the item's name to the org; a setup request of a deleted agent too
  const ids = [...new Set(rows.flatMap((r) => (r.item_id !== null ? [r.item_id] : [])))];
  const seen = await itemsSeenBy(host.db, orgId, ids);
  // an enable request whose subject or target the org can no longer see is left out too
  const hidden = await host.hiddenEnable(rows);
  return host.toViews(
    rows.filter((r) => isVisibleToOrgAdmin(r, seen, hidden)),
    hidden,
  );
}

/** The inbox: the account's decided requests in the org it has not dismissed, newest first. */
export async function listDecidedRequesterRequests(
  host: RequestsHost,
  orgId: string,
  accountId: string,
): Promise<CatalogRequestView[]> {
  // the requester's own (the partial requester index: status among the decided ones), then the
  // enable requests the account follows, as that follower reads them ({@link personalize})
  const [own, followed] = await Promise.all([
    host
      .baseQuery()
      .where("r.org_id", "=", orgId)
      .where("r.requested_by", "=", accountId)
      .where("r.status", "in", DECIDED_STATUSES)
      .where(decidedForRequester("r.status", "r.detail"))
      .where("r.dismissed_at", "is", null)
      .orderBy("r.decided_at", "desc")
      .orderBy("r.id")
      .limit(CATALOG_REQUESTS_LIST_MAX)
      .execute(),
    host
      .baseQuery()
      .where("r.org_id", "=", orgId)
      .where("r.kind", "=", "enable")
      .where("r.status", "in", DECIDED_STATUSES)
      .where(decidedForRequester("r.status", "r.detail"))
      .where(
        sql<boolean>`r.detail -> 'followers' @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::text))`,
      )
      .where(sql<boolean>`NOT coalesce(r.detail -> 'dismissedBy', '[]'::jsonb) ? ${accountId}`)
      .orderBy("r.decided_at", "desc")
      .orderBy("r.id")
      .limit(CATALOG_REQUESTS_LIST_MAX)
      .execute(),
  ]);
  const rows = [...own, ...followed];
  const views = (await host.toViews(rows)).map((v, i) =>
    personalize(v, accountId, rows[i]?.detail),
  );
  return views.sort(compareDecidedViews).slice(0, CATALOG_REQUESTS_LIST_MAX);
}

/**
 * The account's own requests in the org, pending and decided (dismissed ones too), newest first;
 * cancelled ones are left out (the Platform tool's `requests.list-mine`).
 */
export async function listRequesterRequests(
  host: RequestsHost,
  orgId: string,
  accountId: string,
): Promise<CatalogRequestView[]> {
  const rows = await host
    .baseQuery()
    .where("r.org_id", "=", orgId)
    .where("r.requested_by", "=", accountId)
    .where("r.status", "in", ["pending", "approved", "rejected"])
    .orderBy("r.created_at", "desc")
    .orderBy("r.id")
    .limit(CATALOG_REQUESTS_LIST_MAX)
    .execute();
  return host.toViews(rows);
}

export async function viewRequest(host: RequestsHost, id: string): Promise<CatalogRequestView> {
  const row = await host.baseQuery().where("r.id", "=", id).executeTakeFirst();
  if (!row) throw requestNotFound();
  return (await host.toViews([row]))[0] as CatalogRequestView;
}

/** One request as `viewer` reads it ({@link personalize}). */
export async function viewRequestFor(
  host: RequestsHost,
  id: string,
  viewer: string,
): Promise<CatalogRequestView> {
  const row = await host.baseQuery().where("r.id", "=", id).executeTakeFirst();
  if (!row) throw requestNotFound();
  const [view] = await host.toViews([row]);
  return personalize(view as CatalogRequestView, viewer, row.detail);
}

/** The views of `rows`, with the display names of the connector templates setup requests name. */
export async function hydrateRequestViews(
  host: RequestsHost,
  rows: RequestRow[],
  hidden?: ReadonlySet<string>,
): Promise<CatalogRequestView[]> {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "connector_setup") continue;
    const def = r.agent_definition as Pick<AgentDefinition, "pendingConnectors"> | null;
    for (const c of def?.pendingConnectors ?? []) {
      if ("template" in c.source && UUID_RE.test(c.source.template)) ids.add(c.source.template);
    }
  }
  const names = new Map<string, LocalizedName | null>();
  if (ids.size > 0) {
    const found = await host.db
      .selectFrom("platform_connector_templates")
      .select(["id", "file"])
      .where("id", "in", [...ids])
      .execute();
    for (const t of found) {
      const dn = (t.file as { displayName?: LocalizedName } | null)?.displayName;
      names.set(t.id, dn ?? null);
    }
  }
  const enableNames = await host.enableNames(rows, hidden);
  return rows.map((r) => toView(r, names, enableNames));
}

/**
 * The ids of `rows`' enable requests whose subject or target their org can no longer see (hidden
 * by scope, unshared, removed, or a model the platform disabled), resolved set-based per org.
 */
export async function findHiddenEnableRequests(
  host: RequestsHost,
  rows: readonly { id: string; org_id: string; kind: CatalogRequestKind; detail: unknown }[],
): Promise<Set<string>> {
  const out = new Set<string>();
  const byOrg = new Map<string, { id: string; things: EnableTarget[] }[]>();
  for (const r of rows) {
    if (r.kind !== "enable") continue;
    const d = readEnableDetail(r.detail);
    if (d === null) continue;
    const list = byOrg.get(r.org_id) ?? [];
    list.push({ id: r.id, things: [d.target, d.subject ?? d.target] });
    byOrg.set(r.org_id, list);
  }
  for (const [orgId, list] of byOrg) {
    const resolved = await withOrgScope(orgId, () =>
      resolveSubjects(
        host.db,
        orgId,
        list.flatMap((l) => l.things),
        true,
        { loaded: host.loadedExtensions() },
      ),
    );
    for (const l of list) {
      if (
        l.things.some((t) => {
          const r = resolved.get(targetKey(t));
          return r !== undefined && !r.ok && NOT_FOUND_CODES.has(r.error.code);
        })
      ) {
        out.add(l.id);
      }
    }
  }
  return out;
}

/** Collects immediate target names and groups database-backed target ids by kind. */
function collectEnableTargetIds(
  rows: readonly RequestRow[],
  out: Map<string, EnableName>,
): Map<EnableTarget["kind"], Set<string>> {
  const byKind = new Map<EnableTarget["kind"], Set<string>>();
  for (const r of rows) {
    if (r.kind !== "enable") continue;
    const d = readEnableDetail(r.detail);
    if (d === null) continue;
    const t = d.target;
    if (t.kind === "plugin") {
      if (r.name !== null) out.set(targetKey(t), { name: r.name, displayName: r.display_name });
    } else if (t.kind === "extension") {
      out.set(targetKey(t), { name: t.id, displayName: null });
    } else if (t.kind === "model") {
      out.set(targetKey(t), { name: decodeModelId(t.id)?.model ?? null, displayName: null });
    } else {
      const ids = byKind.get(t.kind) ?? new Set<string>();
      ids.add(t.id);
      byKind.set(t.kind, ids);
    }
  }
  return byKind;
}

/** Loads names of connectors and components for grouped enable targets. */
async function loadEnableTargetsByKind(
  db: KernelSchemaDb,
  rows: readonly RequestRow[],
  byKind: ReadonlyMap<EnableTarget["kind"], ReadonlySet<string>>,
  out: Map<string, EnableName>,
): Promise<void> {
  for (const [kind, ids] of byKind) {
    if (kind === "connector") {
      const orgIds = [...new Set(rows.map((r) => r.org_id))];
      const found = await db
        .selectFrom("connectors")
        .select(["id", "name"])
        .where("org_id", "in", orgIds)
        .where("id", "in", [...ids].filter((id) => UUID_RE.test(id)).concat([NIL_UUID]))
        .where("deleted_at", "is", null)
        .execute();
      for (const c of found) {
        out.set(targetKey({ kind, id: c.id }), { name: c.name, displayName: null });
      }
    } else if (kind === "skill" || kind === "agent_template" || kind === "connector_template") {
      for (const c of await loadComponents(db, kind, { ids: [...ids] })) {
        out.set(targetKey({ kind, id: c.id }), { name: c.name, displayName: c.displayName });
      }
    }
  }
}

/**
 * The names of the targets of `rows`' enable requests, by {@link targetKey}: a plugin's item
 * name and display name, a component's name (a connector template's display name), a
 * connector's name, an extension's name, a model's own name.
 */
export async function resolveEnableNames(
  host: RequestsHost,
  rows: RequestRow[],
  known?: ReadonlySet<string>,
): Promise<Map<string, EnableName>> {
  const out = new Map<string, EnableName>();
  // never the name of a subject or target the request's org can no longer see
  const hidden = known ?? (await host.hiddenEnable(rows));
  const visible = rows.filter((r) => !hidden.has(r.id));
  const byKind = collectEnableTargetIds(visible, out);
  await loadEnableTargetsByKind(host.db, visible, byKind, out);
  return out;
}
