import { createHash } from "node:crypto";
import { z } from "zod";
import { isCanonicalSecretOrigin } from "./secret-reference.js";
import { sortedJson } from "./sorted-json.js";
import { VENDOR_REGION_PROFILES, type VendorRegionProfile } from "./vendor-region.js";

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

/**
 * The provider operations a credential placement can serve. Each is one kernel call whose
 * isolated invocation may claim references; the kernel bounds each with its own request budget.
 */
export const CREDENTIAL_OPERATIONS = [
  "directory.listMembers",
  "web-search.search",
  "web-fetch.fetch",
  "model-provider.listModels",
  "model-provider.stream",
  "model-provider.embed",
  "model-provider.generateImage",
] as const;

/** One of {@link CREDENTIAL_OPERATIONS}. */
export type CredentialOperationName = (typeof CREDENTIAL_OPERATIONS)[number];

const base = z.strictObject({
  platformCredential: z.literal(true).optional(),
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  operation: z.enum(CREDENTIAL_OPERATIONS),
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
    base.extend({
      scheme: z.literal("bearer"),
      field,
      placement,
      destination: z.union([
        destination,
        z.strictObject({ kind: z.literal("model-endpoint"), field }),
        z.strictObject({
          kind: z.literal("vendor-region"),
          profile: z.enum(VENDOR_REGION_PROFILES),
        }),
      ]),
    }),
    base.extend({
      scheme: z.literal("credential-exchange"),
      exchange,
      placement: z.strictObject({ kind: z.literal("bearer") }),
    }),
  ])
  .refine((value) => {
    if (value.operation.startsWith("model-provider.")) {
      // Catalog discovery has no resolved model from which to select an endpoint.
      return (
        !value.platformCredential &&
        value.scheme === "bearer" &&
        value.placement.kind !== "body-field" &&
        (value.destination.kind !== "model-endpoint" ||
          value.operation !== "model-provider.listModels")
      );
    }
    if (value.platformCredential) {
      const exact = (path: string) => !path.endsWith("/") && !path.includes("//");
      if (value.destination.kind !== "config-url" || !exact(value.pathPrefix)) return false;
      if (
        value.scheme === "credential-exchange" &&
        (value.exchange.destination.kind !== "config-url" ||
          value.exchange.destination.field !== value.destination.field ||
          !exact(value.exchange.path))
      )
        return false;
    }
    return (
      value.destination.kind !== "model-endpoint" &&
      value.destination.kind !== "vendor-region" &&
      (value.placement.kind !== "body-field" || value.method === "POST")
    );
  });

export const credentialPlacementsSchema = z
  .array(credentialPlacement)
  .min(1)
  .max(32)
  .refine((list) => new Set(list.map(({ id }) => id)).size === list.length);

/**
 * A reviewed origin or a destination from effective config. A model-endpoint field holds
 * an array of named endpoints (name, baseUrl, models). The kernel matches the resolved
 * model id to one endpoint and indexes the placement's secret record by the same name.
 * The child supplies no endpoint selector. A vendor-region destination (model operations only) is
 * the origin a fixed profile ({@link VENDOR_REGION_PROFILES}) derives from region fields in the
 * same effective config; its path prefix is relative to the profile's base prefix.
 */
export type CredentialDestination =
  | { kind: "origin"; origin: string }
  | { kind: "config-url"; field: string }
  | { kind: "model-endpoint"; field: string }
  | { kind: "vendor-region"; profile: VendorRegionProfile };

/** The host's request slot for a resolved credential. */
export type CredentialPlacement =
  | { kind: "bearer" }
  | { kind: "named-header"; name: string }
  | { kind: "body-field"; path: string[] };

/** A config-backed credential and the exact invocation and request policy that can use it. */
export type CredentialPlacementDeclaration = {
  /**
   * Request separate super-admin consent to use platform-only credentials in an org operation.
   * Requires platform-only inputs and a public platform-only config URL. The method and pathPrefix
   * match exactly, without query or redirect. An exchange uses a separate POST on the same URL
   * field. Both paths must be non-root literals without trailing slashes, wildcards, dot segments
   * or escapes.
   * Omit for override-level inputs. Model operations cannot opt in.
   */
  platformCredential?: true | undefined;
  id: string;
  operation: CredentialOperationName;
  destination: CredentialDestination;
  pathPrefix: string;
  method: "GET" | "POST";
  purpose: { en: string; zh: string };
} & (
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
    const point = policy.operation.split(".")[0];
    return `permissions.net.credential-exchange:body-field:${point}:${policy.id}:bearer:${digest}`;
  }
  return `permissions.net.${policy.scheme}:${policy.placement.kind}:${policy.id}:${digest}`;
}

/**
 * Validate a placement against the deployment schema. The lookup resolves nested field ownership
 * from its top-level key and the root. Returns a diagnostic without values, or undefined on success.
 * Model provider fields have a separate policy enforced by the model host.
 */
export function credentialPlacementConfigError(
  item: CredentialPlacementDeclaration,
  lookup: (path: string) => { secret: boolean; platformOnly: boolean } | undefined,
): string | undefined {
  if (!credentialPlacement.safeParse(item).success) return "Invalid credential placement policy";
  if (item.operation.startsWith("model-provider.")) return;
  const platform = item.platformCredential === true;
  const inputs =
    item.scheme === "bearer" ? [item.field] : item.exchange.fields.map((f) => f.configField);
  let secret = false;
  for (const path of inputs) {
    const field = lookup(path);
    if (!field || field.platformOnly !== platform)
      return `Credential input ${path} must be a declared ${platform ? "platform-only" : "override-level"} field`;
    secret ||= field.secret;
  }
  if (!secret) return "Credential placement requires a secret input";
  const destinations =
    item.scheme === "bearer" ? [item.destination] : [item.destination, item.exchange.destination];
  for (const target of destinations) {
    if (target.kind !== "config-url") continue;
    const field = lookup(target.field);
    if (!field || field.secret || (platform && !field.platformOnly))
      return "Credential destination requires a public configuration field with compatible ownership";
  }
}
