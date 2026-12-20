import {
  CREDENTIAL_ORIGIN_KEYWORD,
  credentialPlacementConfigError,
  DEVICE_ENGINE_KEY_PREFIX,
  DIAL_IN_KEY_PREFIX,
  extensionPointRefs,
  ISOLATED_EXTENSION_POINTS,
  ISOLATED_SURFACE_SINCE,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type PluginExtensionSection,
  pushCredentialFields,
  type StaticExtensionManifest,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { configFields, unreachableSecrets } from "../../config/fields.js";
import { declaresVendorRow } from "../../net/model-routes.js";
import type { OfficialNpmRevision } from "../../packages/official-publisher.js";
import { UNTRUSTED_SCHEMA_MAX_BYTES } from "../../tools/validate.js";
import { identitySourceShapeFits } from "../execution-realm.js";
import { fieldLevels, pathLevel } from "../org-levels.js";
import { permissionSetOfSection } from "../package.js";
import { permissionKeys } from "../permission-set.js";
import { e2bConfigShapeFits } from "./e2b-config.js";

const publisherProof = z.object({
  checked: z.literal(true),
  policyVersion: z.literal(1),
  repository: z.literal("https://github.com/capybara-hq/plugins"),
  workflow: z.literal(".github/workflows/release.yml"),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.object({
    name: z.string().regex(/^@capybara-hq\/plugin-[a-z0-9][a-z0-9-]*$/),
    version: z.string(),
    integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
  }),
});

/** The proof is a kernel-written record of verification at import or upgrade. */
export function isTrustedPublisherRevision(proof: unknown, expected: OfficialNpmRevision): boolean {
  const result = publisherProof.safeParse(proof);
  if (!result.success) return false;
  const { revision } = result.data;
  return (
    revision.name === expected.name &&
    revision.version === expected.version &&
    revision.integrity === expected.integrity
  );
}

const object = (input: unknown): Record<string, unknown> => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return unsupported();
  return input as Record<string, unknown>;
};

function unsupported(): never {
  throw new Error("Unsupported isolated extension config schema");
}

const ANNOTATIONS = new Set([
  "type",
  "$schema",
  "title",
  "description",
  "purpose",
  "default",
  "secret",
  "platformOnly",
  "x-secret",
  "x-platform-only",
  "x-hot",
  "x-ui",
]);

/**
 * A connector endpoint schema (`endpoint` subset) also carries the credential-origin mark and
 * string maps (`z.record(z.string(), …)`: string `propertyNames` and an `additionalProperties`
 * schema).
 */
const ENDPOINT_ANNOTATIONS = new Set([CREDENTIAL_ORIGIN_KEYWORD]);

const KEYWORDS: Record<string, readonly string[]> = {
  object: ["properties", "required", "additionalProperties", "propertyNames"],
  array: ["items", "minItems", "maxItems"],
  string: ["minLength", "maxLength", "format", "enum"],
  number: ["minimum", "maximum"],
  integer: ["minimum", "maximum"],
  boolean: [],
  null: [],
};

function limits(raw: Record<string, unknown>, min: string, max: string, count: boolean) {
  const bounded = count ? z.number().int().min(0).max(1_000_000) : z.number();
  return [raw[min], raw[max]].map((n) => {
    if (n === undefined) return n;
    const parsed = bounded.safeParse(n);
    return parsed.success ? parsed.data : unsupported();
  });
}

/**
 * What a schema may use beyond the config subset. A tool input schema (`tool`) also takes a
 * nullable primitive, exclusive number bounds and `pattern`: the kernel validates an isolated
 * tool's input with the untrusted pipeline mode, which strips `pattern` and `format` before
 * compiling, so a pattern is a hint for the model that the extension enforces in its handler.
 */
type Subset = { tool: boolean; endpoint?: boolean };

/** The longest `pattern` a tool schema may carry; it is never compiled by the kernel. */
const MAX_PATTERN = 1024;

// Only these kernel-owned, single-repetition expressions run on deployment values.
// Never construct a RegExp from a supplied schema. Check the input bound before testing.
const DEPLOYMENT_PATTERNS = [
  { expression: /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/, limit: 63 },
  { expression: /^[A-Za-z0-9][A-Za-z0-9._-]*$/, limit: 4096 },
] as const;

const DEPLOYMENT_KEYWORDS: Record<string, readonly string[]> = {
  string: ["pattern"],
  number: ["exclusiveMinimum"],
  integer: ["exclusiveMinimum"],
};

const TOOL_KEYWORDS: Record<string, readonly string[]> = {
  string: ["pattern"],
  number: ["exclusiveMinimum", "exclusiveMaximum"],
  integer: ["exclusiveMinimum", "exclusiveMaximum"],
};

/** `type: [T, "null"]` (either order), one primitive or object/array type and null only. */
function nullableType(type: unknown, subset: Subset): string | undefined {
  if (!subset.tool || !Array.isArray(type) || type.length !== 2 || !type.includes("null"))
    return undefined;
  const base = type.find((t) => t !== "null");
  return typeof base === "string" && base !== "null" && Object.hasOwn(KEYWORDS, base)
    ? base
    : undefined;
}

function fields(raw: Record<string, unknown>, depth: number, subset: Subset) {
  const entries = Object.entries(raw.properties === undefined ? {} : object(raw.properties));
  if (entries.length > 100) return unsupported();
  const required = z
    .array(z.string())
    .max(100)
    .safeParse(raw.required ?? []);
  if (!required.success || required.data.some((name) => !entries.some(([key]) => key === name))) {
    return unsupported();
  }
  const shape: Record<string, z.ZodType> = {};
  for (const [name, child] of entries) {
    if (["__proto__", "constructor", "prototype"].includes(name) || name.includes(".")) {
      return unsupported();
    }
    const schema = compile(child, depth + 1, subset);
    shape[name] = required.data.includes(name) ? schema : schema.optional();
  }
  if (raw.propertyNames !== undefined) {
    // only the string keys of a string map (what zod emits for `z.record(z.string(), …)`)
    const names = object(raw.propertyNames);
    if (Object.keys(names).length !== 1 || names.type !== "string") return unsupported();
    if (!subset.endpoint) {
      // A record must remain a single secret leaf, never an object with individually
      // projected keys. Only admit the string record emitted for model endpoint keys.
      if (
        subset.tool ||
        depth === 0 ||
        raw.properties !== undefined ||
        raw.required !== undefined ||
        (raw["x-secret"] !== true && raw.secret !== true)
      )
        return unsupported();
      const value = object(raw.additionalProperties);
      if (
        value.type !== "string" ||
        Object.keys(value).some((key) => !["type", "minLength", "maxLength"].includes(key))
      )
        return unsupported();
      return z.record(z.string(), compile(value, depth + 1, subset));
    }
  }
  if (raw.additionalProperties === false) return z.strictObject(shape);
  if (raw.additionalProperties === undefined || raw.additionalProperties === true)
    return z.object(shape);
  if (subset.endpoint && typeof raw.additionalProperties === "object") {
    if (Object.keys(raw.additionalProperties as object).length === 0) return z.object(shape);
    return z.object(shape).catchall(compile(raw.additionalProperties, depth + 1, subset));
  }
  return unsupported();
}

function compile(input: unknown, depth: number, subset: Subset): z.ZodType {
  if (depth > 12) return unsupported();
  const raw = object(input);
  const nullable = nullableType(raw.type, subset);
  const type = nullable ?? raw.type;
  if (typeof type !== "string" || !Object.hasOwn(KEYWORDS, type)) return unsupported();
  const extra = subset.tool
    ? TOOL_KEYWORDS[type]
    : subset.endpoint
      ? undefined
      : DEPLOYMENT_KEYWORDS[type];
  const accepted = [...(KEYWORDS[type] ?? []), ...(extra ?? [])];
  if (
    Object.keys(raw).some(
      (key) =>
        !ANNOTATIONS.has(key) &&
        !accepted.includes(key) &&
        !(subset.endpoint === true && ENDPOINT_ANNOTATIONS.has(key)),
    )
  ) {
    return unsupported();
  }
  let schema: z.ZodType;
  switch (type) {
    case "object":
      schema = fields(raw, depth, subset);
      break;
    case "array": {
      const [min, max] = limits(raw, "minItems", "maxItems", true);
      let array = z.array(compile(raw.items, depth + 1, subset));
      if (min !== undefined) array = array.min(min);
      if (max !== undefined) array = array.max(max);
      schema = array;
      break;
    }
    case "string": {
      if (raw.format !== undefined && raw.format !== "uri") return unsupported();
      const [min, max] = limits(raw, "minLength", "maxLength", true);
      let string = z.string();
      if (raw.format === "uri") string = string.url();
      if (min !== undefined) string = string.min(min);
      if (max !== undefined) string = string.max(max);
      const options = z.array(z.string()).min(1).max(100).safeParse(raw.enum);
      if (raw.enum !== undefined && !options.success) return unsupported();
      // Tool patterns stay data only and are stripped before pipeline validation.
      if (
        raw.pattern !== undefined &&
        (typeof raw.pattern !== "string" || raw.pattern.length > MAX_PATTERN)
      )
        return unsupported();
      if (raw.pattern !== undefined && !subset.tool) {
        const profile = DEPLOYMENT_PATTERNS.find((p) => p.expression.source === raw.pattern);
        if (!profile) return unsupported();
        string = string.refine(
          (value) => value.length <= profile.limit && profile.expression.test(value),
        );
      }
      schema = options.success ? string.pipe(z.enum(options.data)) : string;
      break;
    }
    case "number":
    case "integer": {
      const [min, max] = limits(raw, "minimum", "maximum", false);
      const [above, below] = limits(raw, "exclusiveMinimum", "exclusiveMaximum", false);
      let number = type === "integer" ? z.number().int() : z.number();
      if (min !== undefined) number = number.min(min);
      if (max !== undefined) number = number.max(max);
      if (above !== undefined) number = number.gt(above);
      if (below !== undefined) number = number.lt(below);
      schema = number;
      break;
    }
    case "boolean":
      schema = z.boolean();
      break;
    case "null":
      schema = z.null();
      break;
    default:
      return unsupported();
  }
  if (nullable) schema = schema.nullable();
  if (Object.hasOwn(raw, "default") && raw["x-secret"] !== true && raw.secret !== true) {
    const baseline = schema.safeParse(raw.default);
    if (!baseline.success) return unsupported();
    schema = schema.prefault(baseline.data);
  }
  return schema.meta({
    ...(typeof raw.description === "string" && { description: raw.description }),
    ...((raw["x-secret"] === true || raw.secret === true) && { secret: true }),
    ...((raw["x-platform-only"] === true || raw.platformOnly === true) && { platformOnly: true }),
    ...(typeof raw["x-ui"] === "object" && raw["x-ui"] !== null && { ui: raw["x-ui"] }),
  });
}

/**
 * A connector's endpoint schema as registered from an isolated child (`connectorEndpointJsonSchema`,
 * plan task 3.2d), compiled to the bounded subset the kernel validates endpoints with. Refinements
 * do not cross: the child validates the endpoint with its own schema again when a session opens.
 */
export function isolatedEndpointSchema(input: unknown): z.ZodType {
  if (Buffer.byteLength(JSON.stringify(input) ?? "", "utf8") > UNTRUSTED_SCHEMA_MAX_BYTES)
    return unsupported();
  if (object(input).type !== "object") return unsupported();
  return compile(input, 0, { tool: false, endpoint: true });
}

/** Compile the deliberately bounded, executable-code-free subset used for kernel config gates. */
export function isolatedDeploymentSchema(input: unknown): z.ZodType {
  return boundedSchema(input, { tool: false });
}

function boundedSchema(input: unknown, subset: Subset): z.ZodType {
  if (object(input).type !== "object") return unsupported();
  const schema = compile(input, 0, subset);
  if (unreachableSecrets(schema).length > 0) return unsupported();
  return schema;
}

/**
 * The kernel must never compile executable or unbounded schema features from a child. A tool
 * schema takes the tool subset ({@link Subset}): its `pattern` is checked as bounded data only.
 */
export function assertIsolatedToolSchema(input: unknown): void {
  try {
    // Over the untrusted validation size the pipeline would skip validating the input: refuse
    // the registration instead (the subset's 12 schema levels stay under its depth bound).
    const bytes = Buffer.byteLength(JSON.stringify(input) ?? "", "utf8");
    if (bytes > UNTRUSTED_SCHEMA_MAX_BYTES) unsupported();
    boundedSchema(input, { tool: true });
  } catch {
    throw new Error("Unsupported isolated extension tool schema");
  }
}

/**
 * Whether the section's deployment config fits the isolated tier: the same rule
 * {@link assertIsolatedSection} applies (a declarative schema in the bounded subset, or no config
 * fields at all). The execution decision reads it as `configSchemaIsolatable`.
 */
export function deploymentConfigIsolatable(section: PluginExtensionSection): boolean {
  const schema = section.configSchemas?.deployment;
  if (schema === undefined) return section.manifest.config.deployment.length === 0;
  try {
    isolatedDeploymentSchema(schema);
    return true;
  } catch {
    return false;
  }
}

/**
 * The secret fields of a revision's deployment config schema, as the kernel compiles it: the marks
 * `withoutSecrets`, the config store and log redaction act on. Undefined without a schema, or one
 * outside the isolated subset (which forces full access by itself).
 */
function schemaSecretPaths(section: SecretSection): Set<string> | undefined {
  const schema = section.configSchemas?.deployment;
  if (schema === undefined) return undefined;
  try {
    return new Set(
      configFields(isolatedDeploymentSchema(schema))
        .filter((field) => field.meta?.secret === true)
        .map((field) => field.path),
    );
  } catch {
    return undefined;
  }
}

type SecretSection = Pick<PluginExtensionSection, "configSchemas"> & {
  manifest: Pick<StaticExtensionManifest, "config" | "permissions"> &
    Partial<Pick<StaticExtensionManifest, "name" | "provides" | "requires" | "optional">>;
};

/**
 * Whether the kernel's E2B transport holds `device-e2b`'s `apiKey` (E2B transport spec §2, M11):
 * the plugin named `device-e2b`, providing exactly `device-provider@2` and requiring nothing, with
 * a deployment schema of the reviewed shape ({@link e2bConfigShapeFits}). The runtime half is the
 * registration check (only `{ transport: "e2b" }`). A renamed fork keeps the key unbrokered.
 */
function e2bKeyBrokered(section: SecretSection): boolean {
  const { manifest } = section;
  const provides = extensionPointRefs(manifest.provides ?? []);
  if (
    manifest.name !== "device-e2b" ||
    provides.length !== 1 ||
    provides[0] !== "device-provider@2" ||
    (manifest.requires ?? []).length ||
    (manifest.optional ?? []).length
  )
    return false;
  const schema = section.configSchemas?.deployment;
  if (schema === undefined) return false;
  try {
    return e2bConfigShapeFits(isolatedDeploymentSchema(schema));
  } catch {
    return false;
  }
}

/**
 * The deployment fields whose secret mark differs between the static manifest and the compiled
 * config schema (#1880 review L1). Both come from the package: `capybara-plugin pack` writes them
 * from one zod schema, so a difference means the package was altered. The kernel acts on the
 * schema's marks (stripping, storage, redaction) while the review reads the manifest's, so a
 * revision with any difference is refused isolation, with these fields named.
 */
export function secretMarkMismatches(section: SecretSection): string[] {
  const schema = schemaSecretPaths(section);
  if (schema === undefined) return [];
  const manifest = new Set(
    section.manifest.config.deployment.filter((f) => f.secret).map((f) => f.path),
  );
  return [...new Set([...schema, ...manifest])]
    .filter((path) => schema.has(path) !== manifest.has(path))
    .sort();
}

/**
 * The secret deployment config fields of a revision that no reviewed credential broker names
 * (3.3a prerequisite (b)): a credential placement (its `field`, or an exchange's `configField`s),
 * a push delivery endpoint (`pushCredentialFields`) or an identity policy (`clientSecretField`).
 * The isolated tier hands an extension no secret value, so each one forces the server into full
 * access (`unbrokeredSecrets` of the execution decision) and {@link assertIsolatedSection}
 * refuses it: the one predicate both read. A field is secret when either the compiled schema or
 * the manifest marks it, and one whose marks differ ({@link secretMarkMismatches}) counts as
 * unbrokered even when a broker names it, so a review never shows a broker for a value the kernel
 * would hand the child. An object store's `accessKeyId` and `secretAccessKey` are held by the
 * host's S3 transport (`reviewedStorageConfig`), its broker; `device-e2b`'s `apiKey` by the host's
 * E2B transport ({@link e2bKeyBrokered}). Sorted paths; empty when every secret is brokered.
 */
export function unbrokeredSecretFields(section: SecretSection): string[] {
  const permissions = section.manifest.permissions ?? {};
  const named = new Set<string>();
  if (extensionPointRefs(section.manifest.provides ?? []).includes("object-store@1")) {
    named.add("accessKeyId");
    named.add("secretAccessKey");
  }
  if (permissions.arkDiscovery) {
    named.add(permissions.arkDiscovery.accessKeyId);
    named.add(permissions.arkDiscovery.secretAccessKey);
  }
  if (e2bKeyBrokered(section)) named.add("apiKey");
  for (const placement of permissions.credentialPlacements ?? []) {
    if (placement.scheme === "bearer") named.add(placement.field);
    else for (const { configField } of placement.exchange.fields) named.add(configField);
  }
  for (const endpoint of permissions.pushDelivery ?? []) {
    for (const { path } of pushCredentialFields(endpoint.credential)) named.add(path);
  }
  if (permissions.identityPolicy) named.add(permissions.identityPolicy.clientSecretField);
  const mismatched = new Set(secretMarkMismatches(section));
  const secrets = new Set([
    ...section.manifest.config.deployment.filter((f) => f.secret).map((f) => f.path),
    ...(schemaSecretPaths(section) ?? []),
  ]);
  return [...secrets].filter((path) => !named.has(path) || mismatched.has(path)).sort();
}

/** The permission declarations an isolated identity source may carry beside its policy. */
// capybara:allow-module-state read-only constant
/** What the isolated server admission takes from a revision's grant. */
export interface IsolatedSectionGrant {
  /**
   * The revision's live grant covers browser full access (`execution.full-access:browser`): its
   * client entry, client permission and UI components run in the page beside the isolated server
   * (plan task 1.3b; the one divergence the execution-realm parity test records).
   */
  browserFullAccess?: boolean;
  /** Exercised the identity adapter before catalog 11 marked identity-source@1 (2.5a): no-op. */
  identitySourceFixture?: true;
  /** Exercised the push broker isolated before catalog 10 marked push-provider@1 (2.5b): no-op. */
  pushProviderFixture?: true;
  /** No-op since catalog 15. Kept for existing isolation harness callers. */
  objectStoreFixture?: true;
  /** Device-provider registration remains restricted to isolated test fixtures. */
  deviceProviderFixture?: true;
  /** Test-only admission of `permissions.deviceAccess` before the 5.3a marking (5.1e). */
  deviceAccessFixture?: true;
  /**
   * The live grant covers the device realm the host services force (5.1e PR 4): with
   * `deviceAccessFixture`, an isolated server may then declare `hostServices`. Only from the grant
   * (`isolatedSectionGrant`), never a harness flag.
   */
  deviceFullAccess?: boolean;
  /** Test-only admission before conversation-target@1 has catalog evidence. */
  conversationTargetFixture?: true;
  channelFixture?: true;
  /** Test-only admission of `model-provider@2` before the 4.4a marking. */
  modelProviderFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  httpRoutesFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  connectorFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  webFetchFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  embedsFixture?: true;
}

/**
 * A `device-provider@2` revision's transport classes, from its reviewed canonical keys only (wiring
 * design "The 5.3a marking"): `dial-in` (a `permissions.dialin:*` key), `engine` (a device-engine
 * key: Docker) and `cloud` (neither: E2B and any other provider). A mixed manifest has every class
 * it declares, so it is isolated only once each of them is marked.
 */
export type DeviceTransport = "dial-in" | "engine" | "cloud";
export function deviceProviderTransports(keys: readonly string[]): DeviceTransport[] {
  const dialIn = keys.some((k) => k.startsWith(DIAL_IN_KEY_PREFIX));
  const engine = keys.some((k) => k.startsWith(DEVICE_ENGINE_KEY_PREFIX));
  if (!dialIn && !engine) return ["cloud"];
  return [...(dialIn ? (["dial-in"] as const) : []), ...(engine ? (["engine"] as const) : [])];
}

/**
 * The device transports the isolated tier serves. None before the 5.3a marking (M2 marks
 * `dial-in`); Docker and E2B stay unmarked until #2312. Isolated test fixtures reach a device
 * provider only through `deviceProviderFixture`.
 */
export const ISOLATED_DEVICE_TRANSPORTS: readonly DeviceTransport[] = Object.freeze([]);

/**
 * Whether a section's `device-provider@2` registration is served isolated: it provides only that
 * point and every transport class its keys declare is marked. Shared by the section admission and
 * the revision's device gate.
 */
export function isolatedDeviceProvider(
  section: PluginExtensionSection,
  marked: readonly DeviceTransport[] = ISOLATED_DEVICE_TRANSPORTS,
): boolean {
  const { manifest } = section;
  const provides = extensionPointRefs(manifest.provides);
  if (
    provides.length !== 1 ||
    provides[0] !== "device-provider@2" ||
    manifest.requires.length ||
    manifest.optional.length
  )
    return false;
  const transports = deviceProviderTransports(permissionKeys(permissionSetOfSection(section, [])));
  return transports.every((t) => marked.includes(t));
}

/**
 * Whether the server part of a section fits the isolated tier. The extension points come from the
 * capability catalog's `ISOLATED_EXTENSION_POINTS` (marked per point on evidence, never by a codec
 * landing). Client code is browser realm: it is admitted beside an isolated server only under a
 * browser full-access grant, since the isolated client realm does not exist yet.
 */
export function assertIsolatedSection(
  section: PluginExtensionSection,
  grant: IsolatedSectionGrant = {},
  deviceTransports: readonly DeviceTransport[] = ISOLATED_DEVICE_TRANSPORTS,
): void {
  const { manifest, client } = section;
  const mismatched = secretMarkMismatches(section);
  if (mismatched.length > 0) {
    throw new Error(
      `The secret mark of config field ${mismatched.join(", ")} differs between the manifest and its config schema; repack the plugin with capybara-plugin pack`,
    );
  }
  const permissions = manifest.permissions;
  const provides = extensionPointRefs(manifest.provides);
  // An isolated model provider binds only its model registration (the child refuses any other),
  // so it provides model-provider@2 alone and depends on nothing, marked or not.
  const modelProvider = provides.includes(MODEL_PROVIDER_EXTENSION_POINT_V2);
  if (
    modelProvider &&
    (provides.length !== 1 || manifest.requires.length || manifest.optional.length)
  )
    throw new Error(
      "An isolated model provider provides only model-provider@2 and requires no other extension point",
    );
  const deviceFixture =
    grant.deviceProviderFixture === true &&
    provides.length === 1 &&
    provides[0] === "device-provider@2" &&
    !manifest.requires.length &&
    !manifest.optional.length;
  // the production path: a device provider whose every transport is marked (none before M2)
  const deviceProvider = deviceFixture || isolatedDeviceProvider(section, deviceTransports);
  const identitySource = provides.includes("identity-source@1");
  const isolatedPoint = (point: string) =>
    // device-provider@2 is marked per transport, never as a whole point
    (point !== "device-provider@2" && ISOLATED_EXTENSION_POINTS.includes(point)) ||
    (grant.identitySourceFixture === true && point === "identity-source@1" && identitySource) ||
    (deviceProvider && point === "device-provider@2") ||
    (grant.pushProviderFixture === true && point === "push-provider@1") ||
    (grant.channelFixture === true && point === "channel@1") ||
    (grant.conversationTargetFixture === true && point === "conversation-target@1");
  // Mixed sign-in, channel and directory registrations share this predicate with placement.
  if (
    identitySource &&
    !identitySourceShapeFits(permissionKeys(permissionSetOfSection(section, [])))
  ) {
    throw new Error(
      "Isolated identity sources require a reviewed policy and only network permissions and setup checks",
    );
  }
  const inPage = grant.browserFullAccess === true;
  if (
    (!inPage && (client !== undefined || permissions?.client)) ||
    !provides.every(
      (point) =>
        isolatedPoint(point) ||
        (grant.modelProviderFixture === true && point === MODEL_PROVIDER_EXTENSION_POINT_V2),
    ) ||
    !extensionPointRefs(manifest.requires ?? []).every(isolatedPoint) ||
    !extensionPointRefs(manifest.optional ?? []).every(isolatedPoint) ||
    manifest.ui?.some(
      (entry) =>
        entry.kind !== "view" &&
        !(inPage && entry.kind === "component") &&
        !(entry.kind === "embed" && Object.hasOwn(ISOLATED_SURFACE_SINCE, "ui.embed")),
    ) ||
    staticPermissionDeclarations(manifest).permissions.http?.some(
      (route) => !Object.hasOwn(ISOLATED_SURFACE_SINCE, `permissions.http.${route.access}`),
    ) ||
    (permissions?.dialIn && !deviceProvider) ||
    // device access only under the seam (5.1e); host services only with the device realm the live
    // grant acknowledged (plan PR 4 lifts the hostServices placement rule with them)
    (permissions?.deviceAccess &&
      (grant.deviceAccessFixture !== true ||
        ((permissions.deviceAccess.hostServices?.length ?? 0) > 0 &&
          grant.deviceFullAccess !== true))) ||
    // raw egress opens its own connections: only the server full-access realm carries it
    permissions?.fullAccess?.rawEgress ||
    // a secret no reviewed broker uses would have to reach the child (3.3a prerequisite (b))
    unbrokeredSecretFields(section).length > 0
  ) {
    throw new Error("This extension declares a capability that requires trusted execution");
  }
  if (section.configSchemas?.deployment !== undefined) {
    const schema = isolatedDeploymentSchema(section.configSchemas.deployment);
    if (permissions?.credentialPlacements?.length) {
      const levels = fieldLevels(schema);
      const fields = new Map(configFields(schema).map((f) => [f.path, f.meta?.secret === true]));
      const declared = new Map(manifest.config.deployment.map((f) => [f.path, f.secret]));
      for (const placement of permissions.credentialPlacements) {
        const error = credentialPlacementConfigError(placement, (path) => {
          const secret = fields.get(path);
          const level = pathLevel(levels, path);
          if (level === undefined || secret === undefined || declared.get(path) !== secret) return;
          return { secret, platformOnly: level === "platform" };
        });
        if (error) throw new Error(error);
        if (placement.destination.kind === "vendor-region" && !declaresVendorRow(placement))
          throw new Error(
            "A vendor-region credential placement must name a reviewed vendor request",
          );
      }
    }
  } else if (manifest.config.deployment.length || permissions?.credentialPlacements?.length) {
    throw new Error("Isolated extensions must include a declarative deployment config schema");
  }
}
