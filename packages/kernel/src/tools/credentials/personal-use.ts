import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import { canonicalJson } from "../canonical-json.js";
import {
  confirmConnectorDelegate,
  confirmPersonalActor,
  oauthAudience,
  type PersonalCredentialUse,
  staticCredentialAudience,
  verifyPersonalDestination,
} from "../oauth/delegated-use.js";
import type { OAuthClientRecord } from "../oauth/tokens.js";
import { type ConnectorAuth, CredentialMissing, type CredentialOwner } from "./types.js";

export interface PersonalUseDeps {
  db: KernelSchemaDb;
  extensions: ExtensionRegistry | undefined;
  oauthClient: (orgId: string, connectorId: string) => Promise<OAuthClientRecord | null>;
  recordPersonalUse: (
    orgId: string,
    accountId: string,
    connectorId: string | undefined,
    operation: PersonalCredentialUse["operation"],
    delegate?: { plugin: string; revision: string },
  ) => Promise<void>;
}

/** Verifies actor, destination, delegate, and OAuth client for personal credential use. */
export async function preparePersonalUse(
  deps: PersonalUseDeps,
  orgId: string,
  connectorId: string,
  auth: ConnectorAuth,
  owner: CredentialOwner,
  use: PersonalCredentialUse | undefined,
) {
  if (owner.kind === "org") return undefined;
  if (!use) {
    throw new ApiError("forbidden", "Personal credentials require a kernel-bound operation");
  }
  await confirmPersonalActor(deps.db, orgId, owner.accountId);
  const endpoint = await verifyPersonalDestination(deps.db, orgId, connectorId, auth, use);
  const delegate =
    use.operation !== "git"
      ? await confirmConnectorDelegate(deps.db, deps.extensions, orgId, use.connector)
      : undefined;
  const client = auth.type === "oauth_code" ? await deps.oauthClient(orgId, connectorId) : null;
  if (auth.type === "oauth_code" && !client) throw new CredentialMissing(connectorId, "org");
  return {
    audience: client ? { endpoint, binding: oauthAudience(endpoint, client) } : undefined,
    staticAudience: staticCredentialAudience(endpoint, auth),
    finish: async () => {
      await confirmPersonalActor(deps.db, orgId, owner.accountId);
      const current = await verifyPersonalDestination(deps.db, orgId, connectorId, auth, use);
      if (canonicalJson(current) !== canonicalJson(endpoint)) {
        throw new ApiError("oauth.audience_mismatch", "The credential destination changed");
      }
      if (client) {
        const currentClient = await deps.oauthClient(orgId, connectorId);
        if (
          !currentClient ||
          oauthAudience(current, currentClient) !== oauthAudience(endpoint, client)
        ) {
          throw new CredentialMissing(connectorId, "personal", "oauth.reconnect_required");
        }
      }
      if (use.operation !== "git") {
        await confirmConnectorDelegate(deps.db, deps.extensions, orgId, use.connector);
      }
      await deps.recordPersonalUse(orgId, owner.accountId, connectorId, use.operation, delegate);
    },
  };
}
