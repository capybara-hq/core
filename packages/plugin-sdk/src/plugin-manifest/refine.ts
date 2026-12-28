import semver from "semver";
import type { z } from "zod";
import { channelSecretFields } from "../channel-credentials.js";
import {
  configFieldOwnership,
  configPathLevel,
  configSchemaProperty,
  type JsonSchema,
} from "../config-ui.js";
import { credentialPlacementConfigError } from "../credential-placement.js";
import {
  checkDefinition,
  EXTENSION_NAME_RE,
  type ExtensionDefinition,
} from "../define-extension.js";
import { extensionPointRefs, type PermissionDeclaration } from "../permission-declarations.js";
import { pushCredentialFields } from "../push-delivery.js";
import { hasUpperBound } from "../semver-range.js";
import { themeIdOf } from "../theme.js";
import { parseSlotRef, uiSlot } from "../ui-slots.js";
import { baseId, PLUGIN_MANIFEST_LIMITS, stripDot } from "./types.js";

const L = PLUGIN_MANIFEST_LIMITS;
const COMPONENT_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

type IssueFn = (path: (string | number)[], message: string) => void;

export interface ParsedManifestLike {
  name: string;
  version: string;
  dependencies?: { name: string }[];
  skills?: { path: string }[];
  connectorTemplates?: { path: string }[];
  agents?: { path: string }[];
  automations?: { path: string }[];
  themes?: { path: string }[];
  setupGuides?: {
    id: string;
    place: string;
    templates?: string[];
    capability?: string;
  }[];
  suggestedAppearance?: {
    theme?: string;
    replacements?: Record<string, string>;
  };
  client?: { entry?: string };
  extension?: {
    migrations?: string;
    client?: unknown;
    configSchemas?: {
      deployment?: JsonSchema;
      channel?: JsonSchema;
    };
    manifest: {
      name: string;
      version: string;
      sdk: string;
      provides: readonly PermissionDeclaration<string>[];
      permissions: Record<string, unknown> & {
        client?: unknown;
        arkDiscovery?: { accessKeyId: string; secretAccessKey: string };
        credentialPlacements?: Parameters<typeof credentialPlacementConfigError>[0][];
        channelCredentials?: { scheme: keyof typeof channelSecretFields }[];
        pushDelivery?: { credential: Parameters<typeof pushCredentialFields>[0] }[];
      };
      tables?: unknown;
      ui?: Record<string, unknown>[];
      config: {
        deployment: { path: string; secret: boolean }[];
      };
    };
  };
}

function refineDependenciesAndSkills(m: ParsedManifestLike, issue: IssueFn): void {
  const names = new Set<string>();
  m.dependencies?.forEach((d, i) => {
    if (d.name === m.name) issue(["dependencies", i, "name"], "a plugin cannot depend on itself");
    if (names.has(d.name)) issue(["dependencies", i, "name"], `duplicate dependency ${d.name}`);
    names.add(d.name);
  });
  const dirs: string[] = [];
  m.skills?.forEach((s, i) => {
    const p = stripDot(s.path);
    if (dirs.includes(p)) {
      issue(["skills", i, "path"], `duplicate skill path ${s.path}`);
      return;
    }
    const other = dirs.find((d) => p.startsWith(`${d}/`) || d.startsWith(`${p}/`));
    if (other !== undefined) {
      issue(
        ["skills", i, "path"],
        `skill path ${s.path} is inside another skill (./${other}) or contains it`,
      );
    }
    dirs.push(p);
  });
}

function refineUniqueAssetLists(
  m: ParsedManifestLike,
  issue: IssueFn,
): { connectorIds: Set<string>; themeIds: Set<string> } {
  const connectorIds = new Set<string>();
  m.connectorTemplates?.forEach((c, i) => {
    const id = baseId(c.path);
    if (connectorIds.has(id)) {
      issue(["connectorTemplates", i, "path"], `duplicate connector template id ${id}`);
    }
    connectorIds.add(id);
  });
  const agentPaths = new Set<string>();
  m.agents?.forEach((a, i) => {
    if (agentPaths.has(a.path)) {
      issue(["agents", i, "path"], `duplicate agent template path ${a.path}`);
    }
    agentPaths.add(a.path);
  });
  const automationPaths = new Set<string>();
  m.automations?.forEach((a, i) => {
    if (automationPaths.has(a.path)) {
      issue(["automations", i, "path"], `duplicate automation template path ${a.path}`);
    }
    automationPaths.add(a.path);
  });
  const themeIds = new Set<string>();
  m.themes?.forEach((t, i) => {
    const id = themeIdOf(t.path);
    if (themeIds.has(id)) issue(["themes", i, "path"], `duplicate theme id ${id}`);
    themeIds.add(id);
  });
  return { connectorIds, themeIds };
}

function refineGuideTemplates(
  g: NonNullable<ParsedManifestLike["setupGuides"]>[number],
  i: number,
  m: ParsedManifestLike,
  connectorIds: Set<string>,
  guideTemplates: Set<string>,
  issue: IssueFn,
): void {
  if (g.place !== "connector-template") {
    if (g.templates !== undefined) {
      issue(["setupGuides", i, "templates"], "templates is only for connector-template guides");
    }
    return;
  }
  if (g.templates === undefined) {
    issue(["setupGuides", i, "templates"], "templates is required for a connector-template guide");
    return;
  }
  g.templates.forEach((t, j) => {
    if (m.connectorTemplates !== undefined && !connectorIds.has(t)) {
      issue(
        ["setupGuides", i, "templates", j],
        `template ${t} is not one of the plugin's connector templates`,
      );
    }
    if (guideTemplates.has(t)) {
      issue(
        ["setupGuides", i, "templates", j],
        `at most one setup guide per connector template (${t} is named twice)`,
      );
    }
    guideTemplates.add(t);
  });
}

function refineSetupGuides(m: ParsedManifestLike, connectorIds: Set<string>, issue: IssueFn): void {
  const guideIds = new Set<string>();
  const guideTemplates = new Set<string>();
  let channelGuides = 0;
  m.setupGuides?.forEach((g, i) => {
    if (guideIds.has(g.id)) issue(["setupGuides", i, "id"], `duplicate setup guide id ${g.id}`);
    guideIds.add(g.id);
    refineGuideTemplates(g, i, m, connectorIds, guideTemplates, issue);
    if (g.capability !== undefined) {
      if (g.place !== "extension-deployment") {
        issue(
          ["setupGuides", i, "capability"],
          "capability is only for extension-deployment guides",
        );
      } else if (
        // A source plugin.json has no extension: pack and import check the packed manifest.
        m.extension !== undefined &&
        !extensionPointRefs(m.extension.manifest.provides).includes(g.capability)
      ) {
        issue(
          ["setupGuides", i, "capability"],
          `setupGuides[${i}].capability "${g.capability}" is not a point this extension provides`,
        );
      }
    }
    if (g.place === "channel-connection") {
      channelGuides++;
      if (channelGuides === 2) {
        issue(["setupGuides", i, "place"], "a plugin has at most one channel-connection guide");
      }
      if (
        m.extension !== undefined &&
        !extensionPointRefs(m.extension.manifest.provides).some((p) => p.startsWith("channel@"))
      ) {
        issue(
          ["setupGuides", i, "place"],
          "a channel-connection guide needs the plugin's extension to provide channel@1",
        );
      }
    }
  });
}

function refineSuggestedReplacements(
  replacements: Record<string, string>,
  m: ParsedManifestLike,
  issue: IssueFn,
): void {
  const at = ["suggestedAppearance", "replacements"];
  const entries = Object.entries(replacements);
  if (m.extension === undefined) {
    issue(at, "suggestedAppearance.replacements needs an extension");
  }
  if (entries.length > L.appearanceReplacements) {
    issue(
      at,
      `suggestedAppearance.replacements has ${entries.length} entries; the limit is ${L.appearanceReplacements}`,
    );
  }
  const seen = new Set<string>();
  for (const [slot, id] of entries) {
    const ref = parseSlotRef(slot);
    if (ref === null) {
      issue(at, `suggestedAppearance.replacements: ${slot} is not a slot ref`);
      continue;
    }
    if (seen.has(ref.id)) {
      issue(
        at,
        `suggestedAppearance.replacements: ${slot} names the slot ${ref.id} again; give each slot once`,
      );
      continue;
    }
    seen.add(ref.id);
    if (!COMPONENT_ID_RE.test(id)) {
      issue(
        at,
        `suggestedAppearance.replacements: ${slot} names ${id}, which is not a contribution id`,
      );
      continue;
    }
    const known = uiSlot(ref.id);
    if (known === undefined) continue;
    if (known.cardinality !== "single") {
      issue(at, `suggestedAppearance.replacements: ${slot} is not a replaceable slot`);
      continue;
    }
    const ok = (m.extension?.manifest.ui ?? []).some((u) => {
      const us = typeof u.slot === "string" ? parseSlotRef(u.slot) : null;
      return u.id === id && u.kind === "component" && us?.id === ref.id;
    });
    if (!ok) {
      issue(
        at,
        `suggestedAppearance.replacements: ${slot} names ${id}, which is not a component contribution in that slot`,
      );
    }
  }
}

function refineSuggestedAppearance(
  m: ParsedManifestLike,
  themeIds: Set<string>,
  issue: IssueFn,
): void {
  const sa = m.suggestedAppearance;
  if (sa === undefined) return;
  const at = ["suggestedAppearance"];
  if (sa.theme === undefined && sa.replacements === undefined) {
    issue(at, "suggestedAppearance needs theme or replacements");
  }
  if (sa.theme !== undefined && m.themes !== undefined && !themeIds.has(sa.theme)) {
    issue(
      [...at, "theme"],
      `suggestedAppearance.theme names ${sa.theme}, which is not a theme of the plugin`,
    );
  }
  if (sa.replacements !== undefined) {
    refineSuggestedReplacements(sa.replacements, m, issue);
  }
}

function refineChannelCredentialItem(
  scheme: keyof typeof channelSecretFields,
  deployment: JsonSchema | undefined,
  connection: JsonSchema | undefined,
  fieldSpecs: Map<string, boolean>,
  platform: (path: string) => boolean,
  issue: IssueFn,
): void {
  const problem = (message: string) =>
    issue(["extension", "manifest", "permissions", "channelCredentials"], message);
  const api = configSchemaProperty(deployment, "apiUrl");
  if (
    fieldSpecs.get("apiUrl") !== false ||
    api?.type !== "string" ||
    api["x-secret"] === true ||
    !platform("apiUrl")
  ) {
    problem("Channel credentials require a public platform-only apiUrl");
  }
  const login = scheme === "lark-login-tenant";
  const source = login ? deployment : connection;
  if (login || scheme === "lark-tenant" || scheme === "lark-socket") {
    const id = configSchemaProperty(source, "appId");
    const badLoginField = login && (fieldSpecs.get("appId") !== false || !platform("appId"));
    if (id?.type !== "string" || id["x-secret"] === true || badLoginField) {
      problem(
        `${scheme} requires a public string appId in the ${login ? "platform-only deployment" : "connection"} schema`,
      );
    }
  }
  for (const name of channelSecretFields[scheme]) {
    const field = configSchemaProperty(source, name);
    const badLoginSecret = login && (fieldSpecs.get(name) !== true || !platform(name));
    if (field?.["x-secret"] !== true || field.type !== "string" || badLoginSecret) {
      problem(`${scheme} requires a secret string field ${name} on its credential source`);
    }
  }
}

function refineChannelCredentialConfig(
  em: NonNullable<ParsedManifestLike["extension"]>["manifest"],
  deployment: JsonSchema | undefined,
  connection: JsonSchema | undefined,
  fieldSpecs: Map<string, boolean>,
  platform: (path: string) => boolean,
  issue: IssueFn,
): void {
  for (const item of em.permissions.channelCredentials ?? []) {
    refineChannelCredentialItem(item.scheme, deployment, connection, fieldSpecs, platform, issue);
  }
}

function refineArkDiscoveryConfig(
  ark: NonNullable<
    NonNullable<ParsedManifestLike["extension"]>["manifest"]["permissions"]["arkDiscovery"]
  >,
  deployment: JsonSchema | undefined,
  fieldSpecs: Map<string, boolean>,
  platform: (path: string) => boolean,
  issue: IssueFn,
): void {
  for (const path of [ark.accessKeyId, ark.secretAccessKey]) {
    if (
      !fieldSpecs.get(path) ||
      configSchemaProperty(deployment, path)?.type !== "string" ||
      configSchemaProperty(deployment, "region")?.type !== "string" ||
      fieldSpecs.get("region") !== false ||
      configSchemaProperty(deployment, path)?.["x-secret"] !== true ||
      platform(path) !== platform("region")
    ) {
      issue(
        ["extension", "manifest", "permissions", "arkDiscovery"],
        "Ark discovery requires two secret fields scoped with region",
      );
    }
  }
}

function refinePushDeliveryConfig(
  endpoints: NonNullable<
    NonNullable<ParsedManifestLike["extension"]>["manifest"]["permissions"]["pushDelivery"]
  >,
  deployment: JsonSchema | undefined,
  fieldSpecs: Map<string, boolean>,
  platform: (path: string) => boolean,
  issue: IssueFn,
): void {
  for (const endpoint of endpoints) {
    for (const field of pushCredentialFields(endpoint.credential)) {
      const property = configSchemaProperty(deployment, field.path);
      if (
        !platform(field.path) ||
        !property ||
        !fieldSpecs.has(field.path) ||
        (field.secret && (fieldSpecs.get(field.path) !== true || property["x-secret"] !== true))
      ) {
        issue(
          ["extension", "manifest", "permissions", "pushDelivery"],
          "Push credentials must reference platform-only deployment fields, with secret fields marked secret",
        );
      }
    }
  }
}

function refineExtensionConfigSchemas(
  ext: NonNullable<ParsedManifestLike["extension"]>,
  issue: IssueFn,
): void {
  const em = ext.manifest;
  const connection = ext.configSchemas?.channel;
  if (connection && !extensionPointRefs(em.provides).includes("channel@1")) {
    issue(["extension", "configSchemas", "channel"], "A channel schema requires channel@1");
  }
  const deployment = ext.configSchemas?.deployment;
  const fieldSpecs = new Map(em.config.deployment.map(({ path, secret }) => [path, secret]));
  const { levels, problems } = configFieldOwnership(deployment);
  for (const { path, message } of problems) {
    issue(["extension", "configSchemas", "deployment", path], message);
  }
  for (const { path, message } of configFieldOwnership(connection, "connection").problems) {
    issue(["extension", "configSchemas", "channel", path], message);
  }
  const platform = (path: string) => configPathLevel(levels, path) === "platform";
  if (em.permissions.arkDiscovery) {
    refineArkDiscoveryConfig(em.permissions.arkDiscovery, deployment, fieldSpecs, platform, issue);
  }
  // In-process packages may declare an unmarked placement that isolated org calls cannot use.
  // Admission and the broker enforce the full input policy before granting a reference.
  for (const item of em.permissions.credentialPlacements ?? []) {
    if (!item.platformCredential) continue;
    const problem = credentialPlacementConfigError(item, (path) => {
      const property = configSchemaProperty(deployment, path);
      const secret = fieldSpecs.get(path);
      if (!property || secret === undefined || secret !== (property["x-secret"] === true)) return;
      return { secret, platformOnly: platform(path) };
    });
    if (problem) issue(["extension", "manifest", "permissions", "credentialPlacements"], problem);
  }
  refineChannelCredentialConfig(em, deployment, connection, fieldSpecs, platform, issue);
  if (em.permissions.pushDelivery) {
    refinePushDeliveryConfig(em.permissions.pushDelivery, deployment, fieldSpecs, platform, issue);
  }
}

function refineExtensionSection(m: ParsedManifestLike, issue: IssueFn): void {
  const ext = m.extension;
  if (ext === undefined) return;
  const em = ext.manifest;
  const hasClientPermission =
    em.permissions.client === true ||
    (typeof em.permissions.client === "object" && em.permissions.client !== null);
  if (ext.client !== undefined && !hasClientPermission) {
    issue(["extension", "client"], "extension.client needs permissions.client: true");
  }
  if (ext.client === undefined && hasClientPermission) {
    issue(
      ["extension", "manifest", "permissions", "client"],
      "permissions.client is true but extension.client is missing (pack the plugin with its client code, or drop permissions.client)",
    );
  }
  if (!EXTENSION_NAME_RE.test(m.name)) {
    issue(["name"], `a plugin with an extension needs an extension name (${EXTENSION_NAME_RE})`);
  }
  if (em.name !== m.name) {
    issue(
      ["extension", "manifest", "name"],
      `extension name "${em.name}" must equal the plugin name "${m.name}"`,
    );
  }
  if (em.version !== m.version) {
    issue(
      ["extension", "manifest", "version"],
      `extension version "${em.version}" must equal the plugin version "${m.version}"`,
    );
  }
  if (semver.validRange(em.sdk) !== null && !hasUpperBound(em.sdk)) {
    issue(
      ["extension", "manifest", "sdk"],
      `"${em.sdk}" has no upper bound: use a range such as ^0.1.0 so a future major SDK is not assumed compatible`,
    );
  }
  const seen = new Set<string>();
  for (const f of em.config.deployment) {
    if (seen.has(f.path)) {
      issue(["extension", "manifest", "config", "deployment"], `duplicate config path "${f.path}"`);
    }
    seen.add(f.path);
  }
  refineExtensionConfigSchemas(ext, issue);
  // Name, version, sdk range, extension point refs, permissions, UI contributions: the same
  // rules as defineExtension (with a placeholder setup).
  try {
    checkDefinition(
      {
        ...(em as unknown as ExtensionDefinition),
        config: undefined,
        migrations:
          em.tables === undefined
            ? undefined
            : { path: m.extension?.migrations ?? "", tables: em.tables },
        setup() {},
      } as unknown as ExtensionDefinition,
      "catalog",
    );
  } catch (e) {
    issue(["extension", "manifest"], e instanceof Error ? e.message : String(e));
  }
}

export function refinePluginManifest(m: ParsedManifestLike, ctx: z.RefinementCtx): void {
  const issue: IssueFn = (path, message) => ctx.addIssue({ code: "custom", path, message });
  refineDependenciesAndSkills(m, issue);
  const { connectorIds, themeIds } = refineUniqueAssetLists(m, issue);
  refineSetupGuides(m, connectorIds, issue);
  refineSuggestedAppearance(m, themeIds, issue);
  if (
    m.extension === undefined &&
    m.client === undefined &&
    m.skills?.length === 0 &&
    m.connectorTemplates?.length === 0 &&
    (m.agents === undefined || m.agents.length === 0) &&
    (m.themes === undefined || m.themes.length === 0)
  ) {
    issue(
      [],
      "a plugin must contain an extension, a skill, a connector template, an agent template, a theme or a stylesheet",
    );
  }
  if (m.client !== undefined) {
    if (m.extension !== undefined || m.client.entry !== undefined) {
      issue(["client"], "standalone client styles cannot coexist with a server or browser entry");
    }
    if (!EXTENSION_NAME_RE.test(m.name)) {
      issue(
        ["name"],
        `a plugin with client styles needs a client delivery name (${EXTENSION_NAME_RE})`,
      );
    }
  }
  refineExtensionSection(m, issue);
}
