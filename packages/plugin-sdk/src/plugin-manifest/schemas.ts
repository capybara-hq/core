import semver from "semver";
import { z } from "zod";
import { channelCredentialsSchema } from "../channel-credentials.js";
import { CLIENT_REALMS, validateClientSection } from "../client-section.js";
import { CONFIG_UI_LIMITS } from "../config-ui.js";
import { credentialPlacementsSchema } from "../credential-placement.js";
import { GitSourceSchema } from "../git-hosts.js";
import { identityPolicySchema } from "../identity.js";
import { PRIVATE_ENDPOINT_ALIAS_RE, PRIVATE_ENDPOINT_DECLARATIONS_MAX } from "../net.js";
import { PERMISSION_PURPOSE_MAX_CHARS } from "../permissions.js";
import {
  CATALOG_ITEM_NAME_RE,
  CONNECTOR_TEMPLATE_LIMITS,
  isSafePackagePath,
  SEMVER_VERSION_RE,
  validateConnectorTemplate,
} from "../plugin-package.js";
import { pushDeliveryEndpointsSchema } from "../push-delivery.js";
import {
  isCanonicalSecretOrigin,
  SCOPED_SECRET_DECLARATIONS_MAX,
  SCOPED_SECRET_NAME_RE,
} from "../secret-reference.js";
import { SETUP_GUIDE_LIMITS, SETUP_GUIDE_PLACES } from "../setup-guide.js";
import { themeIdOf } from "../theme.js";
import { EXTENSION_TOOL_NAME } from "../tool.js";
import { arkDiscoverySchema } from "../vendor-region.js";
import { type ParsedManifestLike, refinePluginManifest } from "./refine.js";
import {
  baseId,
  type ConnectorTemplateFile,
  PLUGIN_ICON_KEY_RE,
  PLUGIN_MANIFEST_LIMITS,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
  stripDot,
} from "./types.js";

const L = PLUGIN_MANIFEST_LIMITS;
const MAX_ERRORS = 50;
const ICON_RE = /\.(?:svg|png)$/i;
const HTTPS_URL_RE = /^https:\/\/\S+$/;

const text = (max: number, what: string) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/\S/, { message: `${what} must not be blank` });

const localized = z.strictObject({
  zh: text(L.displayNameChars, "displayName.zh"),
  en: text(L.displayNameChars, "displayName.en"),
});

/** `./<safe path>` (the part after `./` passes {@link isSafePackagePath}). */
const isDotPath = (p: string) => p.startsWith("./") && isSafePackagePath(p.slice(2));
const dotPath = (what: string) =>
  z
    .string()
    .min(3)
    .max(L.pathChars)
    .regex(/^\.\//, { message: `${what} must start with "./"` })
    .refine(isDotPath, {
      message: `${what} must be a relative path inside the plugin (no "..", no leading "/")`,
    });

const permissionPurpose = z.strictObject({
  zh: text(PERMISSION_PURPOSE_MAX_CHARS, "permission purpose zh"),
  en: text(PERMISSION_PURPOSE_MAX_CHARS, "permission purpose en"),
});

const configFields = z
  .array(
    z.strictObject({
      path: z.string().max(1000),
      secret: z.boolean(),
      hot: z.boolean(),
      purpose: permissionPurpose.optional(),
    }),
  )
  .max(1000);

const purposeStringRows = (name: z.ZodString) =>
  [
    z.strictObject({ value: name, purpose: permissionPurpose }),
    z.strictObject({ covers: z.array(name).min(1), purpose: permissionPurpose }),
  ] as const;
const inlineString = z.union([z.string(), ...purposeStringRows(z.string())]);
const silentTool = z.union(purposeStringRows(z.string().regex(EXTENSION_TOOL_NAME)), {
  error: `Use value or covers with tool names matching ${EXTENSION_TOOL_NAME} and nonempty purpose.zh and purpose.en`,
});

const configSchemaJson = z
  .record(z.string(), z.unknown())
  .refine(
    (v) => new TextEncoder().encode(JSON.stringify(v)).length <= CONFIG_UI_LIMITS.configSchemaBytes,
    {
      message: `must be at most ${CONFIG_UI_LIMITS.configSchemaBytes} bytes of JSON (${CONFIG_UI_LIMITS.configSchemaBytes / 1024} KiB)`,
    },
  );

const staticExtensionManifest = z.strictObject({
  name: z.string(),
  version: z.string(),
  sdk: z.string().max(256),
  provides: z.array(inlineString),
  requires: z.array(inlineString),
  optional: z.array(inlineString),
  permissions: z.looseObject({
    silentTools: z.array(silentTool).optional(),
    pushDelivery: pushDeliveryEndpointsSchema.optional(),
    channelCredentials: channelCredentialsSchema.optional(),
    arkDiscovery: arkDiscoverySchema.optional(),
    credentialPlacements: credentialPlacementsSchema.optional(),
    identityPolicy: identityPolicySchema.optional(),
    secretReferences: z
      .array(
        z.strictObject({
          name: z.string().regex(SCOPED_SECRET_NAME_RE),
          origin: z.string().max(256).refine(isCanonicalSecretOrigin),
          use: z.literal("bearer"),
          purpose: permissionPurpose,
        }),
      )
      .min(1)
      .max(SCOPED_SECRET_DECLARATIONS_MAX)
      .optional(),
    secretsRawRead: z
      .array(
        z.strictObject({
          name: z.string().regex(SCOPED_SECRET_NAME_RE),
          scope: z.literal("org"),
          purpose: permissionPurpose,
        }),
      )
      .min(1)
      .max(SCOPED_SECRET_DECLARATIONS_MAX)
      .optional(),
    fullAccess: z
      .strictObject({ rawEgress: z.strictObject({ purpose: permissionPurpose }).optional() })
      .optional(),
    net: z
      .strictObject({
        privateEndpoints: z
          .array(
            z.strictObject({
              alias: z.string().regex(PRIVATE_ENDPOINT_ALIAS_RE),
              purpose: permissionPurpose,
            }),
          )
          .min(1)
          .max(PRIVATE_ENDPOINT_DECLARATIONS_MAX)
          .optional(),
      })
      .meta({ minProperties: 1 })
      .optional(),
  }),
  tables: z.array(inlineString).optional(),
  ui: z.array(z.record(z.string(), z.unknown())).optional(),
  config: z.strictObject({ deployment: configFields }),
});

const setupGuide = z.strictObject({
  id: z.string().regex(CATALOG_ITEM_NAME_RE, {
    message: "id must match ^[a-z0-9][a-z0-9-]{0,63}$",
  }),
  place: z.enum(SETUP_GUIDE_PLACES),
  templates: z
    .array(
      z.string().regex(CATALOG_ITEM_NAME_RE, {
        message: "a template must match ^[a-z0-9][a-z0-9-]{0,63}$",
      }),
    )
    .min(1)
    .max(SETUP_GUIDE_LIMITS.templatesPerGuide)
    .optional(),
  capability: z
    .string()
    .regex(/^[a-z][a-z0-9-]*@\d+$/, {
      message: 'capability must be an extension point id such as "identity-source@1"',
    })
    .optional(),
});

const clientSection = z
  .strictObject({
    entry: z.string().max(L.pathChars).optional(),
    realm: z.enum(CLIENT_REALMS).optional(),
    styles: z.array(z.string().max(L.pathChars)).max(64).optional(),
    assets: z.array(z.string().max(L.pathChars)).max(256).optional(),
    integrity: z.record(z.string().max(L.pathChars), z.string().max(128)),
    apiVersion: z.number().int().min(1),
  })
  .superRefine((c, ctx) => {
    for (const e of validateClientSection(c)) {
      ctx.addIssue({ code: "custom", path: [], message: e });
    }
  });

const suggestedAppearance = z.strictObject({
  theme: z
    .string()
    .regex(CATALOG_ITEM_NAME_RE, { message: "theme must match ^[a-z0-9][a-z0-9-]{0,63}$" })
    .optional(),
  replacements: z.record(z.string().max(100), z.string().max(100)).optional(),
});

const extensionSection = z.strictObject({
  entry: dotPath("entry").refine((p) => p.endsWith(".mjs"), {
    message: "entry must be a .mjs file",
  }),
  manifest: staticExtensionManifest,
  migrations: dotPath("migrations").optional(),
  ui: dotPath("ui").optional(),
  configSchemas: z
    .strictObject({ deployment: configSchemaJson.optional(), channel: configSchemaJson.optional() })
    .optional(),
  client: clientSection.optional(),
});

const iconPath = dotPath("icon").regex(ICON_RE, { message: "icon must be a .svg or .png file" });

const schema = z
  .strictObject({
    $schema: z.string().max(L.pathChars).optional(),
    schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
    name: z.string().regex(CATALOG_ITEM_NAME_RE, {
      message: "name must match ^[a-z0-9][a-z0-9-]{0,63}$",
    }),
    version: z
      .string()
      .max(256)
      .regex(SEMVER_VERSION_RE, { message: "version must be an exact semver version" }),
    publisher: text(L.publisherChars, "publisher"),
    description: z.union([
      text(L.descriptionChars, "description"),
      z.strictObject({
        en: text(L.descriptionChars, "description.en"),
        zh: text(L.descriptionChars, "description.zh").optional(),
      }),
    ]),
    displayName: localized.optional(),
    icon: iconPath.optional(),
    // Zod records silently omit __proto__. Reject it before that loses the key.
    icons: z
      .preprocess(
        (v) => (typeof v === "object" && v !== null && Object.hasOwn(v, "__proto__") ? null : v),
        z
          .record(
            z.string().regex(PLUGIN_ICON_KEY_RE),
            z.union([iconPath, z.strictObject({ light: iconPath, dark: iconPath.optional() })]),
          )
          .refine((icons) => Object.keys(icons).length <= L.icons, {
            message: `at most ${L.icons} named icons`,
          }),
      )
      .meta({ maxProperties: L.icons })
      .optional(),
    license: text(100, "license").optional(),
    homepage: z
      .string()
      .max(2000)
      .regex(HTTPS_URL_RE, { message: "homepage must be an https URL" })
      .optional(),
    dependencies: z
      .array(
        z.strictObject({
          name: z.string().regex(CATALOG_ITEM_NAME_RE, {
            message: "name must match ^[a-z0-9][a-z0-9-]{0,63}$",
          }),
          version: z
            .string()
            .min(1)
            .max(256)
            .refine((r) => semver.validRange(r) !== null, {
              message: "version must be a valid semver range",
            }),
        }),
      )
      .max(L.dependencies)
      .optional(),
    skills: z
      .array(z.strictObject({ path: dotPath("path") }))
      .max(L.skills)
      .optional(),
    connectorTemplates: z
      .array(
        z.strictObject({
          path: dotPath("path").refine(
            (p) => p.endsWith(".json") && CATALOG_ITEM_NAME_RE.test(baseId(p)),
            { message: "path must be a <id>.json file with id matching ^[a-z0-9][a-z0-9-]{0,63}$" },
          ),
        }),
      )
      .max(L.connectorTemplates)
      .optional(),
    agents: z
      .array(
        z.strictObject({
          path: dotPath("path").regex(/\.md$/, { message: "path must be a .md file" }),
        }),
      )
      .max(L.agents)
      .optional(),
    automations: z
      .array(
        z.strictObject({
          path: dotPath("path").regex(/\.json$/, { message: "path must be a .json file" }),
        }),
      )
      .max(L.automations)
      .optional(),
    themes: z
      .array(
        z.strictObject({
          path: dotPath("path").refine(
            (p) => p.endsWith(".json") && CATALOG_ITEM_NAME_RE.test(themeIdOf(p)),
            { message: "path must be a <id>.json file with id matching ^[a-z0-9][a-z0-9-]{0,63}$" },
          ),
        }),
      )
      .max(L.themes)
      .optional(),
    setupGuides: z.array(setupGuide).max(SETUP_GUIDE_LIMITS.guides).optional(),
    suggestedAppearance: suggestedAppearance.optional(),
    client: clientSection.optional(),
    extension: extensionSection.optional(),
  })
  .superRefine((m, ctx) => refinePluginManifest(m as unknown as ParsedManifestLike, ctx));

/**
 * The zod schema of `plugin.json` (strict objects: unknown keys rejected, `$schema` allowed).
 * The JSON Schema is generated with `z.toJSONSchema(PluginManifestSchema, { io: "input" })`.
 */
export const PluginManifestSchema: z.ZodType<PluginManifest> =
  schema as unknown as z.ZodType<PluginManifest>;

const template = z.strictObject({
  plugin: z.string().max(100),
  pluginVersion: z.string().max(256).optional(),
  connector: z.string().max(100),
  endpoint: z.record(z.string(), z.unknown()),
  editableEndpoint: z
    .array(z.string().max(1000))
    .max(CONNECTOR_TEMPLATE_LIMITS.editablePaths)
    .optional(),
  auth: z.record(z.string(), z.unknown()),
  ownership: z.enum(["org", "personal"]).optional(),
  defaultToolPolicies: z.record(z.string(), z.enum(["allow", "ask", "deny"])).optional(),
  git: GitSourceSchema.optional(),
  icon: z.string().max(L.pathChars).optional(),
});

const templateFile = z
  .strictObject({
    displayName: localized,
    description: z
      .union([
        text(CONNECTOR_TEMPLATE_LIMITS.descriptionChars, "description"),
        z.strictObject({
          zh: text(CONNECTOR_TEMPLATE_LIMITS.descriptionChars, "description.zh"),
          en: text(CONNECTOR_TEMPLATE_LIMITS.descriptionChars, "description.en"),
        }),
      ])
      .optional(),
    icon: z
      .string()
      .max(L.pathChars)
      .refine((p) => isSafePackagePath(stripDot(p)) && ICON_RE.test(p), {
        message: "icon must be a relative .svg or .png path inside the plugin",
      })
      .optional(),
    defaultEnabled: z.boolean().optional(),
    template,
  })
  // Field rules (no credentials, auth presets, editableEndpoint, ...) belong to validateConnectorTemplate.
  .superRefine((f, ctx) => {
    for (const e of validateConnectorTemplate(f.template)) {
      ctx.addIssue({ code: "custom", path: [], message: e });
    }
  });

/**
 * The zod schema of a connector template file (strict). The JSON Schema is generated with
 * `z.toJSONSchema(ConnectorTemplateFileSchema, { io: "input" })`.
 */
export const ConnectorTemplateFileSchema: z.ZodType<ConnectorTemplateFile> =
  templateFile as unknown as z.ZodType<ConnectorTemplateFile>;

function parseWith<T>(
  zodSchema: z.ZodType<T>,
  json: unknown,
  file: string,
): T | { errors: string[] } {
  let data = json;
  if (typeof json === "string") {
    if (json.length > L.manifestChars) {
      return { errors: [`${file} is larger than ${L.manifestChars} characters`] };
    }
    try {
      data = JSON.parse(json.startsWith("\uFEFF") ? json.slice(1) : json);
    } catch (e) {
      const first = (e instanceof Error ? e.message : String(e)).split("\n")[0];
      return { errors: [`${file} is not valid JSON: ${first}`] };
    }
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { errors: [`${file} must be a JSON object`] };
  }
  const r = zodSchema.safeParse(data);
  if (r.success) return r.data;
  return {
    errors: r.error.issues.slice(0, MAX_ERRORS).map((i) => {
      const path = i.path.map(String).join(".");
      return path ? `${path}: ${i.message}` : i.message;
    }),
  };
}

/**
 * Parses and validates `plugin.json`: either the parsed JSON value or the file text (text larger
 * than {@link PLUGIN_MANIFEST_LIMITS}`.manifestChars` is not parsed). Invalid input returns
 * `{ errors }` (`<path>: <reason>`, English, at most 50); never throws. Whether the listed paths
 * exist, and the "contains something" rule after scanning, are checked by the kernel when it reads
 * the package.
 */
export function parsePluginManifest(json: unknown): PluginManifest | { errors: string[] } {
  return parseWith(PluginManifestSchema, json, "plugin.json");
}

/**
 * Parses and validates a connector template file (`connectors/<id>.json`): the parsed JSON value
 * or the file text. Template problems come from {@link validateConnectorTemplate} (paths relative
 * to the template root, values never echoed). Returns `{ errors }` (at most 50); never throws.
 */
export function parseConnectorTemplateFile(
  json: unknown,
): ConnectorTemplateFile | { errors: string[] } {
  return parseWith(ConnectorTemplateFileSchema, json, "connector template file");
}
