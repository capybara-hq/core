import { z } from "zod";
import { ownMetaInto, withMeta } from "./field-meta.js";

/**
 * The JSON Schema keyword that marks an endpoint field as a credential origin (what
 * {@link credentialOrigin} becomes in {@link connectorEndpointJsonSchema}).
 */
export const CREDENTIAL_ORIGIN_KEYWORD = "x-capybara-credential-origin";

/**
 * Marks a URL field of a connector's `endpointSchema` as a credential origin (zod meta
 * `{ credentialOrigin: true }`): the kernel attaches the connection's credential only to requests
 * whose scheme, host and port equal the origin of one of these fields' values. A field without the
 * mark never receives credentials (an OpenAPI document URL, for example), and an endpoint with no
 * marked field set cannot use credentials. The binding is part of the reviewed package and its value
 * is set by an administrator, never computed by plugin code.
 */
export function credentialOrigin<T extends z.ZodTypeAny>(schema: T): T {
  return withMeta(schema, "credentialOrigin", true);
}

type JsonSchema = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A connector's `endpointSchema` as JSON Schema (the input side): the {@link credentialOrigin} mark
 * becomes `"x-capybara-credential-origin": true`. The isolated tier registers this form, and both
 * tiers derive the credential origins from it with {@link credentialOrigins}.
 */
export function connectorEndpointJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  return z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    override: (ctx) => {
      const js = ctx.jsonSchema as JsonSchema;
      // the mark as the schema's own zod recorded it: the converting zod may be another instance
      ownMetaInto(js, ctx.zodSchema as unknown as z.ZodTypeAny);
      if (js.credentialOrigin === true) js[CREDENTIAL_ORIGIN_KEYWORD] = true;
      delete js.credentialOrigin;
    },
  }) as JsonSchema;
}

/** Whether a property's schema (or a branch of its `anyOf` / `oneOf`) carries the mark. */
function marked(node: unknown): boolean {
  if (!isObject(node)) return false;
  if (node[CREDENTIAL_ORIGIN_KEYWORD] === true) return true;
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.some(marked)) return true;
  }
  return false;
}

/** The object schemas a property's schema allows (itself, or the branches of a union). */
function objectSchemas(node: unknown): Record<string, unknown>[] {
  if (!isObject(node)) return [];
  const out = isObject(node.properties) ? [node] : [];
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches)) for (const branch of branches) out.push(...objectSchemas(branch));
  }
  return out;
}

/** The dotted paths of the marked fields, for an actionable error naming what to set. */
export function credentialOriginFields(schema: JsonSchema): string[] {
  const out: string[] = [];
  const walk = (node: unknown, prefix: string, depth: number) => {
    if (depth > 8) return;
    for (const object of objectSchemas(node)) {
      for (const [name, property] of Object.entries(object.properties as JsonSchema)) {
        const path = prefix ? `${prefix}.${name}` : name;
        if (marked(property)) out.push(path);
        else walk(property, path, depth + 1);
      }
    }
  };
  walk(schema, "", 0);
  return [...new Set(out)];
}

/**
 * Whether a property's schema (or a branch of a union) is a URL field: one marked as a credential
 * origin, or a string of JSON Schema `format: "uri"` (what `z.url()` becomes).
 */
function urlField(node: unknown): boolean {
  if (!isObject(node)) return false;
  if (node[CREDENTIAL_ORIGIN_KEYWORD] === true || node.format === "uri") return true;
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.some(urlField)) return true;
  }
  return false;
}

/**
 * The origins of the values of the fields `field` selects: each value that is an http or https URL
 * without user info gives its origin (`scheme://host[:port]`, the URL standard's serialization).
 */
function originsOf(
  schema: JsonSchema,
  endpoint: unknown,
  field: (node: unknown) => boolean,
): string[] {
  const out = new Set<string>();
  const walk = (node: unknown, value: unknown, depth: number) => {
    if (depth > 8 || !isObject(value)) return;
    for (const object of objectSchemas(node)) {
      for (const [name, property] of Object.entries(object.properties as JsonSchema)) {
        if (!Object.hasOwn(value, name)) continue;
        const item = value[name];
        if (!field(property)) {
          walk(property, item, depth + 1);
          continue;
        }
        if (typeof item !== "string") continue;
        let url: URL;
        try {
          url = new URL(item);
        } catch {
          continue;
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") continue;
        if (url.username !== "" || url.password !== "") continue;
        out.add(url.origin);
      }
    }
  };
  walk(schema, endpoint, 0);
  return [...out];
}

/**
 * The credential origins of a validated endpoint: the origin (`scheme://host[:port]`, the URL
 * standard's serialization) of each marked field's value that is an http or https URL without
 * user info. Requests are matched against these exactly: no suffix or subdomain matching.
 */
export function credentialOrigins(schema: JsonSchema, endpoint: unknown): string[] {
  return originsOf(schema, endpoint, marked);
}

/**
 * The destination origins of a validated endpoint: the origin of each URL field's value, the
 * fields marked {@link credentialOrigin} and the other string fields of format `uri` (what
 * `z.url()` becomes; an OpenAPI `specUrl`, say), for http or https values without user info. An
 * isolated connector session may send requests to these origins (matched exactly, as credential
 * origins are); the kernel's network rules (private addresses, plain http, redirects) still apply.
 */
export function connectorEndpointOrigins(schema: JsonSchema, endpoint: unknown): string[] {
  return originsOf(schema, endpoint, urlField);
}
