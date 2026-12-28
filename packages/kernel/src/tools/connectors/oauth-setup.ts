import { productName } from "../../config/product-name.js";
import { audit } from "../../identity/audit.js";
import { publishCapabilities } from "../../invalidation/audiences.js";
import { safeFetch } from "../../net/safe-fetch.js";
import { type ConnectorFetch, withConnectorEgress } from "../connector-egress.js";
import {
  type ConnectorAuth,
  type CredentialOwner,
  isOAuth,
  type OAuthAuth,
} from "../credentials.js";
import {
  discoverMcp,
  type McpAuthMetadata,
  oauthHttpOptions,
  pickAuthMethod,
  registerClient,
} from "../oauth/discovery.js";
import { callbackUrl, publicUrlRequired } from "../oauth/flow-paths.js";
import { type OAuthClientRecord, type OAuthTokenRecord, tokenRequest } from "../oauth/tokens.js";
import {
  checkedOAuthUrl,
  connectFailed,
  fail,
  isObj,
  parseOAuthClient,
  readConnectorRow,
} from "./helpers.js";
import type { ConnectorsHost, OAuthSetup } from "./types.js";

type OAuthFetchOptions = ReturnType<typeof oauthHttpOptions> & { fetch: ConnectorFetch };

interface OAuthCodeEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  resource?: string;
  scopes?: string[];
}

/**
 * Prepares an OAuth connector before installation (A16): for authorization code flows, resolves
 * endpoints (via MCP discovery or manual URLs) and either registers a client via DCR or validates
 * the manual client; for client credentials flows, validates the client and fetches an initial org
 * token. Outbound failures become 502 `connector.connect_failed` with reason details.
 */
export async function prepareOAuthFlow(
  host: ConnectorsHost,
  auth: OAuthAuth,
  endpoint: unknown,
  credential: unknown,
  publicUrl: string,
  scope?: { orgId: string; connectorId?: string; accountId?: string | undefined },
): Promise<OAuthSetup> {
  if (!scope) return prepareOAuthWithFetch(host, auth, endpoint, credential, publicUrl, safeFetch);
  return withConnectorEgress(host.egress, "oauth-setup", scope, (fetch) =>
    prepareOAuthWithFetch(host, auth, endpoint, credential, publicUrl, fetch),
  );
}

async function prepareOAuthClientCredentials(
  auth: Extract<OAuthAuth, { type: "oauth_client" }>,
  credential: unknown,
  http: OAuthFetchOptions,
): Promise<OAuthSetup> {
  const manual = parseOAuthClient(credential, true);
  const client: OAuthClientRecord = {
    clientId: manual.clientId,
    ...(manual.clientSecret !== undefined && { clientSecret: manual.clientSecret }),
    authMethod: auth.tokenAuthMethod ?? "client_secret_basic",
    tokenEndpoint: checkedOAuthUrl("auth.tokenUrl", auth.tokenUrl, http),
    ...(auth.scopes && { scopes: auth.scopes }),
  };
  try {
    const tokens = await tokenRequest(
      client,
      { grant_type: "client_credentials", scope: auth.scopes?.join(" ") },
      http,
      { tokenTypes: auth.tokenTypes },
    );
    return { client, tokens };
  } catch (e) {
    throw connectFailed(e);
  }
}

async function resolveOAuthCodeEndpoints(
  auth: Extract<OAuthAuth, { type: "oauth_code" }>,
  endpoint: unknown,
  http: OAuthFetchOptions,
): Promise<{ meta: McpAuthMetadata | undefined; endpoints: OAuthCodeEndpoints }> {
  if (auth.discovery !== "mcp") {
    return {
      meta: undefined,
      endpoints: {
        authorizationEndpoint: checkedOAuthUrl(
          "auth.authorizationUrl",
          auth.authorizationUrl ?? "",
          http,
        ),
        tokenEndpoint: checkedOAuthUrl("auth.tokenUrl", auth.tokenUrl ?? "", http),
      },
    };
  }
  const url = isObj(endpoint) && typeof endpoint.url === "string" ? endpoint.url : undefined;
  if (url === undefined) {
    throw fail("endpoint.url", "MCP OAuth discovery needs an endpoint URL");
  }
  let meta: McpAuthMetadata;
  try {
    meta = await discoverMcp(url, http);
  } catch (e) {
    throw connectFailed(e);
  }
  return {
    meta,
    endpoints: {
      authorizationEndpoint: meta.authorizationEndpoint,
      tokenEndpoint: meta.tokenEndpoint,
      resource: meta.resource,
      ...(meta.scopes && { scopes: meta.scopes }),
    },
  };
}

function buildManualOAuthClient(
  manual: { clientId: string; clientSecret?: string | undefined },
  auth: Extract<OAuthAuth, { type: "oauth_code" }>,
  endpoints: OAuthCodeEndpoints,
  meta: McpAuthMetadata | undefined,
  scopes: string[] | undefined,
): OAuthClientRecord {
  return {
    clientId: manual.clientId,
    ...(manual.clientSecret !== undefined && { clientSecret: manual.clientSecret }),
    authMethod:
      manual.clientSecret === undefined
        ? "none"
        : (auth.tokenAuthMethod ?? pickAuthMethod(meta?.authMethods, true)),
    authorizationEndpoint: endpoints.authorizationEndpoint,
    tokenEndpoint: endpoints.tokenEndpoint,
    ...(endpoints.resource !== undefined && { resource: endpoints.resource }),
    ...(meta && { issuer: meta.issuer }),
    ...(scopes && { scopes }),
  };
}

async function prepareOAuthWithFetch(
  host: ConnectorsHost,
  auth: OAuthAuth,
  endpoint: unknown,
  credential: unknown,
  publicUrl: string,
  fetch: ConnectorFetch,
): Promise<OAuthSetup> {
  const http: OAuthFetchOptions = { ...oauthHttpOptions(host.config.get()), fetch };
  if (auth.type === "oauth_client") {
    return prepareOAuthClientCredentials(auth, credential, http);
  }
  const manual = auth.client === "manual" ? parseOAuthClient(credential, false) : undefined;
  if (!manual && credential !== undefined && credential !== null) {
    throw fail(
      "credential",
      "With client dcr the client is registered automatically; omit credential or use client manual",
    );
  }
  const { meta, endpoints } = await resolveOAuthCodeEndpoints(auth, endpoint, http);
  const scopes = auth.scopes ?? endpoints.scopes;
  if (manual) {
    return { client: buildManualOAuthClient(manual, auth, endpoints, meta, scopes) };
  }
  if (!meta) throw fail("auth.client", "Dynamic client registration requires discovery mcp");
  try {
    const client = await registerClient(
      { ...meta, ...(scopes && { scopes }) },
      callbackUrl(publicUrl),
      http,
      productName(host.config.get()),
      auth.tokenAuthMethod,
    );
    return { client };
  } catch (e) {
    throw connectFailed(e);
  }
}

/**
 * Writes a connector credential (org credential requires `connectors.manage`; personal credential
 * requires `connectors.use` and writes only the caller's own credential). Routes org credentials
 * for OAuth connectors through client rotation.
 */
export async function setCredentialFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  ownership: "org" | "personal",
  value: unknown,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  if (ownership === "org") {
    const app = await readConnectorRow(host.db, orgId, connectorId);
    const auth = app.auth as unknown as ConnectorAuth;
    if (isOAuth(auth)) {
      await host.rotateOAuthClient(
        orgId,
        connectorId,
        actorAccountId,
        auth,
        app.endpoint,
        value,
        actorTokenId,
        auditDetail,
      );
      return;
    }
  }
  await host.setCredentialIn(
    orgId,
    connectorId,
    actorAccountId,
    ownership,
    value,
    actorTokenId,
    auditDetail,
  );
}

/** Org-locked static credential write for `setCredential`. */
export async function setCredentialInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  ownership: "org" | "personal",
  value: unknown,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<void> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(
    orgId,
    actorAccountId,
    ownership === "org" ? "connectors.manage" : "connectors.use",
  );
  const app = await readConnectorRow(t, orgId, connectorId, true);
  const auth = app.auth as unknown as ConnectorAuth;
  const owner: CredentialOwner =
    ownership === "org" ? { kind: "org" } : { kind: "user", accountId: actorAccountId };
  host.credentials.validate(auth, owner, value);
  const before = await host.setupOf(orgId, app);
  await host.credentials.setStatic(orgId, connectorId, auth, owner, value);
  // An org credential may move the derived setup (`needs_config` -> `ready`) every member sees.
  if (ownership === "org") publishCapabilities(host.hints, [orgId]);
  if (ownership === "org" && before === "needs_config") {
    // The org credential it lacked: now ready, so its tools follow (§5.2.1).
    await host.oweToolList(orgId, connectorId, "configured");
  } else if (ownership === "personal" && app.tools_synced_at === null) {
    // A personal connector with no tool list yet: the member's credential lists it.
    await host.oweToolList(orgId, connectorId, "connected", actorAccountId);
  }
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.credential.set",
    target: connectorId,
    detail: { ...auditDetail, type: auth.type, ownership },
  });
}

function buildRotatedOAuthClient(
  current: OAuthClientRecord,
  next: { clientId: string; clientSecret?: string | undefined },
  auth: OAuthAuth,
): OAuthClientRecord {
  const client: OAuthClientRecord = { ...current, clientId: next.clientId };
  delete client.clientSecret;
  if (next.clientSecret !== undefined) {
    client.clientSecret = next.clientSecret;
    client.authMethod =
      auth.tokenAuthMethod ??
      (current.authMethod === "none" ? "client_secret_basic" : current.authMethod);
  } else {
    client.authMethod = "none";
  }
  return client;
}

/**
 * Rotates or initializes the OAuth client (Ruling A18, org credential route, `connectors.manage`).
 * Client credentials connectors verify the new client by fetching a token before writing; a
 * connector with no client yet (`needs_config`) sets up its first client outside any transaction.
 */
export async function rotateOAuthClientFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  auth: OAuthAuth,
  endpoint: unknown,
  value: unknown,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  if (auth.type === "oauth_code" && auth.client !== "manual") {
    throw fail(
      "auth.client",
      "The OAuth client of this connector was registered automatically and cannot be replaced",
    );
  }
  const next = parseOAuthClient(value, auth.type === "oauth_client", "");
  const current = await host.credentials.oauthClient(orgId, connectorId);
  if (!current) {
    // Dynamic registration is refused above, so the public URL is never used here.
    const first = await host.prepareOAuth(auth, endpoint, next, "", {
      orgId,
      connectorId,
      accountId: actorAccountId,
    });
    await host.storeOAuthClient(
      orgId,
      connectorId,
      actorAccountId,
      auth,
      first.client,
      first.tokens,
      actorTokenId,
      auditDetail,
    );
    return;
  }
  const client = buildRotatedOAuthClient(current, next, auth);
  let tokens: OAuthTokenRecord | undefined;
  if (auth.type === "oauth_client") {
    try {
      tokens = await withConnectorEgress(
        host.egress,
        "oauth-setup",
        { orgId, connectorId, accountId: actorAccountId },
        (fetch) =>
          tokenRequest(
            client,
            {
              grant_type: "client_credentials",
              scope: (auth.scopes ?? client.scopes)?.join(" "),
            },
            { ...oauthHttpOptions(host.config.get()), fetch },
            { tokenTypes: auth.tokenTypes },
          ),
      );
    } catch (e) {
      throw connectFailed(e);
    }
  }
  await host.storeOAuthClient(
    orgId,
    connectorId,
    actorAccountId,
    auth,
    client,
    tokens,
    actorTokenId,
    auditDetail,
  );
}

/** Org-locked client (and token) persistence for `rotateOAuthClient`. */
export async function storeOAuthClientInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  auth: OAuthAuth,
  client: OAuthClientRecord,
  tokens: OAuthTokenRecord | undefined,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<void> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  const app = await readConnectorRow(t, orgId, connectorId, true);
  const before = await host.setupOf(orgId, app);
  await host.credentials.setOAuthClient(orgId, connectorId, client);
  if (tokens) await host.credentials.setOAuthTokens(orgId, connectorId, { kind: "org" }, tokens);
  // The org's client may move the derived setup (`needs_config` -> `ready`) every member sees.
  publishCapabilities(host.hints, [orgId]);
  // The client it lacked: now ready; a client credentials connector lists its tools with the org
  // token (an authorization-code one waits for a member's first connection, A16).
  if (before === "needs_config" && auth.ownership === "org") {
    await host.oweToolList(orgId, connectorId, "configured");
  }
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.credential.set",
    target: connectorId,
    detail: { ...auditDetail, type: auth.type, ownership: "org" },
  });
}

/**
 * Returns the OAuth client a member's connect flow starts with (`OAuthFlow.start`): the stored
 * client, or for a deferred `oauth_code` + `client: "dcr"` connector (plugin pages spec §5.2.1,
 * ruling R16), lazily registers one once across replicas under `connector-dcr:<connectorId>`.
 */
export async function clientForConnectFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  accountId: string,
): Promise<OAuthClientRecord | null> {
  const existing = await host.credentials.oauthClient(orgId, connectorId);
  if (existing) return existing;
  const app = await readConnectorRow(host.db, orgId, connectorId);
  const auth = app.auth as unknown as ConnectorAuth;
  if (auth.type !== "oauth_code" || auth.client !== "dcr") return null;
  const publicUrl = host.config.get().http.publicUrl;
  if (!publicUrl) throw publicUrlRequired();
  return host.locks.run(
    `connector-dcr:${connectorId}`,
    // One registration (discovery + DCR, each bounded by the 30 s OAuth timeout) per holder.
    { ttlMs: 90_000, waitMs: 90_000 },
    async () => {
      const again = await host.credentials.oauthClient(orgId, connectorId);
      if (again) return again;
      const { client } = await host.prepareOAuth(auth, app.endpoint, undefined, publicUrl, {
        orgId,
        connectorId,
        accountId,
      });
      const discovered = isObj(app.endpoint) ? app.endpoint.url : undefined;
      return host.storeRegisteredClientIn(orgId, connectorId, accountId, client, discovered);
    },
  );
}

/**
 * Org-locked persistence for lazy DCR registration in `clientForConnect`: first stored client wins;
 * returns null if auth or endpoint URL changed before the lock was acquired.
 */
export async function storeRegisteredClientInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  accountId: string,
  client: OAuthClientRecord,
  discoveredAt: unknown,
): Promise<OAuthClientRecord | null> {
  await host.orgLock.lock(orgId);
  const locked = await readConnectorRow(host.db, orgId, connectorId, true);
  const stored = await host.credentials.oauthClient(orgId, connectorId);
  if (stored) return stored;
  const auth = locked.auth as unknown as ConnectorAuth;
  if (auth.type !== "oauth_code" || auth.client !== "dcr") return null;
  if ((isObj(locked.endpoint) ? locked.endpoint.url : undefined) !== discoveredAt) return null;
  await host.credentials.setOAuthClient(orgId, connectorId, client);
  await audit(host.db, {
    actorAccountId: accountId,
    orgId,
    // The registered client is the connector's org-level input.
    action: "connector.credential.set",
    target: connectorId,
    detail: { type: "oauth_code", ownership: "org", registered: "dcr" },
  });
  return client;
}

/** Deletes the caller's own personal credential (`connectors.use`); succeeds even if already absent. */
export async function clearMyCredentialInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.use");
  const app = await readConnectorRow(t, orgId, connectorId);
  await host.credentials.clear(orgId, connectorId, { kind: "user", accountId: actorAccountId });
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.credential.cleared",
    target: connectorId,
    detail: {
      ...auditDetail,
      type: (app.auth as unknown as ConnectorAuth).type,
      ownership: "personal",
    },
  });
}
