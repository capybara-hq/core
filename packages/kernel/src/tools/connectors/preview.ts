import { type Connector, connectorToolKey, ToolError } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import { type ConnectorAuth, type CredentialOwner, isOAuth } from "../credentials.js";
import { snapshot, type ToolDrift, type ToolIssue } from "../drift.js";
import { deriveSlug, isValidSlug, SLUG_RULE } from "../naming.js";
import { policyFromAnnotations } from "../registry.js";
import { assertKindAvailable, fail, parseEndpoint } from "./helpers.js";
import type {
  ConnectorPreview,
  ConnectorsHost,
  PreviewConnectorInput,
  ToolPreview,
} from "./types.js";

/** Placeholder slug used to build tool keys during preview when no slug can be derived. */
const PREVIEW_SLUG = "app";

/** Maximum characters of a `ToolError` message carried into a preview `inspect` failure. */
const MAX_INSPECT_DETAIL = 500;

type PreviewInject = Parameters<ToolDrift["listTools"]>[3];

function resolvePreviewSlug(input: PreviewConnectorInput): string {
  if (input.slug !== undefined) {
    if (!isValidSlug(input.slug)) throw fail("slug", SLUG_RULE);
    return input.slug;
  }
  if (input.name !== undefined) {
    return deriveSlug(input.name) ?? PREVIEW_SLUG;
  }
  return PREVIEW_SLUG;
}

function buildStaticPreviewInject(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string | undefined,
  auth: Exclude<ConnectorAuth, { type: "none" | "oauth_code" | "oauth_client" }>,
  credential: unknown,
): PreviewInject {
  // Validate ownership from the installer's perspective: org-owned vs personal.
  const owner: CredentialOwner =
    auth.ownership === "org" ? { kind: "org" } : { kind: "user", accountId: "preview" };
  host.credentials.validate(auth, owner, credential);
  const secret = credential;
  return async (delegate) => {
    if (auth.ownership === "org") {
      return host.credentials.injectionFor("preview", auth, secret);
    }
    if (actorAccountId === undefined) {
      throw new ApiError("forbidden", "Personal preview requires an acting account");
    }
    return host.credentials.setupInjection(
      orgId,
      actorAccountId,
      delegate,
      undefined,
      auth,
      secret,
    );
  };
}

function resolvePreviewAuth(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string | undefined,
  auth: ConnectorAuth | undefined,
  credential: unknown,
): { inject: PreviewInject | undefined; oauthClient: boolean } {
  const hasCredential = credential !== undefined && credential !== null;
  if (auth === undefined) {
    if (hasCredential) throw fail("credential", "Provide auth together with credential");
    return { inject: undefined, oauthClient: false };
  }
  if (auth.type === "none") {
    if (hasCredential) throw fail("credential", "Auth type none takes no credential");
    return { inject: async () => ({ headers: {} }), oauthClient: false };
  }
  if (!isOAuth(auth)) {
    if (!hasCredential) return { inject: undefined, oauthClient: false };
    return {
      inject: buildStaticPreviewInject(host, orgId, actorAccountId, auth, credential),
      oauthClient: false,
    };
  }
  return { inject: undefined, oauthClient: auth.type === "oauth_client" && hasCredential };
}

async function inspectConnectorEndpoint(
  connector: Connector,
  endpoint: unknown,
  orgId: string,
  timeoutMs: number,
): Promise<Awaited<ReturnType<NonNullable<Connector["inspect"]>>> | undefined> {
  if (!connector.inspect) return undefined;
  try {
    return await connector.inspect({
      endpoint,
      signal: AbortSignal.timeout(timeoutMs),
      orgId,
    });
  } catch (e) {
    if (e instanceof ToolError) {
      throw new ApiError(
        "connector.connect_failed",
        `Could not read the connector description: ${e.message.slice(0, MAX_INSPECT_DETAIL)}`,
      );
    }
    const name = e instanceof Error ? e.name : "Error";
    throw new ApiError(
      "connector.connect_failed",
      `Could not read the connector description (${name})`,
    );
  }
}

/**
 * Previews a connector (Ruling A20, for the install wizard): validates the connector, endpoint,
 * and credential shape, reads the endpoint description with `connector.inspect` (auth hints and
 * operations), and lists tools when it can authenticate (static credentials, client credentials
 * token, or auth none). Writes nothing and never runs dynamic OAuth registration.
 */
export async function previewConnectorFlow(
  host: ConnectorsHost,
  orgId: string,
  input: PreviewConnectorInput,
  actorAccountId?: string,
): Promise<ConnectorPreview> {
  // When custom connectors are disabled at deployment level, refuse connecting to arbitrary endpoints.
  await assertCustomAllowed(host.db, "customConnectors");
  await assertKindAvailable(host, orgId, input.connector);
  const endpoint = parseEndpoint(host.registry, input.connector, input.endpoint);
  const connector = host.registry.findConnector(input.connector);
  if (!connector) throw fail("connector", `Unknown connector "${input.connector}"`);
  const slug = resolvePreviewSlug(input);

  // Check the credential shape before making any outbound call.
  const auth = input.auth;
  const credential = input.credential ?? undefined;
  let { inject, oauthClient } = resolvePreviewAuth(host, orgId, actorAccountId, auth, credential);

  const timeoutMs = host.config.get().tools.timeoutMs;
  const inspection = await inspectConnectorEndpoint(connector, endpoint, orgId, timeoutMs);

  if (oauthClient && auth?.type === "oauth_client") {
    const oauth = await host.prepareOAuth(
      auth,
      endpoint,
      credential,
      host.config.get().http.publicUrl ?? "",
      { orgId, accountId: actorAccountId },
    );
    const token = oauth.tokens?.access_token;
    if (token) inject = async () => host.credentials.injectionFor("preview", auth, { token });
  }

  let tools: ToolPreview[] | null = null;
  let issues: ToolIssue[] = [];
  if (inject) {
    const listed = await host.drift.listTools(orgId, input.connector, endpoint, inject, {
      preview: true,
    });
    const snap = snapshot(slug, listed.specs, listed.resources);
    issues = snap.issues;
    tools = snap.rows.map((r) => ({
      name: r.name,
      key: connectorToolKey(slug, r.name),
      description: r.spec.description,
      inputSchema: r.spec.inputSchema,
      annotations: r.spec.annotations ?? null,
      defaultPolicy: policyFromAnnotations(r.spec.annotations),
      issue: r.issue,
      source: r.source,
    }));
  }
  return {
    tools,
    issues,
    authHints: inspection?.authHints ?? [],
    ...(inspection?.operations !== undefined && { operations: inspection.operations }),
  };
}
