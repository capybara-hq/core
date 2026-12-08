import { createPrivateKey, sign } from "node:crypto";
import type { PushDeliveryEndpoint } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { getPath } from "../../config/fields.js";
import { bearerValue } from "../../ctx/credential-placement.js";
import { IsolatedRpcError } from "./rpc-frame.js";

const GOOGLE_MARGIN_MS = 30_000;
const APNS_TTL_MS = 40 * 60_000;
const USER_VALUE_LIMIT = 16 * 1024;

function refused(): never {
  throw new IsolatedRpcError("refused");
}

function field(config: unknown, path: string): string {
  const value = getPath(config, path);
  if (typeof value !== "string" || value === "" || Buffer.byteLength(value) > USER_VALUE_LIMIT)
    return refused();
  return value;
}

/** APNs deployments already accept multiline, single-line, and env-escaped PKCS#8 keys. */
function apnsPem(value: string) {
  const content = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec(
    value.replaceAll("\\n", "\n").trim(),
  )?.[1];
  if (!content) return refused();
  const lines = content.replace(/\s+/g, "").match(/.{1,64}/g);
  if (!lines) return refused();
  return ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----", ""].join("\n");
}

function signed(
  alg: "ES256" | "RS256",
  pem: string,
  claims: Record<string, string | number>,
  kid?: string,
) {
  const key = createPrivateKey(pem);
  if (
    alg === "ES256"
      ? key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
      : key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    return refused();
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${part({ alg, typ: "JWT", ...(kid && { kid }) })}.${part(claims)}`;
  const signature = sign(
    "sha256",
    Buffer.from(input),
    alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key,
  );
  return `${input}.${signature.toString("base64url")}`;
}

function validProjectId(value: string): boolean {
  const parts = value.split(":");
  const id = parts.at(-1) ?? "";
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(id)) return false;
  if (parts.length === 1) return true;
  const domain = parts[0] ?? "";
  return (
    parts.length === 2 &&
    domain.length <= 253 &&
    domain.includes(".") &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

const accountSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().max(284).refine(validProjectId),
  client_email: z.email().max(254),
  private_key: z.string().min(1).max(USER_VALUE_LIMIT),
  private_key_id: z.string().max(256).optional(),
});

const oauthReply = z.object({
  access_token: z.string(),
  expires_in: z.number().int().positive(),
  token_type: z.string().refine((value) => value.toLowerCase() === "bearer"),
});

type Derived = { value: string; ttlMs: number; reflected?: string[] };

export type PushFetch = <T>(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  consume: (response: Response) => Promise<T>,
) => Promise<T>;

export function pushCredential(
  declaration: PushDeliveryEndpoint["credential"],
  config: unknown,
  fetch: PushFetch,
  now: () => number,
):
  | { value: string; reflected: string[] }
  | { derive(signal: AbortSignal): Promise<Derived>; reflected: string[]; project?: string } {
  switch (declaration.scheme) {
    case "bearer": {
      const value = bearerValue(field(config, declaration.field));
      return { value, reflected: [value] };
    }
    case "basic": {
      const user = field(config, declaration.userField);
      const password = field(config, declaration.passwordField);
      if (user.includes(":") || /\p{Cc}/u.test(user + password)) return refused();
      const wire = `${user}:${password}`;
      return {
        value: bearerValue(Buffer.from(wire).toString("base64")),
        reflected: [user, password, wire],
      };
    }
    case "apns-provider-token": {
      const privateKey = field(config, declaration.privateKeyField);
      const pem = apnsPem(privateKey);
      const team = field(config, declaration.teamIdField);
      const kid = field(config, declaration.keyIdField);
      if (!/^[A-Z0-9]{10}$/.test(team) || !/^[A-Z0-9]{10}$/.test(kid)) return refused();
      return {
        reflected: [privateKey, pem],
        async derive(signal) {
          signal.throwIfAborted();
          return {
            value: signed("ES256", pem, { iss: team, iat: Math.floor(now() / 1000) }, kid),
            ttlMs: APNS_TTL_MS,
          };
        },
      };
    }
    case "google-service-account": {
      const source = field(config, declaration.accountField);
      const account = accountSchema.parse(JSON.parse(source));
      const { origin, path, scope } = declaration.exchange;
      // The reviewed declaration supplies both the HTTP destination and assertion audience.
      const audience = origin + path;
      return {
        project: account.project_id,
        reflected: [
          source,
          account.private_key,
          account.client_email,
          account.private_key_id ?? "",
          account.project_id,
          encodeURIComponent(account.project_id),
        ],
        async derive(signal) {
          signal.throwIfAborted();
          const iat = Math.floor(now() / 1000);
          const assertion = signed(
            "RS256",
            account.private_key,
            {
              iss: account.client_email,
              scope,
              aud: audience,
              iat,
              exp: iat + 3600,
            },
            account.private_key_id,
          );
          const body = new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion,
          });
          return fetch(
            audience,
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body,
              signal,
            },
            async (response) => {
              if (!response.ok) return refused();
              const result = oauthReply.parse(await response.json());
              const ttlMs = Math.min(result.expires_in, 24 * 60 * 60) * 1000 - GOOGLE_MARGIN_MS;
              return { value: bearerValue(result.access_token), ttlMs, reflected: [assertion] };
            },
          );
        },
      };
    }
  }
}
