import { sql } from "kysely";
import { directOwner } from "../agents/direct.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import { redactBrowserKillAccount } from "./browser-kill-reports.js";
import { orgCatalogDrift } from "./org-catalog.js";
import {
  childReferences,
  delegatedRules,
  lateRules,
  type OrgTable,
  rowRules,
} from "./org-rules.js";
import { reloginAccountResidual } from "./relogin.js";

type Result = { removed: number; blocked?: string };
const blocked = (reason: string): Result => ({ removed: 0, blocked: reason });
const id = "(SELECT account FROM subject)";
const org = "(SELECT id FROM subject)";
const orgScope = `org_id IS NOT DISTINCT FROM ${org}`;
const deployment = `${org} IS NULL`;
const match = (field: string) => `${field} = ${id}`;
const token = `SELECT id FROM capybara.api_tokens WHERE kind = 'personal' AND account_id = ${id}`;
// A typed selector can occur inside a nested object or array. A display name alone is ambiguous.
const auditFields = [
  "newOwner",
  "maintainer",
  "maintainerAccountId",
  "memberIds",
  "accountIds",
  "accountId",
  "account_id",
  "actorAccountId",
  "ownerAccountId",
  "recipientAccountId",
  "requestedBy",
  "decidedBy",
  "createdBy",
  "creator",
  "targetAccountId",
  "subjectAccountId",
  "memberAccountId",
];
const peopleFields = ["account", "actor", "owner", "member", "recipient", "declinedBy"];
function accountInJson(column: string) {
  const paths = [
    ...auditFields.map((key) => `$.**.${key} ? (@ == $subject)`),
    ...peopleFields.map((key) => `$.**.${key} ? (@.id.type() == "string" && @.id == $subject)`),
  ];
  return paths
    .map((path) => `jsonb_path_exists(${column},'${path}',jsonb_build_object('subject',${id}))`)
    .join(" OR ");
}
const auditDetail = accountInJson("detail");
const pairedIdentity = `jsonb_path_exists(detail,'$.** ? (@.source.type() == "string" && @.externalId.type() == "string" && @.source == $source && @.externalId == $external)',
    jsonb_build_object('source',ident.source,'external',ident.external_id))`;
const knownLogin = `ident.source='local' AND jsonb_path_exists(detail,'$.**.login ? (@ == $login)',
    jsonb_build_object('login',ident.external_id))`;
const knownEmail = `ident.email IS NOT NULL AND jsonb_path_exists(detail,'$.**.email ? (@ == $email)',
    jsonb_build_object('email',ident.email))`;
const relevantIdentities = `FROM capybara.identities ident WHERE ident.account_id=${id}
  AND (${pairedIdentity} OR (${knownLogin}) OR (${knownEmail}))`;
const identityDetail = `EXISTS (SELECT ${relevantIdentities}) OR EXISTS (
    SELECT FROM capybara.accounts a WHERE a.id = ${id} AND a.email IS NOT NULL AND
    jsonb_path_exists(detail,'$.**.email ? (@ == $email)',jsonb_build_object('email',a.email)))`;
const auditToken = `actor_token_id IN (${token})`;
const auditTarget = `target = ${id} OR target IN (${token})`;

interface Rule {
  table: OrgTable;
  predicate: string;
  update?: string | undefined;
  scope: string;
  order: string;
}
const orgTables = [...rowRules, ...delegatedRules, ...lateRules];
function rule(
  table: OrgTable,
  predicate: string,
  update?: string,
  scope?: string,
  order?: string,
): Rule {
  const mapped = orgTables.find((r) => r.table === table);
  return {
    table,
    predicate,
    update,
    scope:
      scope ??
      (mapped?.predicate === `org_id = ${org}` ? orgScope : mapped?.predicate) ??
      deployment,
    order: order ?? mapped?.order ?? "id",
  };
}
function clear(table: OrgTable, field: string, scope?: string, order?: string) {
  return rule(table, match(field), `${field} = NULL`, scope, order);
}
const rules: Rule[] = [
  rule(
    "secrets",
    `namespace = 'kernel' AND split_part(key, ':', 1) = 'credentials'
    AND split_part(key, ':', 2) = 'app' AND split_part(key, ':', 3) <> ''
    AND split_part(key, ':', 4) = 'user' AND split_part(key, ':', 5) = ${id}
    AND array_length(string_to_array(key, ':'), 1) = 5`,
  ),
  // A former owner's launch can remain on a reassigned conversation.
  rule(
    "conversations",
    match("local_title_candidate->>'accountId'"),
    "local_title_candidate = NULL",
  ),
  rule("account_initial_passwords", `${match("account_id")} OR ${match("recipient_account_id")}`),
  ...(["platform_sealed_inputs", "platform_sealed_reveals"] as const).map((t) =>
    rule(t, match("recipient_account_id")),
  ),
  ...(
    [
      "automation_acceptance",
      "automation_offers",
      "connector_tool_account_policies",
      "conversation_local_read_slots",
      "conversation_output_reads",
      "directory_exclusions",
      "device_defaults",
      "device_delegations",
      "device_local_launches",
      "inbox_items",
      "model_budget_member_usage",
      "sidebar_pins",
      "tool_grants",
      "agent_members",
    ] as const
  ).map((t) => rule(t, match("account_id"))),
  rule("push_registrations", match("account_id"), undefined, deployment, "id"),
  rule("push_preferences", match("account_id"), undefined, deployment, "account_id,category"),
  rule("sessions", match("account_id"), undefined, deployment, "id"),
  rule("client_build_loads", match("account_id"), undefined, deployment, "account_id,build"),
  rule("local_passwords", match("account_id"), undefined, deployment, "account_id"),
  clear("agent_versions", "created_by"),
  clear("automations", "paused_by"),
  rule("api_tokens", `kind = 'service' AND ${match("created_by")}`, "created_by = NULL"),
  clear("channel_connections", "created_by"),
  clear("connectors", "created_by"),
  clear("skills", "created_by"),
  clear("skill_versions", "created_by"),
  clear("orgs", "created_by", `id = ${org}`),
  clear("device_projects", "created_by"),
  clear("eval_cases", "added_by"),
  clear("eval_runs", "created_by"),
  clear("eval_sets", "created_by"),
  clear("file_shares", "revoked_by"),
  clear("directory_exclusions", "created_by"),
  clear("model_prices", "updated_by", deployment, "provider,model"),
  clear("marketplaces", "created_by", deployment, "id"),
  clear("extension_deployment_configs", "updated_by", deployment, "plugin"),
  clear("platform_notices", "dismissed_by", deployment, "id"),
  clear("org_notices", "dismissed_by"),
  clear("questions", "answered_by"),
  clear("eval_results", "labeled_by"),
  clear("skill_change_requests", "decided_by"),
  clear("catalog_items", "created_by", `owner_org_id IS NOT DISTINCT FROM ${org}`),
  clear(
    "catalog_item_versions",
    "imported_by",
    `item_id IN (SELECT id FROM capybara.catalog_items WHERE owner_org_id IS NOT DISTINCT FROM ${org})`,
    "item_id,version",
  ),
  clear("catalog_requests", "decided_by"),
  clear("catalog_requests", "org_decided_by"),
  rule(
    "catalog_requests",
    match("requested_by"),
    "requested_by = NULL, note = '', status = CASE WHEN status='pending' THEN 'cancelled' ELSE status END",
  ),
  clear("deployment_settings", "updated_by", deployment, "key"),
  clear("extension_install_attempts", "reviewer", deployment, "id"),
  clear("extension_installs", "installed_by", deployment, "name"),
  clear("extension_installs", "updated_by", deployment, "name"),
  clear("extension_revision_grants", "approved_by", deployment, "plugin,version,sha512,generation"),
  clear(
    "extension_revision_grants",
    "state_changed_by",
    deployment,
    "plugin,version,sha512,generation",
  ),
  clear("extension_packages", "uploaded_by", deployment, "sha256"),
  clear("device_e2b_template_builds", "requested_by", deployment, "id"),
  clear("extension_data_purges", "requested_by", deployment, "name"),
  clear("extension_org_configs", "updated_by"),
  clear("extension_org_overrides", "created_by"),
  clear("extension_org_overrides", "updated_by"),
  clear("platform_agent_template_versions", "created_by", deployment, "template_id,version"),
  clear("platform_skill_versions", "created_by", deployment, "skill_id,version"),
  clear("platform_theme_versions", "created_by", deployment, "theme_id,version"),
  clear("catalog_org_grants", "granted_by"),
  clear("conversation_device_directories", "granted_by"),
  clear("model_disabled", "disabled_by"),
  clear("model_purpose_mappings", "updated_by"),
  clear("org_network_allowances", "created_by"),
  clear("org_tool_policies", "updated_by"),
  clear("org_extension_point_defaults", "updated_by"),
  clear("org_git_push_denials", "updated_by"),
  clear("plugin_installs", "installed_by"),
  clear("catalog_item_org_switches", "updated_by"),
  clear("component_org_switches", "updated_by"),
  clear("invitations", "accepted_by"),
  rule(
    "invitations",
    match("created_by"),
    "created_by = NULL, revoked_at = coalesce(revoked_at, now())",
  ),
  rule("memberships", match("account_id")),
  rule("api_tokens", `kind = 'personal' AND ${match("account_id")}`),
  rule("identities", match("account_id"), undefined, deployment, "source,external_id"),
];

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Identity = { source: string; external_id: string; email: string | null; login: string | null };
interface Subject {
  id: string;
  identities?: Identity[];
  email?: string | null;
}
const profileFields = new Set([
  "id",
  "name",
  "displayName",
  "display_name",
  "login",
  "email",
  "externalId",
  "avatar",
  "avatarUrl",
  "avatar_url",
]);

// Only a typed person reference identifies a personal snapshot. A creator ID on an ordinary
// resource does not make the resource's name, description or nested records personal.
function personalSnapshot(value: { [key: string]: JsonValue }, subject: Subject, field: string) {
  const scopedPerson = peopleFields.includes(field) && value.id === subject.id;
  const identity = subject.identities?.some(
    (i) => i.source === value.source && i.external_id === value.externalId,
  );
  const explicitAccount = value.accountId === subject.id || value.account_id === subject.id;
  const personFieldsOnly = Object.keys(value).every(
    (key) => profileFields.has(key) || key === "accountId" || key === "account_id",
  );
  return (
    scopedPerson ||
    identity ||
    (explicitAccount &&
      (peopleFields.includes(field) || value.id === subject.id || personFieldsOnly))
  );
}

// Apply only removal paths to the original PostgreSQL value. This preserves unrelated fields,
// including JSON numbers outside JavaScript's safe integer range.
function redactions(
  value: JsonValue,
  subject: Subject,
  knownProfile = false,
  path: string[] = [],
  field = "",
): string[][] {
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") return [];
    const account = auditFields.includes(field) && value === subject.id;
    const email =
      field === "email" &&
      (value === subject.email || subject.identities?.some((i) => i.email === value));
    const login = field === "login" && subject.identities?.some((i) => i.login === value);
    return account || email || login ? [path] : [];
  }
  const array = Array.isArray(value);
  const profile = !array && (knownProfile || personalSnapshot(value, subject, field));
  const entries = Object.entries(value);
  // Removing array elements in descending order keeps subsequent paths valid.
  if (array) entries.reverse();
  const removed = entries.flatMap(([key, item]) => {
    const nested = [...path, key];
    return profile && profileFields.has(key)
      ? [nested]
      : redactions(item, subject, false, nested, array ? field : key);
  });
  // Drop a person-only snapshot as a unit. Leave a pre-existing empty object or array intact.
  return removed.length > 0 &&
    removed.length === entries.length &&
    removed.every((p) => p.length === path.length + 1)
    ? [path]
    : removed;
}
function redactColumn(column: "a.detail" | "i.detail", empty: "'{}'::jsonb" | "NULL::jsonb") {
  return sql`(WITH RECURSIVE edited(n,value) AS (
    SELECT 0,${sql.raw(column)}
    UNION ALL SELECT n+1,CASE WHEN r.paths->n='[]'::jsonb THEN ${sql.raw(empty)}
      ELSE value #- ARRAY(SELECT jsonb_array_elements_text(r.paths->n)) END
      FROM edited WHERE n<jsonb_array_length(r.paths)
  ) SELECT value FROM edited WHERE n=jsonb_array_length(r.paths))`;
}

async function redactAudit(
  db: KernelSchemaDb,
  accountId: string,
  orgId: string | null,
): Promise<Result> {
  const subject = sql`subject AS (SELECT ${accountId}::text AS account)`;
  // org-filter: deployment-wide read of the selected scope's audit rows with hidden personal-token selectors
  const page = await asPlatform("look up personal audit selectors", () =>
    sql<{
      id: string;
      actor: boolean;
      token: boolean;
      target: boolean;
      action: string;
      detail: JsonValue;
      identities: Identity[] | null;
      email: string | null;
    }>`WITH ${subject} SELECT id,actor_account_id=${accountId} AS actor,
    (${sql.raw(auditToken)}) AS token,(${sql.raw(auditTarget)}) AS target,action,detail,
    (SELECT jsonb_agg(jsonb_build_object('source',ident.source,'external_id',ident.external_id,
      'email',ident.email,'login',CASE WHEN ident.source='local' THEN ident.external_id END))
      ${sql.raw(relevantIdentities)}) AS identities,
    (SELECT email FROM capybara.accounts WHERE id=${accountId}) AS email
    FROM capybara.audit_events WHERE org_id IS NOT DISTINCT FROM ${orgId} AND (
      actor_account_id=${accountId} OR ${sql.raw(auditToken)} OR ${sql.raw(auditTarget)} OR
      ${sql.raw(auditDetail)} OR ${sql.raw(identityDetail)})
    ORDER BY id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE`.execute(db),
  );
  if (!page.rows.length) return { removed: 0 };
  const rows = page.rows.map((row) => {
    const knownProfile =
      row.target &&
      (row.action.startsWith("account.") ||
        row.action.startsWith("identity.") ||
        row.action.startsWith("token."));
    const paths = redactions(
      row.detail,
      { id: accountId, email: row.email, identities: row.identities ?? [] },
      knownProfile,
    );
    return { id: row.id, actor: row.actor, token: row.token, target: row.target, paths };
  });
  const result =
    await sql`UPDATE capybara.audit_events a SET detail=${redactColumn("a.detail", "'{}'::jsonb")},
    actor_account_id=CASE WHEN r.actor THEN NULL ELSE a.actor_account_id END,
    actor_token_id=CASE WHEN r.token THEN NULL ELSE a.actor_token_id END,
    target=CASE WHEN r.target THEN NULL ELSE a.target END
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id bigint,actor boolean,token boolean,target boolean,paths jsonb)
    WHERE a.org_id IS NOT DISTINCT FROM ${orgId} AND a.id=r.id`.execute(db);
  return { removed: Number(result.numAffectedRows) };
}

async function redactInbox(db: KernelSchemaDb, accountId: string, orgId: string): Promise<Result> {
  const subject = sql`subject AS (SELECT ${accountId}::text AS account)`;
  // URI encoding leaves these four regexp metacharacters literal.
  const escaped = encodeURIComponent(accountId).replace(/[.*()]/g, "\\$&");
  const linkPattern = `(/(accounts?|members?|users?)/|[?&](accountId|userId|memberId)=)${escaped}([/?&#]|$)`;
  const dedupePattern = `(^|:)(account|member|user):${escaped}(:|$)`;
  const detailSelector = accountInJson("detail");
  const actionSelector = accountInJson("a.value");
  const result = await sql<{
    id: string;
    detail: JsonValue;
    keep_actions: number[];
    kind: string;
    source: string;
    declined: boolean;
    personal_link: boolean;
    personal_dedupe: boolean;
    personal_subject_link: boolean;
  }>`WITH ${subject}, selected AS (
    SELECT id,detail,actions,kind,source,detail->'declinedBy'->>'id'=${accountId} AS declined,
      link ~ ${linkPattern} AS personal_link, (dedupe_key=${accountId} OR dedupe_key ~ ${dedupePattern}) AS personal_dedupe
    FROM capybara.inbox_items WHERE org_id=${orgId} AND account_id<>${accountId} AND (
      ${sql.raw(detailSelector)} OR EXISTS (SELECT FROM jsonb_array_elements(actions) a(value) WHERE ${sql.raw(actionSelector)})
      OR link ~ ${linkPattern} OR dedupe_key=${accountId} OR dedupe_key ~ ${dedupePattern}
      OR detail->>'subjectUrl' ~ ${linkPattern})
    ORDER BY id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
  ) SELECT id,detail,kind,source,declined,personal_link,personal_dedupe,
    ARRAY(SELECT ord::int FROM jsonb_array_elements(actions) WITH ORDINALITY a(value,ord)
      WHERE NOT (${sql.raw(actionSelector)})) AS keep_actions,
    detail->>'subjectUrl' ~ ${linkPattern} AS personal_subject_link
    FROM selected`.execute(db);
  const updates = result.rows.map((row) => {
    const paths = redactions(row.detail, { id: accountId });
    if (row.personal_subject_link) paths.push(["subjectUrl"]);
    return {
      id: row.id,
      paths,
      keep_actions: row.keep_actions,
      personal_link: row.personal_link,
      personal_dedupe: row.personal_dedupe,
      remove_body:
        row.source === "kernel" && row.kind === "automation_offer_declined" && row.declined,
    };
  });
  if (!updates.length) return { removed: 0 };
  const changed =
    await sql`UPDATE capybara.inbox_items i SET detail=${redactColumn("i.detail", "NULL::jsonb")},
    actions=coalesce((SELECT jsonb_agg(a.value ORDER BY a.ord) FROM jsonb_array_elements(i.actions)
      WITH ORDINALITY a(value,ord) WHERE a.ord=ANY(r.keep_actions)),'[]'),
    link=CASE WHEN r.personal_link THEN NULL ELSE i.link END,
    body=CASE WHEN r.remove_body THEN '' ELSE i.body END,
    body_localized=CASE WHEN r.remove_body THEN NULL ELSE i.body_localized END,
    dedupe_key=CASE WHEN r.personal_dedupe THEN NULL ELSE i.dedupe_key END
    FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) r(id text,paths jsonb,keep_actions integer[],remove_body boolean,
      personal_link boolean,personal_dedupe boolean)
    WHERE i.org_id=${orgId} AND i.id=r.id`.execute(db);
  return { removed: Number(changed.numAffectedRows) };
}
async function removePrivateAgent(
  db: KernelSchemaDb,
  orgId: string,
  agentId: string,
): Promise<Result> {
  // A profile avatar and packages are removed by the independently verified object phase.
  // org-filter: deployment-wide read to verify detached dependencies of a private agent
  const sources = await asPlatform("verify detached dependencies of a private agent", () =>
    sql`SELECT FROM capybara.agents WHERE id=${agentId} AND profile_avatar IS NOT NULL
    UNION ALL SELECT FROM capybara.automations WHERE agent_id=${agentId}
    UNION ALL SELECT FROM capybara.automation_offers WHERE agent_id=${agentId}
    LIMIT 1`.execute(db),
  );
  if (sources.rows.length) return blocked("private-agent-dependency");
  const owned = ["agent_members", "tool_grants", "agent_versions"] as const;
  for (const [table, join] of childReferences.agents ?? []) {
    if (owned.some((t) => t === table)) continue;
    // org-filter: deployment-wide read to verify incoming private agent references
    const remaining = await asPlatform("verify incoming private agent references", () =>
      sql`SELECT FROM capybara.agents parent JOIN ${sql.id("capybara", table)} child ON ${sql.raw(join)}
      WHERE parent.id=${agentId} LIMIT 1`.execute(db),
    );
    if (remaining.rows.length) return blocked(`private-agent-${table}`);
  }
  for (const table of owned) {
    const order = rowRules.find((r) => r.table === table)?.order;
    if (!order) return blocked("private-agent-rule");
    const relation = sql.id("capybara", table);
    const local = table === "tool_grants" ? sql`AND org_id=${orgId}` : sql``;
    const result = await sql`DELETE FROM ${relation} WHERE ctid IN
      (SELECT ctid FROM ${relation} WHERE agent_id=${agentId} ${local} ORDER BY ${sql.raw(order)}
        LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE)`.execute(db);
    if (result.numAffectedRows) return { removed: Number(result.numAffectedRows) };
  }
  // org-filter: deployment-wide read to verify cross-org agent grants
  const foreign = await asPlatform("verify cross-org agent grants", () =>
    sql`SELECT FROM capybara.tool_grants WHERE agent_id=${agentId} LIMIT 1`.execute(db),
  );
  if (foreign.rows.length) return blocked("private-agent-tool-grants");
  await sql`DELETE FROM capybara.agents WHERE org_id=${orgId} AND id=${agentId}`.execute(db);
  return { removed: 1 };
}
async function erasePrivateAutomation(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<Result> {
  const task = await db
    .selectFrom("automations")
    .select(["id", "principal", "deleted_at"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .orderBy("id")
    .limit(1)
    .forUpdate()
    .executeTakeFirst();
  if (!task) return { removed: 0 };
  if (
    task.principal &&
    (task.principal.kind !== "member" || task.principal.accountId !== accountId)
  )
    return blocked("shared-automation-principal");

  if (!task.deleted_at) {
    await db
      .updateTable("automations")
      .set({ deleted_at: sql<Date>`now()`, next_run_at: null })
      .where("org_id", "=", orgId)
      .where("id", "=", task.id)
      .execute();
    return { removed: 1 };
  }

  const liveRun = await db
    .selectFrom("automation_runs")
    .select("id")
    .where("org_id", "=", orgId)
    .where("automation_id", "=", task.id)
    .where((eb) =>
      eb.or([
        eb("status", "=", "running"),
        eb.and([eb("status", "=", "pending"), eb("fired_at", "is not", null)]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (liveRun) return blocked("private-automation-run");

  for (const [table] of childReferences.automations ?? []) {
    const relation = sql.id("capybara", table);
    const rule = rowRules.find((entry) => entry.table === table);
    if (!rule) return blocked("private-automation-inventory");
    const foreignKey = sql.id(table === "device_delegations" ? "task_id" : "automation_id");
    const scope = table === "automation_grants" ? sql`` : sql`AND org_id = ${orgId}`;
    const page = await sql`DELETE FROM ${relation} WHERE ctid IN (
      SELECT ctid FROM ${relation} WHERE ${foreignKey} = ${task.id} ${scope}
      ORDER BY ${sql.raw(rule.order)} LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE)`.execute(db);
    if (page.numAffectedRows) return { removed: Number(page.numAffectedRows) };
    // org-filter: deployment-wide check for a legacy foreign child of this locked automation.
    const foreign = await asPlatform("verify incoming private automation references", () =>
      sql`SELECT FROM ${relation} WHERE ${foreignKey} = ${task.id} LIMIT 1`.execute(db),
    );
    if (foreign.rows.length) return blocked(`private-automation-${table}`);
  }

  await db
    .deleteFrom("automations")
    .where("org_id", "=", orgId)
    .where("id", "=", task.id)
    .execute();
  return { removed: 1 };
}

async function transferSharedSkill(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<Result> {
  const {
    rows: [skill],
  } = await sql<{ id: string }>`SELECT id FROM capybara.skills WHERE org_id=${orgId}
    AND scope='org' AND maintainer_account_id=${accountId} ORDER BY id LIMIT 1 FOR UPDATE`.execute(
    db,
  );
  if (!skill) return { removed: 0 };
  const {
    rows: [owner],
  } = await sql<{
    id: string;
  }>`SELECT a.id FROM capybara.accounts a JOIN capybara.memberships m ON m.account_id=a.id
    WHERE m.org_id=${orgId} AND m.role='owner' AND a.status='active' AND NOT a.erasure_requested
    ORDER BY a.id LIMIT 1 FOR UPDATE OF a,m`.execute(db);
  if (!owner) return blocked("shared-skill-successor");
  await sql`UPDATE capybara.skills SET maintainer_account_id=${owner.id},updated_at=now()
    WHERE org_id=${orgId} AND id=${skill.id}`.execute(db);
  return { removed: 1 };
}

async function transferAgent(
  db: KernelSchemaDb,
  accountId: string,
  orgId: string,
): Promise<Result> {
  const {
    rows: [agent],
  } = await sql<{ id: string; visibility: string; is_direct: boolean }>`
    SELECT id,visibility,is_direct FROM capybara.agents WHERE org_id = ${orgId} AND owner_account_id = ${accountId}
    ORDER BY id LIMIT 1 FOR UPDATE`.execute(db);
  if (!agent) return transferSharedSkill(db, orgId, accountId);
  if (agent.visibility === "private") return removePrivateAgent(db, orgId, agent.id);
  const next = agent.is_direct
    ? await directOwner(db, orgId, true)
    : (
        await sql<{ account_id: string }>`
    SELECT m.account_id FROM capybara.memberships m JOIN capybara.accounts a ON a.id = m.account_id
    WHERE m.org_id = ${orgId} AND m.role = 'owner' AND a.status = 'active' AND NOT a.erasure_requested
    AND (${agent.visibility}::text = 'org' OR EXISTS (SELECT FROM capybara.agent_members am
      WHERE am.agent_id = ${agent.id} AND am.account_id = a.id))
    ORDER BY m.account_id LIMIT 1 FOR UPDATE OF m,a`.execute(db)
      ).rows[0];
  if (!next) return blocked("shared-agent-successor");
  await sql`UPDATE capybara.agents SET owner_account_id = ${next.account_id}, updated_at = now()
    WHERE id = ${agent.id} AND org_id = ${orgId} AND owner_account_id = ${accountId}`.execute(db);
  return { removed: 1 };
}

// Source links are detached identifiers in eval snapshots. Preserve their ownership evidence
// until the copied case, predictions and replay records have their own verified disposition.
export async function accountRootBlocker(db: KernelSchemaDb, orgId: string, accountId: string) {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return "account-scope";
  // org-filter: deployment-wide read to verify account conversation tree dependencies
  const result = await asPlatform("verify account conversation tree dependencies", () =>
    sql<{ mixed: boolean; eval: boolean }>`WITH RECURSIVE tree AS (
    SELECT id,account_id,org_id FROM capybara.conversations WHERE org_id=${orgId} AND account_id=${accountId}
    UNION SELECT c.id,c.account_id,c.org_id FROM capybara.conversations c JOIN tree t ON c.parent_conversation_id=t.id
  ) SELECT EXISTS(SELECT FROM tree WHERE org_id<>${orgId} OR account_id<>${accountId}) OR EXISTS(SELECT FROM capybara.conversations c JOIN capybara.conversations parent
      ON c.parent_conversation_id=parent.id WHERE c.org_id=${orgId} AND c.account_id=${accountId}
      AND (parent.org_id<>${orgId} OR parent.account_id<>${accountId}))
    OR EXISTS(SELECT FROM capybara.device_local_launches l JOIN tree t
      ON l.org_id=t.org_id AND l.conversation_id=t.id WHERE l.account_id<>t.account_id) AS mixed,
    EXISTS(SELECT FROM capybara.eval_cases e WHERE e.source_conversation_id IN (SELECT id FROM tree)
      OR e.source_run_id IN (SELECT r.id FROM capybara.runs r JOIN tree t ON r.conversation_id=t.id))
    OR EXISTS(SELECT FROM capybara.eval_results WHERE eval_conversation_id IN (SELECT id FROM tree)) AS eval`.execute(
      db,
    ),
  );
  if (result.rows[0]?.mixed) return "shared-conversation-tree";
  return result.rows[0]?.eval ? "private-source-eval" : undefined;
}

// Eval sets and historical totals belong to the org. A completed result's prediction and
// judgement are private derivatives of the captured source. Keep the source while any replay
// or job may still write. The set lock also serializes admission of a new eval run.
export async function accountRootBatch(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<Result> {
  const blocker = await accountRootBlocker(db, orgId, accountId);
  if (!blocker) return { removed: 0 };
  if (blocker !== "private-source-eval") return blocked(blocker);
  const drift = await orgCatalogDrift(db);
  if (drift) return blocked(drift);
  const fence = await db
    .selectFrom("accounts")
    .select("id")
    .where("id", "=", accountId)
    .where("erasure_requested", "=", true)
    .where("status", "=", "disabled")
    .forUpdate()
    .executeTakeFirst();
  if (!fence) return blocked("account-fence");
  const {
    rows: [fixture],
  } = await sql<{ id: string; set_id: string }>`
    SELECT e.id,e.set_id FROM capybara.eval_cases e JOIN capybara.eval_sets s ON s.id=e.set_id AND s.org_id=e.org_id
    WHERE e.org_id=${orgId} AND (
      EXISTS (SELECT FROM capybara.conversations c WHERE c.id=e.source_conversation_id AND c.org_id=${orgId} AND c.account_id=${accountId})
      OR EXISTS (SELECT FROM capybara.runs r JOIN capybara.conversations c ON c.id=r.conversation_id
        WHERE r.id=e.source_run_id AND c.org_id=${orgId} AND c.account_id=${accountId}))
    ORDER BY e.id LIMIT 1 FOR UPDATE OF s,e`.execute(db);
  if (!fixture) return blocked("private-source-eval");
  // org-filter: deployment-wide read protects incoming results, including a malformed cross-org run
  const unresolved = await asPlatform(
    "verify incoming eval references before removing a private fixture",
    () =>
      sql`
    SELECT FROM capybara.eval_results r JOIN capybara.eval_runs run ON run.id=r.run_id
    WHERE r.case_id=${fixture.id} AND (r.org_id<>${orgId} OR run.org_id<>${orgId} OR
      run.set_id<>${fixture.set_id} OR run.status IN ('running','queued') OR r.status IN ('pending','running')
      OR r.judge_status IN ('pending','running') OR r.eval_conversation_id IS NOT NULL
      OR EXISTS (SELECT FROM capybara.conversations WHERE eval_run_id=run.id)) LIMIT 1`.execute(db),
  );
  if (unresolved.rows.length) return blocked("private-eval-replay");
  const children = await sql`DELETE FROM capybara.eval_results WHERE id IN (
    SELECT id FROM capybara.eval_results WHERE org_id=${orgId} AND case_id=${fixture.id}
    ORDER BY id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE)`.execute(db);
  if (children.numAffectedRows) return { removed: Number(children.numAffectedRows) };
  const parent = await db
    .deleteFrom("eval_cases")
    .where("org_id", "=", orgId)
    .where("id", "=", fixture.id)
    .executeTakeFirst();
  return { removed: Number(parent.numDeletedRows) };
}

async function runAccountPreBatches(
  db: KernelSchemaDb,
  accountId: string,
  orgId: string | null,
): Promise<Result | null> {
  if (orgId !== null) {
    const automation = await erasePrivateAutomation(db, orgId, accountId);
    if (automation.blocked || automation.removed) return automation;
    const transfer = await transferAgent(db, accountId, orgId);
    if (transfer.blocked || transfer.removed) return transfer;
  }
  const auditBatch = await redactAudit(db, accountId, orgId);
  if (auditBatch.removed) return auditBatch;
  if (orgId !== null) {
    const inbox = await redactInbox(db, accountId, orgId);
    if (inbox.removed) return inbox;
    return null;
  }
  const removed = await redactBrowserKillAccount(db, accountId);
  if (removed > 0) return { removed };
  // Every org's purge ran first. A surviving decision keeps the sessions that may prove it.
  const relogin = await reloginAccountResidual(db, accountId);
  return relogin ? blocked(relogin) : null;
}

async function checkAccountRuleGuards(
  db: KernelSchemaDb,
  table: string,
  accountId: string,
  orgId: string | null,
  subject: ReturnType<typeof sql>,
): Promise<Result | null> {
  if (orgId === null && (table === "identities" || table === "api_tokens")) {
    // org-filter: deployment-wide check before discarding the only source of a historical audit selector
    const audit = await asPlatform(
      "verify all audit selectors before discarding their source",
      () =>
        sql`WITH ${subject} SELECT FROM capybara.audit_events WHERE
      ${sql.raw(`(${auditToken}) OR (${auditTarget}) OR (${identityDetail})`)} LIMIT 1`.execute(db),
    );
    if (audit.rows.length) return blocked("account-audit-selectors");
  }
  if (table === "memberships") {
    const last = await sql`SELECT FROM capybara.memberships m JOIN capybara.orgs o ON o.id=m.org_id
      WHERE m.org_id=${orgId} AND m.account_id=${accountId} AND m.role='owner' AND o.deleted_at IS NULL
      AND NOT EXISTS (SELECT FROM capybara.memberships n JOIN capybara.accounts a ON a.id=n.account_id
        WHERE n.org_id=m.org_id AND n.role='owner' AND a.status='active' AND NOT a.erasure_requested)`.execute(
      db,
    );
    if (last.rows.length) return blocked("last-active-owner");
  }
  return null;
}

// The worker holds the request and admission locks, verifies external cleanup independently,
// and advances its continuation in the same transaction. No cascading parent deletion here.
export async function accountErasureBatch(
  db: KernelSchemaDb,
  accountId: string,
  orgId: string | null,
): Promise<Result> {
  const scope = currentScope();
  if (orgId === null ? scope?.kind !== "platform" : scope?.kind !== "org" || scope.orgId !== orgId)
    return blocked("account-scope");
  const drift = await orgCatalogDrift(db);
  if (drift) return blocked(drift);
  const fence = await sql`SELECT FROM capybara.accounts WHERE id = ${accountId}
    AND erasure_requested AND status = 'disabled'`.execute(db);
  if (!fence.rows.length) return blocked("account-fence");
  const pre = await runAccountPreBatches(db, accountId, orgId);
  if (pre) return pre;
  const subject = sql`subject AS (SELECT ${accountId}::text AS account, ${orgId}::text AS id)`;
  const tests = rules.map(
    (r, i) => sql`WHEN EXISTS (SELECT FROM ${sql.id("capybara", r.table)}
    WHERE (${sql.raw(r.scope)}) AND (${sql.raw(r.predicate)})) THEN ${i}::int`,
  );
  const {
    rows: [first],
  } = await sql<{ idx: number | null }>`WITH ${subject}
    SELECT CASE ${sql.join(tests, sql` `)} END AS idx`.execute(db);
  if (first?.idx == null) return { removed: 0 };
  const r = rules[first.idx];
  if (!r) return blocked("account-rule");
  const guard = await checkAccountRuleGuards(db, r.table, accountId, orgId, subject);
  if (guard) return guard;
  const relation = sql.id("capybara", r.table);
  const page = await sql<{
    address: string;
  }>`WITH ${subject} SELECT ctid::text AS address FROM ${relation}
    WHERE (${sql.raw(r.scope)}) AND (${sql.raw(r.predicate)})
    ORDER BY ${sql.raw(r.order)} LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE`.execute(db);
  const addresses = page.rows.map((row) => row.address);
  for (const [table, join] of r.update ? [] : (childReferences[r.table] ?? [])) {
    // org-filter: deployment-wide read to verify account erasure incoming references
    const dep = await asPlatform("verify account erasure incoming references", () =>
      sql`SELECT FROM ${relation} parent JOIN ${sql.id("capybara", table)} child ON ${sql.raw(join)}
      WHERE parent.ctid = ANY(${addresses}::tid[]) LIMIT 1`.execute(db),
    );
    if (dep.rows.length) return blocked(`account-dependency-${table}`);
  }
  const mutation = r.update
    ? sql`UPDATE ${relation} SET ${sql.raw(r.update)}`
    : sql`DELETE FROM ${relation}`;
  const result =
    await sql`WITH ${subject} ${mutation} WHERE ctid = ANY(${addresses}::tid[])`.execute(db);
  return { removed: Number(result.numAffectedRows) };
}

export { accountResidual } from "./account-residual.js";
