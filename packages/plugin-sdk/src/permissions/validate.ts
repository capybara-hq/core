import { channelCredentialsSchema } from "../channel-credentials.js";
import { credentialPlacementsSchema } from "../credential-placement.js";
import { DEVICE_PROVIDER_EXTENSION_POINT, DEVICE_SERVICE_NAME_RE } from "../device-provider.js";
import { DIAL_IN_PROTOCOL_RE } from "../dial-in.js";
import { POLICY_HOOKS } from "../hooks.js";
import { HTTP_ACCESS, type HttpPermission, httpRouteProblems } from "../http-access.js";
import { identityPolicySchema } from "../identity.js";
import { PRIVATE_ENDPOINT_ALIAS_RE, PRIVATE_ENDPOINT_DECLARATIONS_MAX } from "../net.js";
import {
  normalizePermissionDeclarations,
  validPermissionPurpose,
} from "../permission-declarations.js";
import { pushDeliveryEndpointsSchema } from "../push-delivery.js";
import {
  isCanonicalSecretOrigin,
  SCOPED_SECRET_DECLARATIONS_MAX,
  SCOPED_SECRET_NAME_RE,
} from "../secret-reference.js";
import { SETUP_CHECK_ID_RE, SETUP_CHECK_LIMITS } from "../setup-check.js";
import { EXTENSION_TOOL_NAME } from "../tool.js";
import { TRIGGER_MAX_TYPES, TRIGGER_TYPE_RE } from "../triggers.js";
import { arkDiscoverySchema } from "../vendor-region.js";
import {
  DEVICE_ACCESS_MAX_SERVICES,
  HOOK_MOUNT_POINTS,
  isObj,
  PEOPLE_FIELDS,
  PERMISSION_DECLARATION_KEYS,
  UI_EMBED_PREFIX,
} from "./types.js";

const HOOKS: ReadonlySet<string> = new Set(HOOK_MOUNT_POINTS);
const KEYS: ReadonlySet<string> = new Set(PERMISSION_DECLARATION_KEYS);
const POLICY: ReadonlySet<string> = new Set(POLICY_HOOKS);
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function netErrors(net: unknown): string[] {
  if (!isObj(net) || Object.keys(net).some((key) => key !== "privateEndpoints")) {
    return ["permissions.net accepts only privateEndpoints"];
  }
  if (net.privateEndpoints === undefined) return ["permissions.net needs privateEndpoints"];
  const list = net.privateEndpoints;
  const field = "alias";
  const label = "permissions.net.privateEndpoints";
  if (!Array.isArray(list) || list.length === 0) return [`${label} must be a nonempty array`];
  if (list.length > PRIVATE_ENDPOINT_DECLARATIONS_MAX) {
    return [`${label} has more than ${PRIVATE_ENDPOINT_DECLARATIONS_MAX} entries`];
  }
  const errs: string[] = [];
  const seen = new Set<string>();
  for (const row of list) {
    if (
      !isObj(row) ||
      Object.keys(row).some((key) => key !== field && key !== "purpose") ||
      typeof row[field] !== "string"
    ) {
      errs.push(`${label} entries must be { ${field}, purpose: { zh, en } }`);
      continue;
    }
    const value = row[field];
    if (!PRIVATE_ENDPOINT_ALIAS_RE.test(value)) {
      errs.push(
        `${label} ${field} "${value}" must be lower-case words of letters and digits joined by single hyphens, starting with a letter (at most 63 characters)`,
      );
    } else if (seen.has(value)) errs.push(`${label} has duplicate ${field} "${value}"`);
    seen.add(value);
    if (!validPermissionPurpose(row.purpose)) {
      errs.push(`${label} ${field} "${value}" needs a purpose with nonempty zh/en text`);
    }
  }
  return errs;
}

function scopedSecretErrors(kind: "secretReferences" | "secretsRawRead", input: unknown): string[] {
  const label = `permissions.${kind}`;
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    input.length > SCOPED_SECRET_DECLARATIONS_MAX
  ) {
    return [`${label} must have 1 to ${SCOPED_SECRET_DECLARATIONS_MAX} entries`];
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  const fields =
    kind === "secretReferences"
      ? ["name", "origin", "use", "purpose"]
      : ["name", "scope", "purpose"];
  for (const row of input) {
    if (
      !isObj(row) ||
      Object.keys(row).some((field) => !fields.includes(field)) ||
      typeof row.name !== "string" ||
      !SCOPED_SECRET_NAME_RE.test(row.name) ||
      !validPermissionPurpose(row.purpose)
    ) {
      errors.push(`${label} needs exact secret names and nonempty zh/en purposes`);
      continue;
    }
    let id = row.name;
    if (kind === "secretReferences") {
      if (
        row.use !== "bearer" ||
        typeof row.origin !== "string" ||
        !isCanonicalSecretOrigin(row.origin)
      ) {
        errors.push(`${label} needs a canonical HTTPS origin and bearer use`);
        continue;
      }
      id += `:${row.origin}`;
    } else if (row.scope !== "org") {
      errors.push(`${label} only supports org scope`);
      continue;
    }
    if (seen.has(id)) errors.push(`${label} contains a duplicate declaration`);
    seen.add(id);
  }
  return errors;
}

function strList(label: string, v: unknown, errs: string[]): string[] {
  if (!Array.isArray(v)) {
    errs.push(`${label} must be an array`);
    return [];
  }
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string" || x === "") errs.push(`${label} entries must be non-empty strings`);
    else if (out.includes(x)) errs.push(`${label} has duplicate entry "${x}"`);
    else out.push(x);
  }
  return out;
}

function validateFullAccess(fullAccess: unknown, errs: string[]): void {
  if (fullAccess === undefined) return;
  if (!isObj(fullAccess) || Object.keys(fullAccess).some((key) => key !== "rawEgress")) {
    errs.push("permissions.fullAccess accepts only rawEgress");
    return;
  }
  const rawEgress = fullAccess.rawEgress;
  if (rawEgress === undefined) return;
  if (
    !isObj(rawEgress) ||
    Object.keys(rawEgress).some((key) => key !== "purpose") ||
    !validPermissionPurpose(rawEgress.purpose)
  ) {
    errs.push("permissions.fullAccess.rawEgress needs a purpose with nonempty zh/en text");
  }
}

function validateChannelCredentials(
  p: Record<string, unknown>,
  provides: readonly string[],
  errs: string[],
): void {
  if (p.channelCredentials === undefined) return;
  const result = channelCredentialsSchema.safeParse(p.channelCredentials);
  if (!provides.includes("channel@1") || !result.success) {
    errs.push(
      "permissions.channelCredentials requires channel@1 and unique operations for one platform",
    );
    return;
  }
  const checks = p.setupChecks;
  if (
    result.data.some(({ scheme }) => scheme === "lark-login-tenant") &&
    (!provides.includes("identity-source@1") ||
      identityPolicySchema.safeParse(p.identityPolicy).data?.verification.kind !== "lark-profile")
  ) {
    errs.push("lark-login-tenant requires the reviewed Lark sign-in policy");
  }
  for (const { operation } of result.data) {
    const prefix = "channel.setup.";
    if (
      operation.startsWith(prefix) &&
      (!Array.isArray(checks) || !checks.includes(operation.slice(prefix.length)))
    ) {
      errs.push(`permissions.channelCredentials requires the setup check for ${operation}`);
    }
  }
}

function validateCredentialPlacements(
  p: Record<string, unknown>,
  provides: readonly string[],
  errs: string[],
): void {
  if (p.credentialPlacements === undefined) return;
  const placements = credentialPlacementsSchema.safeParse(p.credentialPlacements);
  if (!placements.success) {
    errs.push(
      "permissions.credentialPlacements needs unique, bounded credential operations with reviewed destinations and purposes",
    );
    return;
  }
  const usesArkManagement =
    Boolean(p.arkDiscovery) &&
    placements.data.some((item) => {
      const inputs =
        item.scheme === "bearer" ? [item.field] : item.exchange.fields.map((f) => f.configField);
      return inputs.some((field) => field === "management" || field.startsWith("management."));
    });
  if (usesArkManagement) {
    errs.push("Ark management fields are reserved for signed endpoint discovery");
    return;
  }
  const missingPoint = placements.data.some(({ operation }) => {
    const point = operation.split(".")[0];
    return !provides.includes(point === "model-provider" ? "model-provider@2" : `${point}@1`);
  });
  if (missingPoint) {
    errs.push(
      "permissions.credentialPlacements must name an operation on an extension point the plugin provides",
    );
  }
}

function validateProviderDeclarations(
  p: Record<string, unknown>,
  provides: readonly string[],
  errs: string[],
): void {
  if (
    p.pushDelivery !== undefined &&
    (!provides.includes("push-provider@1") ||
      !pushDeliveryEndpointsSchema.safeParse(p.pushDelivery).success)
  ) {
    errs.push("permissions.pushDelivery requires push-provider@1 and unique reviewed endpoints");
  }
  validateChannelCredentials(p, provides, errs);
  if (
    p.arkDiscovery !== undefined &&
    (!arkDiscoverySchema.safeParse(p.arkDiscovery).success ||
      !provides.includes("model-provider@2"))
  ) {
    errs.push(
      "permissions.arkDiscovery requires the signed ark-v1 ListEndpoints operation on model-provider@2",
    );
  }
  validateCredentialPlacements(p, provides, errs);
  if (p.net !== undefined) errs.push(...netErrors(p.net));
  if (p.identityPolicy !== undefined) {
    if (!identityPolicySchema.safeParse(p.identityPolicy).success) {
      errs.push("permissions.identityPolicy must be a valid reviewed identity policy");
    }
    if (!provides.includes("identity-source@1")) {
      errs.push("permissions.identityPolicy requires providing identity-source@1");
    }
  }
  for (const field of ["secretReferences", "secretsRawRead"] as const) {
    if (p[field] !== undefined) errs.push(...scopedSecretErrors(field, p[field]));
  }
}

const BOOLEAN_PERMISSION_KEYS = [
  "secrets",
  "storage",
  "client",
  "inbox",
  "kv",
  "lock",
  "bus",
  "queue",
  "outbox",
] as const;

function validateBooleanAndScopePermissions(
  p: Record<string, unknown>,
  provides: readonly string[],
  errs: string[],
): void {
  for (const k of BOOLEAN_PERMISSION_KEYS) {
    if (p[k] !== undefined && typeof p[k] !== "boolean") {
      errs.push(`permissions.${k} must be a boolean`);
    }
  }
  for (const [k, flag] of [
    ["agents", "read"],
    ["conversations", "subjects"],
  ] as const) {
    const v = p[k];
    if (
      v !== undefined &&
      (!isObj(v) || Object.keys(v).some((x) => x !== flag) || v[flag] !== true)
    ) {
      errs.push(`permissions.${k} must be { ${flag}: true }`);
    }
  }
  const people = p.people;
  if (people !== undefined) {
    if (
      !isObj(people) ||
      people.read !== true ||
      Object.keys(people).some((key) => key !== "read" && key !== "fields")
    ) {
      errs.push("permissions.people needs read: true and may declare fields");
    } else if (people.fields !== undefined) {
      const allowed = new Set<string>(PEOPLE_FIELDS);
      for (const field of strList("permissions.people.fields", people.fields, errs)) {
        if (!allowed.has(field)) errs.push(`permissions.people.fields does not accept "${field}"`);
      }
    }
  }
  if (p.personalCredentials !== undefined && typeof p.personalCredentials !== "boolean") {
    errs.push("permissions.personalCredentials must be a boolean");
  }
  if (p.personalCredentials === true && !provides.includes("connector@1")) {
    errs.push("permissions.personalCredentials requires provides connector@1");
  }
}

function validateToolsPermission(p: Record<string, unknown>, errs: string[]): void {
  const tools = p.tools === undefined ? [] : strList("permissions.tools", p.tools, errs);
  if (p.silentTools === undefined) return;
  for (const name of strList("permissions.silentTools", p.silentTools, errs)) {
    if (!EXTENSION_TOOL_NAME.test(name)) {
      errs.push(`permissions.silentTools name must match ${EXTENSION_TOOL_NAME}: "${name}"`);
    }
    if (!tools.includes(name)) {
      errs.push(`permissions.silentTools names tool "${name}" missing from permissions.tools`);
    }
  }
}

function validateHooksPermission(p: Record<string, unknown>, errs: string[]): void {
  if (p.hooks !== undefined) {
    for (const h of strList("permissions.hooks", p.hooks, errs)) {
      if (!HOOKS.has(h)) {
        errs.push(
          `permissions.hooks has unknown hook "${h}" (allowed: ${HOOK_MOUNT_POINTS.join(", ")})`,
        );
      }
    }
  }
  if (p.policyHooks === undefined) return;
  const declared = Array.isArray(p.hooks) ? p.hooks : [];
  for (const h of strList("permissions.policyHooks", p.policyHooks, errs)) {
    if (!POLICY.has(h)) {
      errs.push(
        `permissions.policyHooks has "${h}", which takes no policy hooks (allowed: ${POLICY_HOOKS.join(", ")})`,
      );
    } else if (!declared.includes(h)) {
      errs.push(`permissions.policyHooks has "${h}", which is missing from permissions.hooks`);
    }
  }
}

function validateToolsHooksAndNetwork(p: Record<string, unknown>, errs: string[]): void {
  validateToolsPermission(p, errs);
  validateHooksPermission(p, errs);
  if (p.network !== undefined) {
    for (const d of strList("permissions.network", p.network, errs)) {
      if (!DOMAIN_RE.test(d)) errs.push(`permissions.network entry "${d}" is not a valid domain`);
    }
  }
}

function validateHttpPermission(http: unknown, errs: string[]): void {
  if (http === undefined) return;
  if (!Array.isArray(http)) {
    errs.push("permissions.http must be an array");
    return;
  }
  const shapeErrors = errs.length;
  const seen = new Set<string>();
  for (const r of http) {
    if (
      !isObj(r) ||
      typeof r.method !== "string" ||
      !METHODS.has(r.method) ||
      typeof r.path !== "string" ||
      !r.path.startsWith("/") ||
      typeof r.access !== "string" ||
      !(HTTP_ACCESS as readonly string[]).includes(r.access)
    ) {
      errs.push(
        "permissions.http entries need method GET/POST/PUT/DELETE, a path starting with /, and access public/embed/member/admin",
      );
      continue;
    }
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) errs.push(`permissions.http has duplicate route "${key}"`);
    seen.add(key);
    if (r.path === "/orgs" || r.path.startsWith("/orgs/")) {
      errs.push(
        `permissions.http route "${key}" must not start with /orgs/ (reserved for org routes)`,
      );
    }
    if (r.access === "embed" && !r.path.startsWith(UI_EMBED_PREFIX)) {
      errs.push(`permissions.http embed route "${key}" must be under ${UI_EMBED_PREFIX}`);
    }
    if (
      (r.access === "member" || r.access === "admin") &&
      // anywhere, not only after a slash: find-my-way lets a later duplicate param win, so
      // `/x-:orgId` would override the mount's `:orgId`
      /:orgId(?![A-Za-z0-9_])/.test(r.path)
    ) {
      errs.push(
        `permissions.http route "${key}" must not contain :orgId (the org comes from the mount)`,
      );
    }
  }
  // the pattern, header, limit and schema rules, once every entry has a valid shape
  if (errs.length === shapeErrors) errs.push(...httpRouteProblems(http as HttpPermission[]));
}

function validateUiPermission(ui: unknown, errs: string[]): void {
  if (ui === undefined) return;
  if (!isObj(ui)) {
    errs.push("permissions.ui must be an object");
    return;
  }
  for (const k of Object.keys(ui)) {
    if (!["views", "embeds", "components", "queries", "actions"].includes(k)) {
      errs.push(`unknown permissions.ui key "${k}"`);
    }
  }
  for (const field of ["components", "queries", "actions"]) {
    if (ui[field] !== undefined) strList(`permissions.ui.${field}`, ui[field], errs);
  }
  const views = ui.views === undefined ? [] : strList("permissions.ui.views", ui.views, errs);
  const embeds = ui.embeds === undefined ? [] : strList("permissions.ui.embeds", ui.embeds, errs);
  for (const id of views) {
    if (embeds.includes(id)) errs.push(`permissions.ui id "${id}" is in both views and embeds`);
  }
}

function validateSetupChecksPermission(setupChecks: unknown, errs: string[]): void {
  if (setupChecks === undefined) return;
  const ids = strList("permissions.setupChecks", setupChecks, errs);
  for (const id of ids) {
    if (!SETUP_CHECK_ID_RE.test(id)) {
      errs.push(`permissions.setupChecks id "${id}" must match ${SETUP_CHECK_ID_RE}`);
    }
  }
  if (ids.length > SETUP_CHECK_LIMITS.idsPerExtension) {
    errs.push(`permissions.setupChecks has more than ${SETUP_CHECK_LIMITS.idsPerExtension} ids`);
  }
}

function validateModelsPermission(plugin: string, models: unknown, errs: string[]): void {
  if (models === undefined) return;
  if (!Array.isArray(models)) {
    errs.push("permissions.models must be an array");
    return;
  }
  const seen = new Set<string>();
  for (const m of models) {
    const label = isObj(m) && isObj(m.label) ? m.label : undefined;
    if (
      !isObj(m) ||
      typeof m.purpose !== "string" ||
      (m.kind !== "chat" && m.kind !== "embedding" && m.kind !== "image_generation") ||
      !label ||
      typeof label.zh !== "string" ||
      label.zh === "" ||
      typeof label.en !== "string" ||
      label.en === ""
    ) {
      errs.push(
        "permissions.models entries need purpose, kind chat/embedding/image_generation, label zh/en",
      );
      continue;
    }
    const description = m.description;
    if (
      description !== undefined &&
      (!isObj(description) ||
        typeof description.zh !== "string" ||
        description.zh.trim() === "" ||
        typeof description.en !== "string" ||
        description.en.trim() === "")
    ) {
      errs.push("permissions.models description needs nonempty zh/en text");
    }
    if (!m.purpose.startsWith(`${plugin}.`) || m.purpose.length === plugin.length + 1) {
      errs.push(`permissions.models purpose "${m.purpose}" must start with "${plugin}."`);
    }
    if (seen.has(m.purpose)) errs.push(`permissions.models has duplicate purpose "${m.purpose}"`);
    seen.add(m.purpose);
  }
}

function validateDialInPermission(
  dialIn: unknown,
  provides: readonly string[],
  mode: "catalog" | "runtime",
  errs: string[],
): void {
  if (dialIn === undefined) return;
  if (
    !isObj(dialIn) ||
    Object.keys(dialIn).some((k) => k !== "protocol") ||
    typeof dialIn.protocol !== "string" ||
    !DIAL_IN_PROTOCOL_RE.test(dialIn.protocol)
  ) {
    errs.push(
      `permissions.dialIn must be { protocol: "<name>/<major>" } matching ${DIAL_IN_PROTOCOL_RE}`,
    );
  }
  if (
    !provides.includes(DEVICE_PROVIDER_EXTENSION_POINT) &&
    !(mode === "catalog" && provides.some((ref) => ref.startsWith("device-provider@")))
  ) {
    errs.push(`permissions.dialIn needs "${DEVICE_PROVIDER_EXTENSION_POINT}" in provides`);
  }
}

function validateDeviceAccessPermission(deviceAccess: unknown, errs: string[]): void {
  if (deviceAccess === undefined) return;
  if (
    !isObj(deviceAccess) ||
    Object.keys(deviceAccess).some(
      (k) =>
        k !== "services" && k !== "loopbackPorts" && k !== "siteAccess" && k !== "hostServices",
    ) ||
    (deviceAccess.loopbackPorts !== undefined && typeof deviceAccess.loopbackPorts !== "boolean") ||
    (deviceAccess.siteAccess !== undefined && typeof deviceAccess.siteAccess !== "boolean")
  ) {
    errs.push(
      "permissions.deviceAccess must be { services: string[], loopbackPorts?: boolean, siteAccess?: boolean, hostServices?: string[] }",
    );
    return;
  }
  const names = strList("permissions.deviceAccess.services", deviceAccess.services, errs);
  if (Array.isArray(deviceAccess.services)) {
    const n = deviceAccess.services.length;
    if (n < 1 || n > DEVICE_ACCESS_MAX_SERVICES) {
      errs.push(
        `permissions.deviceAccess.services must list 1 to ${DEVICE_ACCESS_MAX_SERVICES} services`,
      );
    }
  }
  for (const name of names) {
    if (!DEVICE_SERVICE_NAME_RE.test(name)) {
      errs.push(
        `permissions.deviceAccess.services entry "${name}" must match ${DEVICE_SERVICE_NAME_RE}`,
      );
    }
  }
  if (deviceAccess.hostServices !== undefined) {
    const hosts = strList("permissions.deviceAccess.hostServices", deviceAccess.hostServices, errs);
    for (const h of hosts) {
      if (!names.includes(h)) {
        errs.push(`permissions.deviceAccess.hostServices "${h}" is not in deviceAccess.services`);
      }
    }
  }
}

function validateTriggersPermission(triggers: unknown, errs: string[]): void {
  if (triggers === undefined) return;
  if (!isObj(triggers) || Object.keys(triggers).some((k) => k !== "emit")) {
    errs.push("permissions.triggers must be { emit: string[] }");
    return;
  }
  const types = strList("permissions.triggers.emit", triggers.emit, errs);
  if (types.length > TRIGGER_MAX_TYPES) {
    errs.push(`permissions.triggers.emit lists at most ${TRIGGER_MAX_TYPES} types`);
  }
  for (const t of types) {
    if (!TRIGGER_TYPE_RE.test(t)) {
      errs.push(`permissions.triggers.emit entry "${t}" must match ${TRIGGER_TYPE_RE}`);
    }
  }
}

function validateNormalizedPermissions(
  plugin: string,
  p: Record<string, unknown>,
  provides: readonly string[],
  mode: "catalog" | "runtime",
): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(p)) {
    if (!KEYS.has(k)) errs.push(`unknown permissions key "${k}"`);
  }
  validateFullAccess(p.fullAccess, errs);
  validateProviderDeclarations(p, provides, errs);
  validateBooleanAndScopePermissions(p, provides, errs);
  validateToolsHooksAndNetwork(p, errs);
  validateHttpPermission(p.http, errs);
  validateUiPermission(p.ui, errs);
  validateSetupChecksPermission(p.setupChecks, errs);
  validateModelsPermission(plugin, p.models, errs);
  validateDialInPermission(p.dialIn, provides, mode, errs);
  validateDeviceAccessPermission(p.deviceAccess, errs);
  validateTriggersPermission(p.triggers, errs);
  return errs;
}

/**
 * Validates the permission manifest and returns the list of errors (empty means valid). `provides`
 * is the manifest's `provides` (`permissions.dialIn` needs `device-provider@2` in it).
 */
export function validatePermissions(
  plugin: string,
  p: unknown,
  provides: readonly string[] = [],
): string[] {
  return checkPermissions(plugin, p, provides, "runtime");
}

/** @internal Catalog inspection validates declarations without granting a runtime permission. */
export function checkPermissions(
  plugin: string,
  p: unknown,
  provides: readonly string[],
  mode: "catalog" | "runtime",
): string[] {
  if (p === undefined) return [];
  if (!isObj(p)) return ["permissions must be an object"];
  const normalized = normalizePermissionDeclarations(p);
  const value = normalized.permissions as Record<string, unknown>;
  const errs = normalized.errors;
  return [...errs, ...validateNormalizedPermissions(plugin, value, provides, mode)];
}
