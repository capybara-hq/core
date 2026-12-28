import { type Expression, type SqlBool, sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";

/**
 * The credential of one connector request as the kernel holds it: the headers and query parameters
 * it attaches. It never reaches connector code: connectors get a one-use reference
 * (`connector-references.ts`) that `ctx.net` resolves on the kernel side.
 */
export interface AuthInjection {
  headers: Record<string, string>;
  query?: Record<string, string>;
}

export type Ownership = "org" | "personal";

/** Static authentication method (chosen when installing a connector); `headers` values are secrets. */
export type StaticAuth =
  | { type: "none" }
  | { type: "bearer"; ownership: Ownership }
  | { type: "api_key"; ownership: Ownership; in: "header" | "query"; name: string }
  | { type: "basic"; ownership: Ownership }
  | { type: "headers"; ownership: Ownership; names: string[] };

/**
 * OAuth authentication method. Authorization code flow uses personal credentials (each member
 * connects individually), with `discovery: "mcp"` discovering endpoints via MCP OAuth and
 * `client: "dcr"` registering the client dynamically at install time (only with MCP discovery).
 * Client credentials flow uses org credentials.
 */
export type OAuthAuth =
  | {
      type: "oauth_code";
      ownership: "personal";
      discovery: "mcp" | "manual";
      authorizationUrl?: string | undefined;
      tokenUrl?: string | undefined;
      scopes?: string[] | undefined;
      client: "dcr" | "manual";
      /** Client auth method at the token endpoint (when a secret exists); defaults to client_secret_basic. */
      tokenAuthMethod?: "client_secret_basic" | "client_secret_post" | undefined;
      /** More `token_type` values accepted as bearer tokens (besides Bearer and `user`). */
      tokenTypes?: string[] | undefined;
      /** Extra query parameters of the authorize request only (never the token endpoint). */
      authorizationParams?: Record<string, string> | undefined;
    }
  | {
      type: "oauth_client";
      ownership: "org";
      tokenUrl: string;
      scopes?: string[] | undefined;
      tokenAuthMethod?: "client_secret_basic" | "client_secret_post" | undefined;
      tokenTypes?: string[] | undefined;
    };

export type ConnectorAuth = StaticAuth | OAuthAuth;

export const isOAuth = (auth: ConnectorAuth): auth is OAuthAuth =>
  auth.type === "oauth_code" || auth.type === "oauth_client";

/** Stored shape of a static credential (JSON-serialized and envelope-encrypted). */
export type StaticSecret =
  | { token: string }
  | { username: string; password: string }
  | { headers: Record<string, string> };

export type CredentialOwner = { kind: "org" } | { kind: "user"; accountId: string };

/** Missing credential error: carries only connector id and ownership, never secret values. */
export class CredentialMissing extends ApiError {
  constructor(
    readonly connectorId: string,
    readonly ownership: Ownership,
    code:
      | "credential.missing"
      | "credential.reconnect_required"
      | "oauth.reconnect_required" = "credential.missing",
  ) {
    super(
      code,
      code !== "credential.missing"
        ? "Reconnect the connector to approve the current credential destination"
        : `No credential configured for connector ${connectorId} (${ownership})`,
    );
    this.name = "CredentialMissing";
  }

  get reconnect(): boolean {
    return this.code !== "credential.missing";
  }
}

/**
 * Kernel-owned secrets namespace: plugin-sdk reserves `kernel` as a plugin name, while
 * `credentials` is a valid plugin name that could collide with a plugin's `ctx.secrets`.
 * Credentials therefore live in the `kernel` namespace under the `credentials:` key prefix.
 */
export const CREDENTIALS_NAMESPACE = "kernel";

/* Secret keys keep the historical `credentials:app:<connectorId>:...` format (no data migration). */

export const assertNoColon = (label: string, value: string): void => {
  if (value.length === 0 || value.includes(":")) {
    throw new Error(`credentials: invalid ${label}`);
  }
};

export const orgKey = (connectorId: string): string => {
  assertNoColon("connectorId", connectorId);
  return `credentials:app:${connectorId}:org`;
};

export const userKey = (connectorId: string, accountId: string): string => {
  assertNoColon("connectorId", connectorId);
  assertNoColon("accountId", accountId);
  return `credentials:app:${connectorId}:user:${accountId}`;
};

export const keyOf = (connectorId: string, owner: CredentialOwner): string =>
  owner.kind === "org" ? orgKey(connectorId) : userKey(connectorId, owner.accountId);

/** OAuth client secret key (org-scoped, one per connector). */
export const clientKey = (connectorId: string): string => {
  assertNoColon("connectorId", connectorId);
  return `credentials:app:${connectorId}:client`;
};

export const ownerOf = (auth: ConnectorAuth, accountId: string): CredentialOwner =>
  auth.type !== "none" && auth.ownership === "personal"
    ? { kind: "user", accountId }
    : { kind: "org" };

/** Secret key checked by `status()` for a non-`none` auth configuration. */
export const statusKey = (
  connectorId: string,
  auth: Exclude<ConnectorAuth, { type: "none" }>,
  accountId: string,
): string => {
  // Client credentials flow only needs a configured client to fetch tokens on demand.
  if (auth.type === "oauth_client") return clientKey(connectorId);
  if (auth.ownership === "personal") return userKey(connectorId, accountId);
  return orgKey(connectorId);
};

/** An indexed presence check for a connector credential, without reading its ciphertext. */
export function connectorCredentialExists(
  db: KernelSchemaDb,
  orgId: string,
  connectorId: Expression<string>,
  entry: "org" | "client" | { accountId: string },
): Expression<SqlBool> {
  const suffix = typeof entry === "string" ? entry : `user:${entry.accountId}`;
  return sql<SqlBool>`exists (${db
    .selectFrom("secrets")
    .select("key")
    .where("namespace", "=", CREDENTIALS_NAMESPACE)
    .where("org_id", "=", orgId)
    .where(
      "key",
      "=",
      sql<string>`'credentials:app:' || ${connectorId} || ':' || ${suffix}::text`,
    )})`;
}

/**
 * Deletes every personal credential of an account across all connectors in the org
 * (`credentials:app:<connectorId>:user:<accountId>`, including leftovers from deleted connectors).
 * Called inside the member-removal transaction without decrypting or needing the keyring.
 */
export async function clearAccountCredentials(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<number> {
  assertNoColon("accountId", accountId);
  const prefix = "credentials:app:";
  const suffix = `:user:${accountId}`;
  const result = await db
    .deleteFrom("secrets")
    .where("namespace", "=", CREDENTIALS_NAMESPACE)
    .where("org_id", "=", orgId)
    .where(sql<string>`left(key, ${prefix.length})`, "=", prefix)
    .where(sql<string>`right(key, ${suffix.length})`, "=", suffix)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}
