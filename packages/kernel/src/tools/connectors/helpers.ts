import { sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import {
  CONNECTOR_TOOLS_JOB,
  CONNECTOR_TOOLS_QUEUE,
  type ConnectorToolsJobData,
  type ConnectorToolsTrigger,
  connectorToolsJobId,
} from "../connector-tools-jobs.js";
import type { ConnectorAuth } from "../credentials.js";
import type { SnapshotRow } from "../drift.js";
import { endpointCredentialIssues } from "../endpoint.js";
import { deriveSlug, isValidSlug, SLUG_RULE } from "../naming.js";
import { checkOAuthUrl, OAuthSetupError, type oauthHttpOptions } from "../oauth/discovery.js";
import { OAuthGrantError, OAuthUnavailable } from "../oauth/tokens.js";
import { stricter } from "../policy.js";
import { policyFromAnnotations, type ToolPolicy, type ToolRegistry } from "../registry.js";
import { recordToolSpecs } from "../specs.js";
import type { ConnectorRow, ConnectorsHost, CreateConnectorInput } from "./types.js";

/** A connector's own description as stored: trimmed, blank or absent as null. */
export function ownDescription(v: string | null | undefined): string | null {
  const text = v?.trim() ?? "";
  return text === "" ? null : text;
}

export const notFound = () => new ApiError("connector.not_found", "Connector not found");

export const fail = (path: string, message: string) =>
  new ApiError("validation_failed", "Request validation failed", [{ path, message }]);

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether a connector's default git push policy may become `policy` (pure): only a connector that
 * declares git hosts has one (400 on `policy`); `onlyNarrows` (the Platform tool, API tokens)
 * refuses a change that loosens it (`deny` -> `ask` -> `allow`) with
 * `connector.git_push_widen_not_allowed`: only a person in a session loosens it, as the org's
 * sandbox settings.
 */
export function assertGitPushSettable(
  gitHosts: readonly unknown[] | null,
  before: ToolPolicy,
  policy: ToolPolicy,
  onlyNarrows: boolean,
): void {
  if (gitHosts === null || gitHosts.length === 0) {
    throw fail("policy", "This connector declares no git hosts");
  }
  if (onlyNarrows && stricter(policy, before) !== policy) {
    throw new ApiError(
      "connector.git_push_widen_not_allowed",
      "Loosening the connector's git push policy needs a person on the connector's settings page.",
    );
  }
}

/**
 * A connector's endpoint decides where it sends requests (on the isolated tier, exactly the origins
 * of its URL fields, #1519), so writing one widens the org's egress: the Platform tool and API
 * tokens may not (AGENTS.md "Platform tool": they may only narrow). A person does it on the web
 * (the Connectors page). Thrown by a custom create, by an endpoint change that moves the
 * destination (`destinationChanged`; headers alone do not), and by a template connector whose
 * endpoint differs from the template's reviewed preset in a destination field.
 */
export function destinationWideningRefused(): ApiError {
  return new ApiError(
    "connector.destination_widening_not_allowed",
    "A connector's endpoint decides where it sends requests: create a connector or change where it sends requests on the Connectors page on the web.",
  );
}

/** OAuth client payload accepted on install or org credential rotation (manual client / client credentials). */
const OAuthClientCredential = z.strictObject({
  clientId: z.string().min(1).max(500),
  clientSecret: z.string().min(1).max(4000).optional(),
});

/**
 * Converts OAuth discovery / registration / token errors into 502 `connector.connect_failed` with
 * a structured reason code (the wizard falls back to manual client entry on `dcr_unsupported`).
 */
export function connectFailed(e: unknown): ApiError {
  if (e instanceof OAuthSetupError) {
    return new ApiError("connector.connect_failed", e.message, [
      { reason: e.reason, message: e.message },
    ]);
  }
  if (e instanceof OAuthGrantError) {
    const message = `The authorization server rejected the client credentials (${e.error})`;
    return new ApiError("connector.connect_failed", message, [{ reason: "token_failed", message }]);
  }
  const message =
    e instanceof OAuthUnavailable ? e.message : "Could not complete OAuth setup with the connector";
  return new ApiError("connector.connect_failed", message, [{ reason: "token_failed", message }]);
}

/**
 * Parses an OAuth client `{ clientId, clientSecret? }` from a request (`credential` on install, or
 * org credential on rotation). Errors include only paths and English explanations, never values.
 */
export function parseOAuthClient(
  credential: unknown,
  requireSecret: boolean,
  prefix = "credential",
): z.infer<typeof OAuthClientCredential> {
  if (credential === undefined || credential === null) {
    throw fail(
      prefix,
      "Provide the OAuth client registered with the authorization server ({ clientId, clientSecret })",
    );
  }
  const r = OAuthClientCredential.safeParse(credential);
  if (!r.success) {
    throw new ApiError(
      "validation_failed",
      "Invalid credential",
      r.error.issues.map((i) => ({
        path: [prefix, ...i.path.map(String)].filter(Boolean).join("."),
        message: i.message,
      })),
    );
  }
  if (requireSecret && r.data.clientSecret === undefined) {
    throw fail(
      prefix ? `${prefix}.clientSecret` : "clientSecret",
      "A client secret is required for the client credentials flow",
    );
  }
  return r.data;
}

/** Validates an OAuth URL against the deployment's URL policy, throwing a field validation error. */
export function checkedOAuthUrl(
  path: string,
  url: string,
  http: ReturnType<typeof oauthHttpOptions>,
): string {
  try {
    checkOAuthUrl(url, http);
  } catch (e) {
    throw fail(path, e instanceof Error ? e.message : "Invalid URL");
  }
  return url;
}

/**
 * Validates that the connector kind exists, that the endpoint matches its schema, and that the
 * endpoint contains no credential-like headers, query parameters, or URL userinfo (endpoints are
 * visible to members; credentials belong in auth settings). Returns the parsed endpoint.
 */
export function parseEndpoint(
  registry: ToolRegistry,
  connector: string,
  endpoint: unknown,
): unknown {
  const c = registry.findConnector(connector);
  if (!c) throw fail("connector", `Unknown connector "${connector}"`);
  const r = c.endpointSchema.safeParse(endpoint);
  if (!r.success) {
    throw new ApiError(
      "validation_failed",
      "Request validation failed",
      r.error.issues.map((i: { path: PropertyKey[]; message: string }) => ({
        path: ["endpoint", ...i.path.map(String)].join("."),
        message: i.message,
      })),
    );
  }
  const leaks = endpointCredentialIssues(r.data);
  if (leaks.length > 0) {
    throw new ApiError("validation_failed", "Request validation failed", leaks);
  }
  return r.data;
}

/** Refuses a connector kind whose extension cannot serve this org. */
export async function assertKindAvailable(
  host: ConnectorsHost,
  orgId: string,
  kind: string,
): Promise<void> {
  if (await host.kindAvailable(orgId, kind)) return;
  const kinds = (await host.registry.connectorKindsFor(orgId)).map(({ kind: k }) => k);
  throw fail(
    "connector",
    `Unknown connector "${kind}"; connectors available in this organization: ${kinds.join(", ") || "none"}`,
  );
}

export function resolveSlug(input: CreateConnectorInput): string {
  if (input.slug !== undefined) {
    if (!isValidSlug(input.slug)) throw fail("slug", SLUG_RULE);
    return input.slug;
  }
  const derived = deriveSlug(input.name);
  if (!derived) {
    throw fail("slug", `Cannot derive a slug from the name; provide one. ${SLUG_RULE}`);
  }
  return derived;
}

export async function slugTaken(db: KernelSchemaDb, orgId: string, slug: string): Promise<boolean> {
  const row = await db
    .selectFrom("connectors")
    .select("id")
    .where("org_id", "=", orgId)
    .where("slug", "=", slug)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Picks the first free default name and slug (`CreateConnectorInput.slugDefault`), read in the
 * caller's transaction under the org lock. Only live connectors hold a slug: extension names do
 * not, since connector tools use `mcp__<slug>__<tool>` while extension tools use
 * `plugin__<plugin>__<tool>`.
 */
export async function freeName(
  t: KernelSchemaDb,
  orgId: string,
  d: { display: string; name?: string | undefined },
): Promise<{ name: string; slug: string }> {
  const base = deriveSlug(d.name ?? d.display) ?? deriveSlug(d.display);
  if (base === null) {
    throw fail("slug", `Cannot derive a slug from the name; provide one. ${SLUG_RULE}`);
  }
  const taken = new Set(
    (
      await t
        .selectFrom("connectors")
        .select("slug")
        .where("org_id", "=", orgId)
        .where("deleted_at", "is", null)
        .execute()
    ).map((r) => r.slug),
  );
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `_${n}`;
    const slug = `${base.slice(0, 24 - suffix.length).replace(/_+$/, "")}${suffix}`;
    if (!isValidSlug(slug) || taken.has(slug)) continue;
    const nth = ` ${n}`;
    const candidate =
      d.name ??
      (n === 1 ? d.display : `${[...d.display].slice(0, 80 - nth.length).join("")}${nth}`);
    return { name: [...candidate].slice(0, 80).join(""), slug };
  }
}

/** Reads an active (non-deleted) connector row in the org; missing throws `connector.not_found`. */
export async function readConnectorRow(
  db: KernelSchemaDb,
  orgId: string,
  connectorId: string,
  lock = false,
): Promise<ConnectorRow> {
  let q = db
    .selectFrom("connectors")
    .selectAll()
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null);
  if (lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  if (!r) throw notFound();
  return r;
}

/**
 * Reads the org id of a live connector in a live org (platform routes address connectors by global
 * id); missing throws `connector.not_found`.
 */
export async function liveOrgOf(db: KernelSchemaDb, connectorId: string): Promise<string> {
  const r = await db
    .selectFrom("connectors as c")
    .innerJoin("orgs as o", "o.id", "c.org_id")
    .select("c.org_id")
    .where("c.id", "=", connectorId)
    .where("c.deleted_at", "is", null)
    .where("o.deleted_at", "is", null)
    .executeTakeFirst();
  if (!r) throw notFound();
  return r.org_id;
}

/** Inserts an initial tool snapshot for a newly created connector. */
export async function insertToolsCore(
  t: KernelSchemaDb,
  connectorId: string,
  rows: SnapshotRow[],
  templatePolicies?: Record<string, ToolPolicy>,
): Promise<void> {
  if (rows.length === 0) return;
  await recordToolSpecs(t, rows);
  const fromTemplate = (name: string): ToolPolicy | undefined =>
    templatePolicies && Object.hasOwn(templatePolicies, name) ? templatePolicies[name] : undefined;
  await t
    .insertInto("connector_tools")
    .values(
      rows.map((r) => ({
        connector_id: connectorId,
        name: r.name,
        spec: JSON.stringify(r.spec),
        spec_hash: r.specHash,
        status: r.issue ? ("disabled" as const) : ("enabled" as const),
        default_policy: fromTemplate(r.name) ?? policyFromAnnotations(r.spec.annotations),
        ...(fromTemplate(r.name) !== undefined && { policy_source: "template" as const }),
        source: r.source,
        // Tools discovered during install are considered reviewed immediately.
        ...(!r.issue && { reviewed_at: sql<Date>`now()` }),
      })),
    )
    .execute();
}

/**
 * Owes a listing of the connector's tools in the caller's transaction (`connector-tools-list`,
 * processed by `ConnectorToolsProcessor` after commit). `accountId`: the member whose credential
 * lists a personal connector.
 */
export async function oweToolListCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  trigger: ConnectorToolsTrigger,
  accountId?: string,
): Promise<void> {
  // The owing transaction's id guarantees one job per owing transaction.
  const { rows } = await sql<{
    xact: string;
  }>`SELECT pg_current_xact_id()::text AS xact`.execute(host.db);
  const xact = rows[0]?.xact;
  if (xact === undefined) throw new Error("no transaction id");
  await host.outbox.add<ConnectorToolsJobData>({
    queue: CONNECTOR_TOOLS_QUEUE,
    name: CONNECTOR_TOOLS_JOB,
    jobId: connectorToolsJobId(connectorId, trigger, xact, accountId),
    data: { orgId, connectorId, ...(accountId !== undefined && { accountId }) },
    orgId,
  });
}

/** Owes a listing before changing the row's status and legacy last-update timestamp. */
export async function oweStaleEndpointListCore(
  host: ConnectorsHost,
  orgId: string,
  app: { id: string; auth: unknown; platform_template_id: string | null },
): Promise<void> {
  const auth = app.auth as ConnectorAuth;
  if (
    app.platform_template_id === null ||
    (auth.type !== "none" && auth.ownership === "personal")
  ) {
    return;
  }
  const stale = await host.db
    .selectFrom("connectors")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", app.id)
    .where((eb) =>
      eb.or([
        eb("tools_synced_at", "is", null),
        eb("tools_synced_at", "<", sql<Date>`coalesce(endpoint_changed_at, updated_at)`),
      ]),
    )
    .executeTakeFirst();
  if (stale && (await host.setupOf(orgId, app)) === "ready") {
    await host.oweToolList(orgId, app.id, "reactivated");
  }
}
