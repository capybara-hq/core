import {
  type ChannelCredentialDeclaration,
  channelCredentialsSchema,
} from "./channel-credentials.js";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementsSchema,
} from "./credential-placement.js";
import { DEVICE_PROVIDER_EXTENSION_POINT, DEVICE_SERVICE_NAME_RE } from "./device-provider.js";
import {
  hasValidSigningPlaceholders,
  SIGNING_TEXT_ID_RE,
  type SigningTextTemplate,
  stripUnsafeSigningCharacters,
} from "./device-signing-text.js";
import { DIAL_IN_PROTOCOL_RE } from "./dial-in.js";
import { POLICY_HOOKS, type PolicyHook } from "./hooks.js";
import { HTTP_ACCESS, type HttpPermission, httpRouteProblems } from "./http-access.js";
import { type IdentityPolicy, identityPolicySchema } from "./identity.js";
import { PRIVATE_ENDPOINT_ALIAS_RE, PRIVATE_ENDPOINT_DECLARATIONS_MAX } from "./net.js";
import {
  normalizePermissionDeclarations,
  validPermissionPurpose,
} from "./permission-declarations.js";
import { type PushDeliveryEndpoint, pushDeliveryEndpointsSchema } from "./push-delivery.js";
import {
  isCanonicalSecretOrigin,
  SCOPED_SECRET_DECLARATIONS_MAX,
  SCOPED_SECRET_NAME_RE,
  type SecretRawReadDeclaration,
  type SecretReferenceDeclaration,
} from "./secret-reference.js";
import { SETUP_CHECK_ID_RE, SETUP_CHECK_LIMITS } from "./setup-check.js";
import { EXTENSION_TOOL_NAME } from "./tool.js";
import { TRIGGER_MAX_TYPES, TRIGGER_TYPE_RE } from "./triggers.js";
import { UI_ICONS, UI_PAGE_FRAMES, UI_PAGE_NAVS, type UiContribution } from "./ui.js";
import { isCompactForm, parseSlotRef, uiSlot } from "./ui-slots.js";

/** Identity fields that require independent approval. */
export const PEOPLE_FIELDS = ["name", "avatar", "active"] as const;
export type PeopleField = (typeof PEOPLE_FIELDS)[number];

/** Bilingual purpose text shown verbatim in permission review. */
export interface PermissionPurpose {
  zh: string;
  en: string;
}

/** Maximum characters in each language of a declared permission purpose. */
export const PERMISSION_PURPOSE_MAX_CHARS = 1024;

/** Extension permission manifest: governance, not a sandbox; using an undeclared platform API throws ExtensionPermissionError. */
export interface ExtensionPermissions {
  /** Capabilities that require an explicitly approved privileged execution realm. */
  fullAccess?: { rawEgress?: { purpose: PermissionPurpose } };
  /**
   * `ctx.net` destinations beyond public addresses. `privateEndpoints` lists the
   * `net.privateEndpoints` aliases (at most {@link PRIVATE_ENDPOINT_DECLARATIONS_MAX}, each
   * matching {@link PRIVATE_ENDPOINT_ALIAS_RE}) whose private origin a super admin may grant to
   * this extension for its requests made outside an organization, each with the purpose shown in
   * review. The alias name is fixed here: the operator configures exactly this alias
   * (`net.privateEndpoints.<alias>` with this plugin in its `plugins`). One reviewed key per alias.
   */
  net?: {
    privateEndpoints?: { alias: string; purpose: PermissionPurpose }[];
    /** At most ten named device Engine brokers, each with its own sensitive permission. */
    deviceEngine?: { name: string; purpose: PermissionPurpose }[];
  };
  /** Reviewed policy for the identity-source OAuth exchange. */
  identityPolicy?: IdentityPolicy;
  /** Closed channel operations using credentials held by the host. */
  channelCredentials?: ChannelCredentialDeclaration[];
  /** Writes encrypted org secrets to the extension namespace. */
  secrets?: boolean;
  /** Named org secrets the broker may use at one reviewed destination. */
  secretReferences?: SecretReferenceDeclaration[];
  /** Reviewed endpoints for brokered notification delivery. */
  pushDelivery?: PushDeliveryEndpoint[];
  /** Config-backed credentials available only to a reviewed isolated provider operation. */
  credentialPlacements?: CredentialPlacementDeclaration[];
  /** Named secrets this revision may read in plaintext in a verified org. */
  secretsRawRead?: SecretRawReadDeclaration[];
  /**
   * Namespaced kernel capabilities (`ctx.kv`, `ctx.lock`, `ctx.bus`, `ctx.queue`, `ctx.outbox`):
   * each one an extension uses must be declared (reviewed and granted); an undeclared one is
   * refused.
   */
  kv?: boolean;
  lock?: boolean;
  bus?: boolean;
  queue?: boolean;
  outbox?: boolean;
  /**
   * Routes bound with `ctx.http.registerRouter`; each declares who may call it (`access`) and what
   * the kernel validates (`schema`, `body`, `headers`, `limits`, `response`).
   */
  http?: HttpPermission[];
  /** Tool names for ctx.tools.register. */
  tools?: string[];
  /** Registered tool names that may default to allow with a reviewed grant. */
  silentTools?: string[];
  /**
   * Hook mount points (`ctx.hooks.on`). From M7, five mount points are registrable; see
   * `HOOKS_AVAILABLE`.
   */
  hooks?: HookMountPoint[];
  /**
   * Mount points where the plugin registers `policy` hooks (each must also be in `hooks`; only
   * `POLICY_HOOKS`). Deployment state reads it: while the plugin is enabled and approved but not loaded
   * on a replica, calls on these mount points fail closed there.
   */
  policyHooks?: PolicyHook[];
  /**
   * Model purposes (`ctx.models`): each key must be `<extension name>.<name>`; an org admin maps
   * each to a model of its `kind`. `ctx.models.embed` accepts the `embedding` ones, `generateImage`
   * the `image_generation` ones.
   */
  models?: {
    purpose: string;
    kind: "chat" | "embedding" | "image_generation";
    label: { zh: string; en: string };
    /** Optional localized help shown beside the model selector for this purpose. */
    description?: { zh: string; en: string };
  }[];
  /** ctx.storage (object storage, keys confined under `plugins/<plugin name>/<orgId>/`). */
  storage?: boolean;
  /** Domains accessed; displayed only, not enforced. */
  network?: string[];
  /**
   * Client code: the package's `client` section (a browser bundle the web app loads for the
   * extension's orgs). Sensitive and blocking; required when `ui.components` lists anything.
   */
  client?: boolean;
  /**
   * The ids of the `ui` contributions, one list per kind (each id in exactly one list): `views`
   * are recorded in the snapshot without blocking the load; `embeds` and `components` block the
   * load until approved and are sensitive. `components` needs `client: true`.
   */
  ui?: {
    views?: string[];
    embeds?: string[];
    components?: string[];
    queries?: string[];
    actions?: string[];
  };
  /**
   * Setup check ids registered with `ctx.setup.check` (each matches `SETUP_CHECK_ID_RE`, at most
   * `SETUP_CHECK_LIMITS.idsPerExtension`). Recorded in the snapshot and shown at review as
   * `setupCheck:<id>`, but never blocks loading: a check receives only data the extension already
   * receives for the same target.
   */
  setupChecks?: string[];
  /**
   * The dial-in channel (`ctx.dialIn`): machines connect to the deployment and serve this
   * extension's devices, speaking `protocol` (`<name>/<major>`, {@link DIAL_IN_PROTOCOL_RE}) inside
   * the kernel's envelope. Only for an extension that provides `device-provider@2`; its provider
   * then implements `dialIn` (`DialInHandler`).
   */
  dialIn?: { protocol: string };
  /**
   * `ctx.deviceAccess`: services this extension runs in the conversation's device and reaches
   * through requests and viewer streams. `services` lists 1 to
   * {@link DEVICE_ACCESS_MAX_SERVICES} service names ({@link DEVICE_SERVICE_NAME_RE}); a service
   * not listed is refused. Any extension may declare it (no `provides` needed). `loopbackPorts`:
   * the extension's services may be granted exact loopback ports of the device
   * (`ctx.deviceAccess.grantLoopbackPort`, and the loopback ask raised from `reportBlockedHosts`);
   * without it a loopback refusal only gets a note.
   */
  deviceAccess?: {
    services: string[];
    loopbackPorts?: boolean;
    siteAccess?: boolean;
    /**
     * The services (each also listed in `services`) that may run on the owner's personal machine
     * outside the device sandbox (`DeviceServiceSpec.host`).
     */
    hostServices?: string[];
    /** Reviewed signing text templates, keyed by id. At most 16, with 300 characters per language. */
    signingTexts?: Record<string, SigningTextTemplate>;
  };
  /**
   * `ctx.triggers`: the event types this extension may emit (at most {@link TRIGGER_MAX_TYPES},
   * each matching {@link TRIGGER_TYPE_RE}). An emit of another type is refused.
   */
  triggers?: { emit: string[] };
  /**
   * `ctx.inbox`: personal inbox items for the members of orgs that enabled the extension, each
   * linking only to the extension's own pages, with buttons that call its UI actions as the
   * person who clicks.
   */
  inbox?: boolean;
  /** `ctx.agents`: which agents a member of an org that enabled the extension may use. */
  agents?: { read: true };
  /**
   * `ctx.conversations`: the conversations serving the extension's own subjects (metadata only,
   * never content).
   */
  conversations?: { subjects: true };
  /** `ctx.people`: names and avatars of an org's members (never email or other profile fields). */
  people?: { read: true; fields?: PeopleField[] };
  /** A connector provider may act with the linked personal credentials of the acting account. */
  personalCredentials?: boolean;
}

/** The most services `permissions.deviceAccess.services` may list. */
export const DEVICE_ACCESS_MAX_SERVICES = 4;

/** Hook mount points (a closed list, see the overall design 2.4). */
export const HOOK_MOUNT_POINTS = [
  "session.start",
  "session.end",
  "agent.preStep",
  "model.request",
  "model.response",
  "tool.preExecute",
  "tool.postExecute",
  "usage.report",
  "org.member_removed",
  "agent.deleted",
  "org.deleted",
  "run.lifecycle",
] as const;

/** A hook mount point name. */
export type HookMountPoint = (typeof HOOK_MOUNT_POINTS)[number];

const HOOKS: ReadonlySet<string> = new Set(HOOK_MOUNT_POINTS);

/**
 * A platform API the extension may not use now: its manifest does not declare it, the platform
 * revoked it for this revision, or the kernel cannot confirm the revision's grant right now (the
 * message says which).
 */
export class ExtensionPermissionError extends Error {
  /**
   * `message`: the kernel's own wording; without it the manifest is named as the cause.
   */
  constructor(plugin: string, what: string, message?: string) {
    super(
      message ?? `extension ${plugin}: not allowed; declare "${what}" in the extension manifest`,
    );
    this.name = "ExtensionPermissionError";
  }
}

/** A kernel capability has no available provider. */
export class ExtensionPointUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtensionPointUnavailableError";
  }
}

export const PERMISSION_DECLARATION_KEYS = [
  "fullAccess",
  "net",
  "kv",
  "lock",
  "bus",
  "queue",
  "outbox",
  "secrets",
  "secretReferences",
  "credentialPlacements",
  "channelCredentials",
  "pushDelivery",
  "identityPolicy",
  "secretsRawRead",
  "http",
  "tools",
  "silentTools",
  "hooks",
  "policyHooks",
  "models",
  "storage",
  "network",
  "ui",
  "client",
  "setupChecks",
  "dialIn",
  "deviceAccess",
  "triggers",
  "inbox",
  "agents",
  "conversations",
  "people",
  "personalCredentials",
] as const;
const KEYS: ReadonlySet<string> = new Set(PERMISSION_DECLARATION_KEYS);
const POLICY: ReadonlySet<string> = new Set(POLICY_HOOKS);
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function netErrors(net: unknown): string[] {
  if (
    !isObj(net) ||
    Object.keys(net).some((key) => key !== "privateEndpoints" && key !== "deviceEngine")
  ) {
    return ["permissions.net accepts only privateEndpoints and deviceEngine"];
  }
  if (net.privateEndpoints === undefined && net.deviceEngine === undefined)
    return ["permissions.net needs privateEndpoints or deviceEngine"];
  return [
    ...netListErrors(net.privateEndpoints, "privateEndpoints", "alias"),
    ...netListErrors(net.deviceEngine, "deviceEngine", "name"),
  ];
}

function netListErrors(
  list: unknown,
  family: "privateEndpoints" | "deviceEngine",
  field: "alias" | "name",
): string[] {
  if (list === undefined) return [];
  const label = `permissions.net.${family}`;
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

/**
 * Validates the permission manifest and returns the list of errors (empty means valid). `provides`
 * is the manifest's `provides` (`permissions.dialIn` needs `device-provider@2` in it).
 */
export function validatePermissions(
  plugin: string,
  p: unknown,
  provides: readonly string[] = [],
): string[] {
  if (p === undefined) return [];
  if (!isObj(p)) return ["permissions must be an object"];
  const normalized = normalizePermissionDeclarations(p);
  const value = normalized.permissions as Record<string, unknown>;
  const errs = normalized.errors;
  return [...errs, ...validateNormalizedPermissions(plugin, value, provides)];
}

function validateNormalizedPermissions(
  plugin: string,
  p: Record<string, unknown>,
  provides: readonly string[],
): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(p)) {
    if (!KEYS.has(k)) errs.push(`unknown permissions key "${k}"`);
  }
  const fullAccess = p.fullAccess;
  if (fullAccess !== undefined) {
    if (!isObj(fullAccess) || Object.keys(fullAccess).some((key) => key !== "rawEgress")) {
      errs.push("permissions.fullAccess accepts only rawEgress");
    } else if (fullAccess.rawEgress !== undefined) {
      const rawEgress = fullAccess.rawEgress;
      if (
        !isObj(rawEgress) ||
        Object.keys(rawEgress).some((key) => key !== "purpose") ||
        !validPermissionPurpose(rawEgress.purpose)
      ) {
        errs.push("permissions.fullAccess.rawEgress needs a purpose with nonempty zh/en text");
      }
    }
  }
  if (
    p.pushDelivery !== undefined &&
    (!provides.includes("push-provider@1") ||
      !pushDeliveryEndpointsSchema.safeParse(p.pushDelivery).success)
  ) {
    errs.push("permissions.pushDelivery requires push-provider@1 and unique reviewed endpoints");
  }
  if (p.channelCredentials !== undefined) {
    const result = channelCredentialsSchema.safeParse(p.channelCredentials);
    if (!provides.includes("channel@1") || !result.success) {
      errs.push(
        "permissions.channelCredentials requires channel@1 and unique operations for one platform",
      );
    } else {
      const checks = p.setupChecks;
      if (
        result.data.some(({ scheme }) => scheme === "lark-login-tenant") &&
        (!provides.includes("identity-source@1") ||
          identityPolicySchema.safeParse(p.identityPolicy).data?.verification.kind !==
            "lark-profile")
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
  }
  if (p.credentialPlacements !== undefined) {
    const placements = credentialPlacementsSchema.safeParse(p.credentialPlacements);
    if (!placements.success) {
      errs.push(
        "permissions.credentialPlacements needs unique, bounded credential operations with reviewed destinations and purposes",
      );
    } else if (
      placements.data.some(({ operation }) => {
        const point = operation.split(".")[0];
        return !provides.includes(point === "model-provider" ? "model-provider@2" : `${point}@1`);
      })
    ) {
      errs.push(
        "permissions.credentialPlacements must name an operation on an extension point the plugin provides",
      );
    }
  }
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
  for (const k of [
    "secrets",
    "storage",
    "client",
    "inbox",
    "kv",
    "lock",
    "bus",
    "queue",
    "outbox",
  ]) {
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
    )
      errs.push(`permissions.${k} must be { ${flag}: true }`);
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
  const tools = p.tools === undefined ? [] : strList("permissions.tools", p.tools, errs);
  if (p.silentTools !== undefined) {
    for (const name of strList("permissions.silentTools", p.silentTools, errs)) {
      if (!EXTENSION_TOOL_NAME.test(name)) {
        errs.push(`permissions.silentTools name must match ${EXTENSION_TOOL_NAME}: "${name}"`);
      }
      if (!tools.includes(name)) {
        errs.push(`permissions.silentTools names tool "${name}" missing from permissions.tools`);
      }
    }
  }
  if (p.hooks !== undefined) {
    for (const h of strList("permissions.hooks", p.hooks, errs)) {
      if (!HOOKS.has(h)) {
        errs.push(
          `permissions.hooks has unknown hook "${h}" (allowed: ${HOOK_MOUNT_POINTS.join(", ")})`,
        );
      }
    }
  }
  if (p.policyHooks !== undefined) {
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
  if (p.network !== undefined) {
    for (const d of strList("permissions.network", p.network, errs)) {
      if (!DOMAIN_RE.test(d)) errs.push(`permissions.network entry "${d}" is not a valid domain`);
    }
  }
  if (p.http !== undefined) {
    if (!Array.isArray(p.http)) errs.push("permissions.http must be an array");
    else {
      const shapeErrors = errs.length;
      const seen = new Set<string>();
      for (const r of p.http) {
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
      if (errs.length === shapeErrors) errs.push(...httpRouteProblems(p.http as HttpPermission[]));
    }
  }
  if (p.ui !== undefined) {
    if (!isObj(p.ui)) errs.push("permissions.ui must be an object");
    else {
      for (const k of Object.keys(p.ui)) {
        if (!["views", "embeds", "components", "queries", "actions"].includes(k))
          errs.push(`unknown permissions.ui key "${k}"`);
      }
      for (const field of ["components", "queries", "actions"]) {
        if (p.ui[field] !== undefined) strList(`permissions.ui.${field}`, p.ui[field], errs);
      }
      const views =
        p.ui.views === undefined ? [] : strList("permissions.ui.views", p.ui.views, errs);
      const embeds =
        p.ui.embeds === undefined ? [] : strList("permissions.ui.embeds", p.ui.embeds, errs);
      for (const id of views) {
        if (embeds.includes(id)) errs.push(`permissions.ui id "${id}" is in both views and embeds`);
      }
    }
  }
  if (p.setupChecks !== undefined) {
    const ids = strList("permissions.setupChecks", p.setupChecks, errs);
    for (const id of ids) {
      if (!SETUP_CHECK_ID_RE.test(id)) {
        errs.push(`permissions.setupChecks id "${id}" must match ${SETUP_CHECK_ID_RE}`);
      }
    }
    if (ids.length > SETUP_CHECK_LIMITS.idsPerExtension) {
      errs.push(`permissions.setupChecks has more than ${SETUP_CHECK_LIMITS.idsPerExtension} ids`);
    }
  }
  if (p.models !== undefined) {
    if (!Array.isArray(p.models)) errs.push("permissions.models must be an array");
    else {
      const seen = new Set<string>();
      for (const m of p.models) {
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
        if (seen.has(m.purpose))
          errs.push(`permissions.models has duplicate purpose "${m.purpose}"`);
        seen.add(m.purpose);
      }
    }
  }
  if (p.dialIn !== undefined) {
    if (
      !isObj(p.dialIn) ||
      Object.keys(p.dialIn).some((k) => k !== "protocol") ||
      typeof p.dialIn.protocol !== "string" ||
      !DIAL_IN_PROTOCOL_RE.test(p.dialIn.protocol)
    ) {
      errs.push(
        `permissions.dialIn must be { protocol: "<name>/<major>" } matching ${DIAL_IN_PROTOCOL_RE}`,
      );
    }
    if (!provides.includes(DEVICE_PROVIDER_EXTENSION_POINT)) {
      errs.push(`permissions.dialIn needs "${DEVICE_PROVIDER_EXTENSION_POINT}" in provides`);
    }
  }
  if (p.deviceAccess !== undefined) {
    if (
      !isObj(p.deviceAccess) ||
      Object.keys(p.deviceAccess).some(
        (k) =>
          k !== "services" &&
          k !== "loopbackPorts" &&
          k !== "siteAccess" &&
          k !== "hostServices" &&
          k !== "signingTexts",
      ) ||
      (p.deviceAccess.loopbackPorts !== undefined &&
        typeof p.deviceAccess.loopbackPorts !== "boolean") ||
      (p.deviceAccess.siteAccess !== undefined && typeof p.deviceAccess.siteAccess !== "boolean")
    ) {
      errs.push(
        "permissions.deviceAccess must be { services: string[], loopbackPorts?: boolean, siteAccess?: boolean, hostServices?: string[], signingTexts?: Record<string, { zh: string, en: string }> }",
      );
    } else {
      const names = strList("permissions.deviceAccess.services", p.deviceAccess.services, errs);
      if (Array.isArray(p.deviceAccess.services)) {
        const n = p.deviceAccess.services.length;
        if (n < 1 || n > DEVICE_ACCESS_MAX_SERVICES)
          errs.push(
            `permissions.deviceAccess.services must list 1 to ${DEVICE_ACCESS_MAX_SERVICES} services`,
          );
      }
      for (const name of names) {
        if (!DEVICE_SERVICE_NAME_RE.test(name))
          errs.push(
            `permissions.deviceAccess.services entry "${name}" must match ${DEVICE_SERVICE_NAME_RE}`,
          );
      }
      if (p.deviceAccess.hostServices !== undefined) {
        const hosts = strList(
          "permissions.deviceAccess.hostServices",
          p.deviceAccess.hostServices,
          errs,
        );
        for (const h of hosts) {
          if (!names.includes(h))
            errs.push(
              `permissions.deviceAccess.hostServices "${h}" is not in deviceAccess.services`,
            );
        }
      }
      const signingTexts = p.deviceAccess.signingTexts;
      if (signingTexts !== undefined) {
        const label = "permissions.deviceAccess.signingTexts";
        if (!Array.isArray(p.deviceAccess.hostServices) || p.deviceAccess.hostServices.length === 0)
          errs.push(`${label} requires at least one hostServices entry`);
        if (!isObj(signingTexts) || Object.keys(signingTexts).length > 16) {
          errs.push(`${label} must be a record of at most 16 templates`);
        } else {
          for (const [id, template] of Object.entries(signingTexts)) {
            if (!SIGNING_TEXT_ID_RE.test(id))
              errs.push(`${label} id "${id}" must match ${SIGNING_TEXT_ID_RE}`);
            if (
              !validPermissionPurpose(template) ||
              [...template.zh].length > 300 ||
              [...template.en].length > 300
            )
              errs.push(
                `${label} "${id}" needs nonempty zh and en text of at most 300 characters each`,
              );
            else if (
              stripUnsafeSigningCharacters(template.zh) !== template.zh ||
              stripUnsafeSigningCharacters(template.en) !== template.en
            )
              errs.push(
                `${label} "${id}" must not contain control or format characters or line or paragraph separators`,
              );
            else if (
              !hasValidSigningPlaceholders(template.zh) ||
              !hasValidSigningPlaceholders(template.en)
            )
              errs.push(`${label} "${id}" needs balanced {name} placeholders`);
          }
        }
      }
    }
  }
  if (p.triggers !== undefined) {
    if (!isObj(p.triggers) || Object.keys(p.triggers).some((k) => k !== "emit")) {
      errs.push("permissions.triggers must be { emit: string[] }");
    } else {
      const types = strList("permissions.triggers.emit", p.triggers.emit, errs);
      if (types.length > TRIGGER_MAX_TYPES)
        errs.push(`permissions.triggers.emit lists at most ${TRIGGER_MAX_TYPES} types`);
      for (const t of types) {
        if (!TRIGGER_TYPE_RE.test(t))
          errs.push(`permissions.triggers.emit entry "${t}" must match ${TRIGGER_TYPE_RE}`);
      }
    }
  }
  return errs;
}

const UI_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const UI_TITLE_MAX = 100;
const UI_EMBED_PREFIX = "/ui/";

/**
 * Checks the structure of the manifest's `ui` and cross-checks it with the permission manifest;
 * returns the problems (empty = valid). Only structural problems (UI slots spec §3.2, client
 * extensions spec §5.1): each contribution's id is listed in the list of its kind,
 * `permissions.ui.views` (view), `permissions.ui.embeds` (embed) or `permissions.ui.components`
 * (component), an id is in at most one of the three, and `permissions.ui` lists no id the `ui`
 * lacks; `permissions.ui.components` needs `permissions.client: true`; an embed's path starts with
 * `/ui/` and is declared in `permissions.http` as GET, a view or component has no path; exactly one
 * of `slot` (a well-formed slot reference) and `place` (a known place); for a slot the catalog
 * knows at the version named, a kind it accepts and, unless an alias, the icon it requires. An
 * unknown slot id or version is not a problem here: `resolveUiSlots` drops that contribution and
 * the rest of the extension loads.
 * Assumes `permissions` passed {@link validatePermissions}.
 */
/**
 * The `surfaces` of `access: "embed"` routes against the manifest's contributions (plan task
 * 3.2c): each id must be a `kind: "embed"` contribution of this manifest. Assumes the routes passed
 * {@link validatePermissions}.
 */
export function embedSurfaceProblems(ui: unknown, permissions: unknown): string[] {
  const http = isObj(permissions) && Array.isArray(permissions.http) ? permissions.http : [];
  const embeds = new Set(
    (Array.isArray(ui) ? ui : [])
      .filter((c): c is Record<string, unknown> => isObj(c) && c.kind === "embed")
      .map((c) => c.id),
  );
  const problems: string[] = [];
  for (const route of http) {
    if (!isObj(route) || route.access !== "embed" || !Array.isArray(route.surfaces)) continue;
    for (const surface of route.surfaces) {
      if (!embeds.has(surface)) {
        problems.push(
          `permissions.http route "${String(route.method)} ${String(route.path)}" surface "${String(surface)}" is not an embed contribution of this extension`,
        );
      }
    }
  }
  return problems;
}

export function validateUiContributions(ui: unknown, permissions: unknown): string[] {
  const normalized = normalizePermissionDeclarations(permissions).permissions;
  const perms = isObj(normalized) ? normalized : {};
  const pui = isObj(perms.ui) ? perms.ui : {};
  const listed = (k: "views" | "embeds" | "components"): string[] =>
    Array.isArray(pui[k])
      ? (pui[k] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
  const views = listed("views");
  const embeds = listed("embeds");
  const components = listed("components");
  // an id in more than one list is reported once, not again as a mismatch of each list
  const multiListed = new Set<string>();
  for (const id of new Set([...views, ...embeds, ...components])) {
    if ([views, embeds, components].filter((l) => l.includes(id)).length > 1) multiListed.add(id);
  }
  const gets = new Set(
    (Array.isArray(perms.http) ? perms.http : [])
      .filter(
        (r): r is Record<string, unknown> =>
          isObj(r) && r.method === "GET" && r.access === "public",
      )
      .map((r) => r.path),
  );
  const errs: string[] = [];
  for (const id of multiListed)
    errs.push(
      `ui "${id}" is listed in more than one of permissions.ui.views / embeds / components`,
    );
  if (components.length > 0 && perms.client !== true)
    errs.push("permissions.ui.components needs permissions.client: true");
  const contributions: unknown[] = [];
  if (ui !== undefined) {
    if (!Array.isArray(ui)) errs.push("ui must be an array");
    else contributions.push(...ui);
  }
  const seen = new Map<string, UiContribution["kind"]>();
  contributions.forEach((c, i) => {
    const at = `ui[${i}]`;
    if (!isObj(c)) {
      errs.push(`${at} must be an object`);
      return;
    }
    if (typeof c.id !== "string" || !UI_ID_RE.test(c.id)) {
      errs.push(`${at}.id must match ${UI_ID_RE}`);
      return;
    }
    const id = c.id;
    const title = isObj(c.title) ? c.title : undefined;
    if (
      !title ||
      [title.zh, title.en].some((t) => typeof t !== "string" || t === "" || t.length > UI_TITLE_MAX)
    )
      errs.push(`ui "${id}" title needs non-empty zh and en of at most ${UI_TITLE_MAX} characters`);
    // the slot it names, when it is well formed (known to the catalog or not)
    const slotRef = typeof c.slot === "string" ? parseSlotRef(c.slot) : null;
    if (slotRef === null)
      errs.push(`ui "${id}" slot must be a slot reference like "org.page" or "org.page@1"`);
    if (c.after !== undefined && typeof c.after !== "string")
      errs.push(`ui "${id}" after must be a string`);
    if (c.kind !== "view" && c.kind !== "embed" && c.kind !== "component") {
      errs.push(`ui "${id}" kind must be view, embed or component`);
      return;
    }
    if (c.compact !== undefined && !isCompactForm(c.compact))
      errs.push(`ui "${id}" compact must be one of kept, drawer, hidden`);
    if (c.icon !== undefined && !(UI_ICONS as readonly unknown[]).includes(c.icon))
      errs.push(`ui "${id}" icon must be one of ${UI_ICONS.join(", ")}`);
    // the slot checks describe only the catalog's version: another version is left to
    // resolveUiSlots, which drops it (unsupported-version) without failing the extension
    const known = slotRef === null ? undefined : uiSlot(slotRef.id);
    const spec = known !== undefined && known.version === slotRef?.version ? known : undefined;
    if (spec !== undefined) {
      if (!spec.accepts.includes(c.kind))
        errs.push(`ui "${id}" slot ${spec.id} does not accept kind ${c.kind}`);
      if (spec.icon === "required" && c.icon === undefined)
        errs.push(`ui "${id}" slot ${spec.id} needs an icon`);
    }
    if (seen.has(id)) errs.push(`ui has duplicate id "${id}"`);
    seen.set(id, c.kind);
    if (c.frame !== undefined || c.nav !== undefined) {
      const onPage = slotRef?.id === "org.page" && c.kind === "component";
      for (const [k, allowed] of [
        ["frame", UI_PAGE_FRAMES],
        ["nav", UI_PAGE_NAVS],
      ] as const) {
        if (c[k] === undefined) continue;
        if (!onPage)
          errs.push(`ui "${id}" ${k} is only allowed on a component of the org.page slot`);
        else if (!(allowed as readonly unknown[]).includes(c[k]))
          errs.push(`ui "${id}" ${k} must be one of ${allowed.join(", ")}`);
      }
    }
    if (c.kind === "view") {
      if (c.path !== undefined) errs.push(`ui "${id}" path is only allowed for kind embed`);
      if (!views.includes(id) && !multiListed.has(id))
        errs.push(`ui "${id}" (view) must be listed in permissions.ui.views`);
      return;
    }
    if (c.kind === "component") {
      if (c.path !== undefined) errs.push(`ui "${id}" is a component and cannot have a path`);
      if (!components.includes(id) && !multiListed.has(id))
        errs.push(`ui "${id}" is a component; list it in permissions.ui.components`);
      return;
    }
    if (!embeds.includes(id) && !multiListed.has(id))
      errs.push(`ui "${id}" (embed) must be listed in permissions.ui.embeds`);
    if (typeof c.path !== "string" || !c.path.startsWith(UI_EMBED_PREFIX)) {
      errs.push(`ui "${id}" (embed) path must start with "${UI_EMBED_PREFIX}"`);
    } else if (!gets.has(c.path)) {
      errs.push(
        `ui "${id}" embed path "${c.path}" must be declared in permissions.http as GET with access public`,
      );
    }
  });
  for (const [k, kind, ids] of [
    ["views", "view", views],
    ["embeds", "embed", embeds],
  ] as const) {
    for (const id of ids) {
      if (seen.get(id) !== kind && !multiListed.has(id))
        errs.push(`permissions.ui.${k} entry "${id}" has no matching ${kind} contribution in ui`);
    }
  }
  for (const id of components) {
    if (seen.get(id) !== "component" && !multiListed.has(id))
      errs.push(`permissions.ui.components lists "${id}", which is not a component contribution`);
  }
  return errs;
}
