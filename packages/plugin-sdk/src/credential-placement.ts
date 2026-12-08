import { createHash } from "node:crypto";
import { z } from "zod";
import { isCanonicalSecretOrigin } from "./secret-reference.js";

const fieldSegment = /^(?!__proto__$|prototype$|constructor$)[a-zA-Z0-9_-]{1,63}$/;
const field = z
  .string()
  .max(160)
  .refine((value) => value.split(".").every((part) => fieldSegment.test(part)));
const bodyPath = z.array(z.string().regex(fieldSegment)).min(1).max(8);
const path = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\/(?!\/)[a-zA-Z0-9/_~.-]*$/)
  .refine((value) => !value.split("/").some((part) => part === "." || part === ".."));
const headerName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,63}$/)
  .refine(
    (name) =>
      !/^(?:authorization|proxy-.+|cookie2?|set-cookie2?|host|forwarded|x-forwarded-.+|content-.+|connection|transfer-encoding|upgrade|te|trailer)$/.test(
        name,
      ),
  );

const destination = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("origin"), origin: z.string().refine(isCanonicalSecretOrigin) }),
  z.strictObject({ kind: z.literal("config-url"), field }),
]);

const placement = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bearer") }),
  z.strictObject({ kind: z.literal("named-header"), name: headerName }),
  z.strictObject({ kind: z.literal("body-field"), path: bodyPath }),
]);

const base = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  operation: z.enum(["directory.listMembers", "web-search.search"]),
  destination,
  pathPrefix: path,
  method: z.enum(["GET", "POST"]),
  purpose: z.strictObject({
    en: z.string().trim().min(1).max(500),
    zh: z.string().trim().min(1).max(500),
  }),
});
const exchange = z
  .strictObject({
    destination,
    path,
    fields: z
      .array(z.strictObject({ name: z.string().regex(fieldSegment), configField: field }))
      .min(1)
      .max(16),
    tokenPath: bodyPath,
    expiresInPath: bodyPath,
    successCodePath: bodyPath.optional(),
  })
  .refine((value) => new Set(value.fields.map(({ name }) => name)).size === value.fields.length);

const credentialPlacement = z
  .discriminatedUnion("scheme", [
    base.extend({ scheme: z.literal("bearer"), field, placement }),
    base.extend({
      scheme: z.literal("credential-exchange"),
      exchange,
      placement: z.strictObject({ kind: z.literal("bearer") }),
    }),
  ])
  .refine((value) => value.placement.kind !== "body-field" || value.method === "POST");

export const credentialPlacementsSchema = z
  .array(credentialPlacement)
  .min(1)
  .max(32)
  .refine((list) => new Set(list.map(({ id }) => id)).size === list.length);

/** A reviewed literal origin or a URL taken from the invocation's effective config. */
export type CredentialDestination =
  | { kind: "origin"; origin: string }
  | { kind: "config-url"; field: string };

/** The host's request slot for a resolved credential. */
export type CredentialPlacement =
  | { kind: "bearer" }
  | { kind: "named-header"; name: string }
  | { kind: "body-field"; path: string[] };

interface CredentialOperation {
  id: string;
  operation: "directory.listMembers" | "web-search.search";
  destination: CredentialDestination;
  pathPrefix: string;
  method: "GET" | "POST";
  purpose: { en: string; zh: string };
}

/** A config-backed credential and the exact invocation and request policy that can use it. */
export type CredentialPlacementDeclaration = CredentialOperation &
  (
    | { scheme: "bearer"; field: string; placement: CredentialPlacement }
    | {
        scheme: "credential-exchange";
        placement: { kind: "bearer" };
        exchange: {
          destination: CredentialDestination;
          path: string;
          fields: { name: string; configField: string }[];
          tokenPath: string[];
          expiresInPath: string[];
          successCodePath?: string[] | undefined;
        };
      }
  );

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${sortedJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const CREDENTIAL_PLACEMENT_KEY_PREFIXES = [
  "permissions.net.bearer:",
  "permissions.net.credential-exchange:",
] as const;

/** Include the immutable request policy in the key, so edits require a fresh review. */
export function credentialPlacementKey({
  purpose: _purpose,
  ...policy
}: CredentialPlacementDeclaration): string {
  const digest = createHash("sha256").update(sortedJson(policy)).digest("hex");
  if (policy.scheme === "credential-exchange") {
    // Like identity-source, the first slot names the exchange placement. The directory declaration
    // ID identifies the reviewed endpoint and `bearer` names the final API request's placement.
    return `permissions.net.credential-exchange:body-field:directory:${policy.id}:bearer:${digest}`;
  }
  return `permissions.net.${policy.scheme}:${policy.placement.kind}:${policy.id}:${digest}`;
}
