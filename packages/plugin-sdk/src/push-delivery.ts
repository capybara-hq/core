import { createHash } from "node:crypto";
import { z } from "zod";
import { sortedJson } from "./credential-placement.js";
import { isCanonicalSecretOrigin } from "./secret-reference.js";

/** The literal value in the reviewed path segment or JSON body slot. */
export const PUSH_TOKEN_PLACEHOLDER = "__CAPYBARA_PUSH_TOKEN__";
/** The reviewed path segment filled from Google's service-account project ID. */
export const PUSH_PROJECT_PLACEHOLDER = "__CAPYBARA_PUSH_PROJECT__";

const segment = /^(?!\.{1,2}$)[a-zA-Z0-9._~:-]+$/;
const field = z
  .string()
  .max(160)
  .regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/)
  .refine((value) => value.split(".").every(safeKey));

function safeKey(key: string) {
  return key !== "" && !["__proto__", "constructor", "prototype"].includes(key);
}

export function pushPointer(pointer: string): string[] {
  return pointer
    .slice(1)
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

const pointer = z
  .string()
  .max(256)
  .regex(/^(?:\/(?:[^~/]|~[01])+){1,12}$/u)
  .refine((value) => pushPointer(value).every(safeKey));
const path = z
  .string()
  .max(2048)
  .refine(
    (value) =>
      value.startsWith("/") &&
      value
        .slice(1)
        .split("/")
        .every((part) => segment.test(part)),
  );
const origin = z.string().refine(isCanonicalSecretOrigin);
const purpose = z.strictObject({
  en: z.string().trim().min(1).max(500),
  zh: z.string().trim().min(1).max(500),
});
const endpoint = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    origin,
    method: z.literal("POST"),
    path,
    token: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("path-segment") }),
      z.strictObject({ kind: z.literal("body-field"), pointer }),
    ]),
    credential: z.discriminatedUnion("scheme", [
      z.strictObject({ scheme: z.literal("bearer"), field }),
      z.strictObject({ scheme: z.literal("basic"), userField: field, passwordField: field }),
      z.strictObject({
        scheme: z.literal("apns-provider-token"),
        privateKeyField: field,
        teamIdField: field,
        keyIdField: field,
      }),
      z.strictObject({
        scheme: z.literal("google-service-account"),
        accountField: field,
        exchange: z.strictObject({
          origin,
          path: path.refine(
            (value) =>
              !value.includes(PUSH_TOKEN_PLACEHOLDER) && !value.includes(PUSH_PROJECT_PLACEHOLDER),
          ),
          scope: z
            .string()
            .url()
            .max(512)
            .regex(/^https:\/\/[^\s]+$/),
        }),
      }),
    ]),
    purpose,
  })
  .refine(({ path, token, credential }) => {
    const segments = path.split("/");
    const validMarker = (marker: string, count: number) =>
      segments.filter((part) => part.includes(marker)).length === count &&
      segments.filter((part) => part === marker).length === count;
    return (
      validMarker(PUSH_TOKEN_PLACEHOLDER, token.kind === "path-segment" ? 1 : 0) &&
      validMarker(PUSH_PROJECT_PLACEHOLDER, credential.scheme === "google-service-account" ? 1 : 0)
    );
  });

export const pushDeliveryEndpointsSchema = z
  .array(endpoint)
  .min(1)
  .max(32)
  .refine((items) => new Set(items.map(({ id }) => id)).size === items.length);

/** One reviewed destination and credential policy for isolated push delivery. */
export type PushDeliveryEndpoint = z.infer<typeof endpoint>;

/** Deployment fields that supply the endpoint credential. */
export function pushCredentialFields(credential: PushDeliveryEndpoint["credential"]): {
  path: string;
  secret: boolean;
}[] {
  const secret = (path: string) => ({ path, secret: true });
  const publicOrSecret = (path: string) => ({ path, secret: false });
  switch (credential.scheme) {
    case "bearer":
      return [secret(credential.field)];
    case "basic":
      return [publicOrSecret(credential.userField), secret(credential.passwordField)];
    case "apns-provider-token":
      return [
        publicOrSecret(credential.teamIdField),
        publicOrSecret(credential.keyIdField),
        secret(credential.privateKeyField),
      ];
    case "google-service-account":
      return [secret(credential.accountField)];
  }
}

/** Permission families enforced by the host push broker. */
export const PUSH_DELIVERY_KEY_PREFIXES = [
  "permissions.net.bearer:push-delivery:",
  "permissions.net.basic:push-delivery:",
  "permissions.net.apns-provider-token:push-delivery:",
  "permissions.net.google-service-account:push-delivery:",
  "permissions.net.google-service-account:push-exchange:",
] as const;

export function pushDeliveryKey({ purpose: _purpose, ...policy }: PushDeliveryEndpoint): string {
  const digest = createHash("sha256").update(sortedJson(policy)).digest("hex");
  return `permissions.net.${policy.credential.scheme}:push-delivery:${policy.id}:${digest}`;
}

export function pushExchangeKey(item: PushDeliveryEndpoint): string | undefined {
  if (item.credential.scheme !== "google-service-account") return;
  const digest = createHash("sha256").update(sortedJson(item.credential)).digest("hex");
  return `permissions.net.google-service-account:push-exchange:${item.id}:${digest}`;
}
