import { basicClientAuth } from "../oauth/tokens.js";
import { injectionSecrets } from "../redact.js";
import { clientKey } from "./types.js";

function pushSecretValues(secrets: Set<string>, ...values: unknown[]): void {
  for (const v of values) {
    if (typeof v !== "string" || v === "") continue;
    // the value and the forms an injection carries it in (`Bearer`, query, percent-encoded)
    for (const s of injectionSecrets({ headers: { a: `Bearer ${v}` }, query: { q: v } })) {
      secrets.add(s);
    }
  }
}

function pushBasicSecret(secrets: Set<string>, user: string, password: string): void {
  const header = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  for (const s of injectionSecrets({ headers: { a: header } })) secrets.add(s);
}

function collectClientMaterial(
  secrets: Set<string>,
  value: Record<string, unknown>,
): string | null {
  // the client id is not a secret (a plugin check gets it); the secret and DCR token are
  const clientId = typeof value.clientId === "string" ? value.clientId : null;
  pushSecretValues(
    secrets,
    value.clientSecret,
    (value.registration as { accessToken?: unknown } | undefined)?.accessToken,
  );
  if (typeof value.clientId === "string" && typeof value.clientSecret === "string") {
    // as the token request sends it (both parts form-encoded), and as typed
    const header = basicClientAuth(value.clientId, value.clientSecret);
    for (const s of injectionSecrets({ headers: { a: header } })) secrets.add(s);
    pushBasicSecret(secrets, value.clientId, value.clientSecret);
  }
  return clientId;
}

function collectStaticMaterial(secrets: Set<string>, value: Record<string, unknown>): void {
  pushSecretValues(secrets, value.token, value.password);
  if (typeof value.username === "string" && typeof value.password === "string") {
    pushBasicSecret(secrets, value.username, value.password);
  }
  if (typeof value.headers === "object" && value.headers !== null) {
    const headers = Object.fromEntries(
      Object.entries(value.headers).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    for (const s of injectionSecrets({ headers })) secrets.add(s);
  }
}

/**
 * Collects all stored credential values of a connector (and its stored OAuth client id) in the
 * forms they are sent in, so setup check results can redact them without refreshing or writing.
 */
export async function collectConnectorCheckMaterial(
  keys: readonly { key: string }[],
  connectorId: string,
  readJson: (key: string) => Promise<unknown>,
): Promise<{ secrets: string[]; clientId: string | null }> {
  const secrets = new Set<string>();
  const oauthClientKey = clientKey(connectorId);
  let clientId: string | null = null;
  for (const row of keys) {
    const v = (await readJson(row.key)) as Record<string, unknown> | null;
    if (v === null || typeof v !== "object") continue;
    if (row.key === oauthClientKey) {
      const foundId = collectClientMaterial(secrets, v);
      if (foundId !== null) clientId = foundId;
    } else if (typeof v.access_token === "string") {
      pushSecretValues(secrets, v.access_token, v.refresh_token);
    } else {
      collectStaticMaterial(secrets, v);
    }
  }
  return { secrets: [...secrets], clientId };
}
