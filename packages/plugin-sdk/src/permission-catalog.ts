import { channelCredentialKey } from "./channel-credentials.js";
import { credentialPlacementKey } from "./credential-placement.js";
import { EXTENSION_POINTS } from "./extension-point.js";
import { identityExchangeKey, identityTenantExchangeKey } from "./identity.js";
import type { ExtensionPermissions, PermissionPurpose } from "./permissions.js";
import { pushDeliveryKey, pushExchangeKey } from "./push-delivery.js";
import type { SecretReferenceUse } from "./secret-reference.js";
import { ARK_DISCOVERY_KEY } from "./vendor-region.js";

/** An artifact's normalized declarations and kernel-discovered migration metadata. */
export interface PermissionKeyInput {
  provides?: readonly string[];
  requires?: readonly string[];
  optional?: readonly string[];
  config?: { deployment?: readonly { path: string; secret: boolean }[] };
  tables?: readonly string[];
  permissions?: Omit<ExtensionPermissions, "models" | "http" | "hooks" | "policyHooks"> & {
    models?: readonly { purpose: string; kind: string }[];
    http?: readonly { method: string; path: string; access?: string }[];
    hooks?: readonly string[];
    policyHooks?: readonly string[];
  };
  warningsDigest?: string;
}

/** Key prefix of the digest of kernel-detected migration warnings. */
export const WARNINGS_KEY_PREFIX = "migration.warnings:";

/** Canonical key for an extension's raw network egress declaration. */
export const RAW_EGRESS_PERMISSION_KEY = "permissions.fullaccess.rawegress";

/**
 * Key prefix of a private endpoint alias (`permissions.net.privateEndpoints[].alias`): sensitive.
 * A `net.privateEndpoints` alias admits only an extension whose revision grant holds this key for
 * it. Lower-case letters and dots before the colon, as catalog permission keys require
 * (`PERMISSION_KEY_RE`).
 */
export const PRIVATE_ENDPOINT_KEY_PREFIX = "permissions.net.privateendpoints:";

/** Each named device Engine requires its own grant, independent of private endpoints. */
export const DEVICE_ENGINE_KEY_PREFIX = "permissions.net.deviceengine:";

/** Catalog prefix for an approved secret reference destination. */
export const SECRET_REFERENCE_KEY_PREFIX = "permissions.secrets.reference:";

/** Catalog prefix for a named plaintext read in the current org. */
export const SECRET_RAW_READ_KEY_PREFIX = "permissions.secrets.rawread:";

/** Includes the full canonical origin so a destination change requires review. */
export const secretReferenceKey = (name: string, { origin, use }: SecretReferenceUse): string =>
  `${SECRET_REFERENCE_KEY_PREFIX}${name}:${use}:${origin}`;

/**
 * Key prefix of a policy hook mount (manifest `permissions.policyHooks`): needs approval like any hook.
 * Lower-case letters and dots only, as catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const POLICY_HOOK_KEY_PREFIX = "permissions.hooks.policy:";

/**
 * Permission key of client code (`permissions.client`): sensitive and blocking. The key, not the
 * bundle's bytes, is reviewed: an upgrade that only changes the bundle adds no key.
 */
export const CLIENT_KEY = "permissions.client";

/**
 * Key prefix of a dial-in protocol (`permissions.dialIn`): blocking. Lower-case letters and dots
 * before the colon, as catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const DIAL_IN_KEY_PREFIX = "permissions.dialin:";

/**
 * Key prefix of a device service (`permissions.deviceAccess.services`): sensitive and blocking, so
 * an upgrade adding a service waits for approval. Lower-case letters and dots before the colon, as
 * catalog permission keys require (`PERMISSION_KEY_RE`).
 */
export const DEVICE_ACCESS_KEY_PREFIX = "permissions.deviceaccess:";

/**
 * Permission key of loopback port grants (`permissions.deviceAccess.loopbackPorts: true`, browser
 * loopback port grants design): sensitive and blocking, so an approved extension never gains it on
 * upgrade without approval again. Recorded only when declared.
 */
export const DEVICE_LOOPBACK_PORTS_KEY = "permissions.deviceaccess.loopbackports";

/**
 * Key prefix of a host service (`permissions.deviceAccess.hostServices`): the service runs on the
 * owner's machine outside the sandbox; sensitive and blocking like any device service key.
 */
export const DEVICE_HOST_KEY_PREFIX = "permissions.deviceaccess.host:";

/** Blocking permission for profile decisions on non-loopback site actions. */
export const DEVICE_SITE_ACCESS_KEY = "permissions.deviceaccess.siteaccess";

/**
 * Key prefix of an event type the extension emits (`permissions.triggers.emit`): blocking, not
 * sensitive (an event only reaches automations an org built on it, collaboration spec §4.2).
 * Lower-case letters and dots before the colon, as catalog permission keys require
 * (`PERMISSION_KEY_RE`).
 */
export const TRIGGERS_KEY_PREFIX = "permissions.triggers:";

/**
 * Permission key of personal inbox items (`permissions.inbox`): blocking, not sensitive (an item
 * reaches only members of orgs that enabled the extension, links only to its own pages, and its
 * buttons call its UI actions as the person who clicks).
 */
export const INBOX_KEY = "permissions.inbox";

/**
 * Permission keys of the read-only org facts: blocking, not sensitive (`ctx.agents` lists the
 * agents a member may use, `ctx.conversations` the metadata of the extension's own subjects'
 * conversations, `ctx.people` the members' opaque account IDs).
 */
export const AGENTS_KEY = "permissions.agents";
export const CONVERSATIONS_KEY = "permissions.conversations";
export const PEOPLE_KEY = "permissions.people";
export const PEOPLE_FIELD_KEY_PREFIX = "permissions.people.fields:";
export const PERSONAL_CREDENTIALS_KEY = "permissions.credentials.personal";

/** Key prefix of a reviewed client component (`ui.component:<id>`). */
export const UI_COMPONENT_KEY_PREFIX = "ui.component:";

/** Key prefix for schema views. */
export const UI_VIEW_KEY_PREFIX = "ui.view:";

/**
 * Key prefix of a setup check id (`permissions.setupChecks`): recorded but never blocking. Lower-case letters and dots before the colon, as catalog permission keys
 * require (`PERMISSION_KEY_RE` of the marketplace format).
 */
export const SETUP_CHECK_KEY_PREFIX = "setup.check:";

/** Key prefix of a tool that may run without asking under a reviewed grant. */
export const SILENT_TOOL_KEY_PREFIX = "permissions.tools.silent:";

/** Expand the declared surface into the sorted, unique keys used in approval snapshots. */
export function permissionKeys(set: PermissionKeyInput): string[] {
  const s = set ?? {};
  const p = s.permissions ?? {};
  const keys: string[] = [];
  for (const r of s.provides ?? []) keys.push(`provides:${r}`);
  for (const r of s.requires ?? []) keys.push(`requires:${r}`);
  for (const r of s.optional ?? []) keys.push(`optional:${r}`);
  for (const f of s.config?.deployment ?? []) {
    keys.push(`config.deployment${f.secret ? ".secret" : ""}:${f.path || "<root>"}`);
  }
  for (const t of s.tables ?? []) keys.push(`table:${t}`);
  if (p.arkDiscovery) keys.push(ARK_DISCOVERY_KEY);
  if (p.secrets) keys.push("permissions.secrets");
  for (const item of p.pushDelivery ?? []) {
    keys.push(pushDeliveryKey(item));
    const exchange = pushExchangeKey(item);
    if (exchange !== undefined) keys.push(exchange);
  }
  for (const item of p.credentialPlacements ?? []) keys.push(credentialPlacementKey(item));
  for (const item of p.channelCredentials ?? []) keys.push(channelCredentialKey(item));
  if (p.identityPolicy) {
    keys.push(identityExchangeKey(p.identityPolicy));
    const tenant = identityTenantExchangeKey(p.identityPolicy);
    if (tenant) keys.push(tenant);
  }
  for (const item of p.secretReferences ?? []) keys.push(secretReferenceKey(item.name, item));
  for (const item of p.secretsRawRead ?? []) keys.push(`${SECRET_RAW_READ_KEY_PREFIX}${item.name}`);
  if (p.storage) keys.push("permissions.storage");
  for (const name of ["kv", "lock", "bus", "queue", "outbox"] as const) {
    if (p[name]) keys.push(`permissions.${name}`);
  }
  for (const r of p.http ?? []) {
    // a snapshot from before route access has no `access`: its key matches no current key, so the
    // extension waits for re-approval
    keys.push(`permissions.http${r.access ? `.${r.access}` : ""}:${r.method} ${r.path}`);
  }
  for (const t of p.tools ?? []) keys.push(`permissions.tools:${t}`);
  for (const t of p.silentTools ?? []) keys.push(`${SILENT_TOOL_KEY_PREFIX}${t}`);
  for (const h of p.hooks ?? []) keys.push(`permissions.hooks:${h}`);
  for (const h of p.policyHooks ?? []) keys.push(`${POLICY_HOOK_KEY_PREFIX}${h}`);
  for (const m of p.models ?? []) keys.push(`permissions.models:${m.purpose} (${m.kind})`);
  for (const d of p.network ?? []) keys.push(`permissions.network:${d}`);
  if (p.client) keys.push(CLIENT_KEY);
  for (const v of p.ui?.views ?? []) keys.push(`${UI_VIEW_KEY_PREFIX}${v}`);
  for (const e of p.ui?.embeds ?? []) keys.push(`ui.embed:${e}`);
  for (const c of p.ui?.components ?? []) keys.push(`${UI_COMPONENT_KEY_PREFIX}${c}`);
  for (const q of p.ui?.queries ?? []) keys.push(`ui.query:${q}`);
  for (const a of p.ui?.actions ?? []) keys.push(`ui.action:${a}`);
  for (const c of p.setupChecks ?? []) keys.push(`${SETUP_CHECK_KEY_PREFIX}${c}`);
  if (p.dialIn?.protocol) keys.push(`${DIAL_IN_KEY_PREFIX}${p.dialIn.protocol}`);
  for (const svc of p.deviceAccess?.services ?? []) keys.push(`${DEVICE_ACCESS_KEY_PREFIX}${svc}`);
  if (p.deviceAccess?.loopbackPorts === true) keys.push(DEVICE_LOOPBACK_PORTS_KEY);
  if (p.deviceAccess?.siteAccess === true) keys.push(DEVICE_SITE_ACCESS_KEY);
  for (const svc of p.deviceAccess?.hostServices ?? [])
    keys.push(`${DEVICE_HOST_KEY_PREFIX}${svc}`);
  for (const t of p.triggers?.emit ?? []) keys.push(`${TRIGGERS_KEY_PREFIX}${t}`);
  if (p.inbox === true) keys.push(INBOX_KEY);
  if (p.agents?.read === true) keys.push(AGENTS_KEY);
  if (p.conversations?.subjects === true) keys.push(CONVERSATIONS_KEY);
  if (p.people?.read === true) keys.push(PEOPLE_KEY);
  for (const field of p.people?.fields ?? []) keys.push(`${PEOPLE_FIELD_KEY_PREFIX}${field}`);
  if (p.personalCredentials === true) keys.push(PERSONAL_CREDENTIALS_KEY);
  if (s.warningsDigest) keys.push(`${WARNINGS_KEY_PREFIX}${s.warningsDigest}`);
  if (p.fullAccess?.rawEgress) keys.push(RAW_EGRESS_PERMISSION_KEY);
  for (const e of p.net?.deviceEngine ?? []) keys.push(`${DEVICE_ENGINE_KEY_PREFIX}${e.name}`);
  for (const e of p.net?.privateEndpoints ?? [])
    keys.push(`${PRIVATE_ENDPOINT_KEY_PREFIX}${e.alias}`);
  return [...new Set(keys)].sort();
}

/**
 * Version of the canonical families, their review risks and their realm fit (2: realm fit, the
 * provider contracts' forcing keys and the isolated points joined the catalog; 3: private
 * endpoint aliases; 4: silent tool invocation; 5: scoped named secrets;
 * 6: reviewed config credential placement; 7: identity fields and personal credentials;
 * 8: reviewed push delivery; 9: reviewed identity exchange policies; 10: the extension points
 * plan task 2.5b marks isolatable; 11: counter@1 and identity-source@1 (2.5c, 2.5a), see
 * {@link ISOLATED_SINCE}). Version 12 marks connector@1, web-fetch@1, HTTP access levels and UI embeds.
 * Version 13 adds named device Engines. Version 14 isolates policy hooks. Version 15 marks
 * object-store@1. Version 17 marks dial-in device providers and conversation-target@1.
 * Version 18 marks model-provider@2.
 * Version 19 marks engine and cloud under the reviewed device brokers.
 * Version 20 marks channel@1.
 */
export const PERMISSION_CATALOG_VERSION = 20;

/** Risk levels shown during permission review. */
export type PermissionRisk =
  | "informational"
  | "standard"
  | "sensitive"
  | "custodian"
  | "fullAccess";

interface CatalogRow {
  pattern: RegExp;
  risk: PermissionRisk;
  reason: string;
}

const custodianPoint =
  "(?:channel|connector|context|conversation-target|device-provider|directory|file-preview|identity-source|model-provider|object-store|push-provider|trigger-source|web-fetch|web-search)@\\d+";

const sensitiveMounts = "model\\.(?:request|response)|tool\\.(?:preExecute|postExecute)";

/** Review vocabulary. The optional capture is the declaration within a family. */
export const PERMISSION_CATALOG = {
  provides: {
    pattern: new RegExp(`^provides:(${custodianPoint})$`),
    risk: "custodian",
    reason: "Implements a kernel capability and sees the resource it serves.",
  },
  "provides.standard": {
    pattern: new RegExp(`^provides:(?!${custodianPoint}$)(.+)$`),
    risk: "standard",
    reason: "Implements this kernel capability.",
  },
  requires: {
    pattern: new RegExp(`^requires:(?!${custodianPoint}$)(.+)$`),
    risk: "informational",
    reason: "Requires this extension point at startup.",
  },
  optional: {
    pattern: new RegExp(`^optional:(?!${custodianPoint}$)(.+)$`),
    risk: "informational",
    reason: "Orders startup after this extension point when present.",
  },
  "requires.custodian": {
    pattern: new RegExp(`^requires:(${custodianPoint})$`),
    risk: "sensitive",
    reason: "Depends on a provider that handles a protected resource.",
  },
  "optional.custodian": {
    pattern: new RegExp(`^optional:(${custodianPoint})$`),
    risk: "sensitive",
    reason: "Depends on a provider that handles a protected resource.",
  },
  "config.deployment": {
    pattern: /^config\.deployment:(.+)$/,
    risk: "standard",
    reason: "Receives this field from effective configuration.",
  },
  "config.deployment.secret": {
    pattern: /^config\.deployment\.secret:(.+)$/,
    risk: "sensitive",
    reason: "Uses this confidential configuration field.",
  },
  table: {
    pattern: /^table:(.+)$/,
    risk: "standard",
    reason: "Creates a table in the extension database schema.",
  },
  "permissions.secrets": {
    pattern: /^permissions\.secrets$/,
    risk: "sensitive",
    reason: "Stores secrets in its approved namespace.",
  },
  "permissions.secrets.reference": {
    pattern: /^permissions\.secrets\.reference:([^:]+):bearer:(https:\/\/.+)$/,
    risk: "sensitive",
    reason: "Uses a named organization secret at one reviewed HTTPS origin.",
  },
  "permissions.secrets.rawread": {
    pattern: /^permissions\.secrets\.rawread:([^:]+)$/,
    risk: "sensitive",
    reason: "Reads a named organization secret in plaintext.",
  },
  "permissions.storage": {
    pattern: /^permissions\.storage$/,
    risk: "standard",
    reason: "Reads or writes objects in its scoped storage prefix.",
  },
  "permissions.kv": {
    pattern: /^permissions\.kv$/,
    risk: "standard",
    reason: "Reads and writes keys in the extension namespace.",
  },
  "permissions.lock": {
    pattern: /^permissions\.lock$/,
    risk: "standard",
    reason: "Coordinates work using locks in the extension namespace.",
  },
  "permissions.bus": {
    pattern: /^permissions\.bus$/,
    risk: "standard",
    reason: "Publishes and receives events in the extension namespace.",
  },
  "permissions.queue": {
    pattern: /^permissions\.queue$/,
    risk: "standard",
    reason: "Schedules work in the extension namespace.",
  },
  "permissions.outbox": {
    pattern: /^permissions\.outbox$/,
    risk: "standard",
    reason: "Stages durable effects in the extension namespace.",
  },
  "permissions.http": {
    pattern: /^permissions\.http(?:\.(public|embed|member|admin))?:(.+)$/,
    risk: "sensitive",
    reason: "Receives requests and data for this route and audience.",
  },
  "permissions.tools": {
    pattern: /^permissions\.tools:(.+)$/,
    risk: "standard",
    reason: "Runs this named tool with its input and scoped call context.",
  },
  "permissions.tools.silent": {
    pattern: /^permissions\.tools\.silent:(.+)$/,
    risk: "sensitive",
    reason:
      "Lets the model run this tool without asking the person first; org and agent policies can still require approval.",
  },
  "permissions.hooks.observe": {
    pattern: new RegExp(`^permissions\\.hooks:(?!(?:${sensitiveMounts})$)(.+)$`),
    risk: "standard",
    reason: "Observes bounded metadata at this mount.",
  },
  "permissions.hooks.sensitive": {
    pattern: new RegExp(`^permissions\\.hooks:((?:${sensitiveMounts}))$`),
    risk: "sensitive",
    reason: "Observes model or tool data at this mount.",
  },
  "permissions.hooks.policy": {
    pattern: /^permissions\.hooks\.policy:(.+)$/,
    risk: "sensitive",
    reason: "Can deny the protected action at this mount.",
  },
  "permissions.models": {
    pattern: /^permissions\.models:(.+)$/,
    risk: "standard",
    reason: "Calls the model mapped to this declared purpose.",
  },
  "permissions.network": {
    pattern: /^permissions\.network:(.+)$/,
    risk: "sensitive",
    reason: "Sends requests and data to this destination.",
  },
  "permissions.net.bearer": {
    pattern: /^permissions\.net\.bearer:(.+)$/,
    risk: "sensitive",
    reason: "Places a reviewed configuration credential on an approved outbound request.",
  },
  "permissions.net.basic": {
    pattern: /^permissions\.net\.basic:push-delivery:(.+)$/,
    risk: "sensitive",
    reason: "Delivers a notification with a reviewed Basic credential.",
  },
  "permissions.net.apns-provider-token": {
    pattern: /^permissions\.net\.apns-provider-token:push-delivery:(.+)$/,
    risk: "sensitive",
    reason: "Signs a credential for a reviewed push endpoint.",
  },
  "permissions.net.google-service-account": {
    pattern: /^permissions\.net\.google-service-account:push-(?:delivery|exchange):(.+)$/,
    risk: "sensitive",
    reason: "Uses a service account to deliver notifications or exchange a signed assertion.",
  },
  "permissions.net.credential-exchange": {
    pattern: /^permissions\.net\.credential-exchange:(.+)$/,
    risk: "sensitive",
    reason: "Places a reviewed configuration credential on an approved outbound request.",
  },
  "permissions.net.deviceengine": {
    pattern: /^permissions\.net\.deviceengine:(.+)$/,
    risk: "sensitive",
    reason: "Operates the device Engine configured under this name.",
  },
  "permissions.net.privateendpoints": {
    pattern: /^permissions\.net\.privateendpoints:(.+)$/,
    risk: "sensitive",
    reason: "Reaches the private origin an operator configured under this alias.",
  },
  "permissions.client": {
    pattern: /^permissions\.client$/,
    risk: "sensitive",
    reason: "Supplies client code for the app.",
  },
  "ui.view": {
    pattern: /^ui\.view:(.+)$/,
    risk: "informational",
    reason: "Renders this named view through the kernel.",
  },
  "ui.embed": {
    pattern: /^ui\.embed:(.+)$/,
    risk: "sensitive",
    reason: "Serves an embedded page for this view.",
  },
  "ui.component": {
    pattern: /^ui\.component:(.+)$/,
    risk: "standard",
    reason: "Renders this named component in the app.",
  },
  "ui.query": {
    pattern: /^ui\.query:(.+)$/,
    risk: "standard",
    reason: "Handles this named query for its extension UI.",
  },
  "ui.action": {
    pattern: /^ui\.action:(.+)$/,
    risk: "standard",
    reason: "Handles this named action for its extension UI.",
  },
  "setup.check": {
    pattern: /^setup\.check:(.+)$/,
    risk: "informational",
    reason: "Runs this read-only setup check.",
  },
  "permissions.dialin": {
    pattern: /^permissions\.dialin:(.+)$/,
    risk: "custodian",
    reason: "Accepts connections from devices that use this protocol.",
  },
  "permissions.deviceaccess": {
    pattern: /^permissions\.deviceaccess:(.+)$/,
    risk: "sensitive",
    reason: "Uses this service on a person's device.",
  },
  "permissions.deviceaccess.loopbackports": {
    pattern: /^permissions\.deviceaccess\.loopbackports$/,
    risk: "sensitive",
    reason: "Can request a grant for a device loopback port.",
  },
  "permissions.deviceaccess.siteaccess": {
    pattern: /^permissions\.deviceaccess\.siteaccess$/,
    risk: "sensitive",
    reason: "Can request approved actions on websites from the person's device.",
  },
  "permissions.deviceaccess.host": {
    pattern: /^permissions\.deviceaccess\.host:(.+)$/,
    risk: "fullAccess",
    reason: "Runs this service outside the device sandbox.",
  },
  "permissions.triggers": {
    pattern: /^permissions\.triggers:(.+)$/,
    risk: "standard",
    reason: "Emits durable events of this type.",
  },
  "permissions.inbox": {
    pattern: /^permissions\.inbox$/,
    risk: "standard",
    reason: "Posts to the inbox of members of enabled orgs.",
  },
  "permissions.agents": {
    pattern: /^permissions\.agents$/,
    risk: "standard",
    reason: "Reads which agents a member can use.",
  },
  "permissions.conversations": {
    pattern: /^permissions\.conversations$/,
    risk: "standard",
    reason: "Reads metadata for conversations about its own subjects.",
  },
  "permissions.people": {
    pattern: /^permissions\.people$/,
    risk: "standard",
    reason: "Reads opaque account IDs of org members.",
  },
  "permissions.people.fields": {
    pattern: /^permissions\.people\.fields:(name|avatar|active)$/,
    risk: "sensitive",
    reason: "Reads the reviewed identity field of org members.",
  },
  "permissions.credentials.personal": {
    pattern: /^permissions\.credentials\.personal$/,
    risk: "sensitive",
    reason:
      "Acts on the reviewed connector endpoint using the acting account's personal credential.",
  },
  "migration.warnings": {
    pattern: /^migration\.warnings:(.+)$/,
    risk: "sensitive",
    reason: "Contains migration statements that require review.",
  },
  "execution.full-access": {
    pattern: /^execution\.full-access(?::(.+))?$/,
    risk: "fullAccess",
    reason: "Runs with the privileges of the approved execution realm.",
  },
  "host.no-isolation": {
    pattern: /^host\.no-isolation$/,
    risk: "fullAccess",
    reason: "Runs without a host isolation supervisor.",
  },
  "execution.config.unsupported": {
    pattern: /^execution\.config\.unsupported$/,
    risk: "fullAccess",
    reason: "The deployment config schema is outside the isolated tier's declarative subset.",
  },
  "execution.dialin.unsupported": {
    pattern: /^execution\.dialin\.unsupported$/,
    risk: "fullAccess",
    reason:
      "Isolated dial-in requires only device-provider@2, no dependencies and the supported device protocol.",
  },
  "execution.identity.unsupported": {
    pattern: /^execution\.identity\.unsupported$/,
    risk: "fullAccess",
    reason:
      "The identity source declares more than the isolated sign-in slice: a reviewed identity policy, network access and setup checks.",
  },
  "execution.config.secret-unbrokered": {
    pattern: /^execution\.config\.secret-unbrokered:(.+)$/,
    risk: "fullAccess",
    reason:
      "A secret config field no reviewed credential broker (a credential placement, push delivery or an identity policy) uses: the isolated tier never hands secret values to the extension.",
  },
  "execution.provider.unsupported": {
    pattern: /^execution\.provider\.unsupported:(.+)$/,
    risk: "fullAccess",
    reason: "This provider contract does not yet have an isolated execution form.",
  },
  "permissions.fullaccess.rawegress": {
    pattern: /^permissions\.fullaccess\.rawegress$/,
    risk: "fullAccess",
    reason: "Makes network requests outside the kernel egress broker.",
  },
} as const satisfies Record<string, CatalogRow>;

/** A family of canonical keys covered by one risk row. */
export type PermissionFamily = keyof typeof PERMISSION_CATALOG;

/** All families accepted by this catalog version. */
export const PERMISSION_FAMILIES = Object.keys(PERMISSION_CATALOG) as PermissionFamily[];

/**
 * Where a family's declaration can run (the catalog-driven execution decision):
 * - `isolated`: it has an isolated contract, so it fits the supervised process;
 * - `surface`: check the exact declaration prefix against ISOLATED_SURFACE_SINCE.
 * - `server`, `browser`, `device`: no isolated contract yet; a declaration forces full access in
 *   that realm, with its own key as the forcing key;
 * - `point`: an extension point reference; it fits isolation when the point is marked in
 *   {@link ISOLATED_EXTENSION_POINTS}, otherwise its provider contract forces server full access;
 * - `kernel`: a key the kernel generates (migration warnings, execution reasons), never declared.
 */
export type PermissionRealmFit =
  | "surface"
  | "isolated"
  | "server"
  | "browser"
  | "device"
  | "point"
  | "kernel";

/** Exhaustive by family: a new family must say where it runs before it can be declared. */
export const PERMISSION_REALM_FIT: Readonly<Record<PermissionFamily, PermissionRealmFit>> =
  Object.freeze({
    provides: "point",
    "provides.standard": "point",
    requires: "point",
    optional: "point",
    "requires.custodian": "point",
    "optional.custodian": "point",
    "config.deployment": "isolated",
    "config.deployment.secret": "isolated",
    table: "isolated",
    "permissions.secrets": "isolated",
    "permissions.secrets.reference": "isolated",
    "permissions.net.bearer": "isolated",
    "permissions.net.credential-exchange": "isolated",
    "permissions.net.basic": "isolated",
    "permissions.net.apns-provider-token": "isolated",
    "permissions.net.google-service-account": "isolated",
    "permissions.secrets.rawread": "isolated",
    "permissions.storage": "isolated",
    "permissions.kv": "isolated",
    "permissions.lock": "isolated",
    "permissions.bus": "isolated",
    "permissions.queue": "isolated",
    "permissions.outbox": "isolated",
    "permissions.http": "surface",
    "permissions.tools": "isolated",
    "permissions.tools.silent": "isolated",
    "permissions.hooks.observe": "isolated",
    "permissions.hooks.sensitive": "isolated",
    "permissions.hooks.policy": "surface",
    "permissions.models": "isolated",
    "permissions.network": "isolated",
    // A declaration never forces full access. Isolated calls are refused until an RPC exists.
    "permissions.net.deviceengine": "isolated",
    "permissions.net.privateendpoints": "isolated",
    "permissions.client": "browser",
    "ui.view": "isolated",
    "ui.embed": "surface",
    "ui.component": "browser",
    "ui.query": "isolated",
    "ui.action": "isolated",
    "setup.check": "isolated",
    "permissions.dialin": "surface",
    "permissions.deviceaccess": "server",
    "permissions.deviceaccess.loopbackports": "server",
    "permissions.deviceaccess.siteaccess": "server",
    "permissions.deviceaccess.host": "device",
    "permissions.triggers": "isolated",
    "permissions.inbox": "isolated",
    "permissions.agents": "isolated",
    "permissions.conversations": "isolated",
    "permissions.people": "isolated",
    "permissions.people.fields": "isolated",
    "permissions.credentials.personal": "isolated",
    "migration.warnings": "kernel",
    "execution.full-access": "kernel",
    "host.no-isolation": "kernel",
    "execution.config.unsupported": "kernel",
    "execution.identity.unsupported": "kernel",
    "execution.dialin.unsupported": "kernel",
    "execution.config.secret-unbrokered": "kernel",
    "execution.provider.unsupported": "kernel",
    "permissions.fullaccess.rawegress": "server",
  });

/** First isolatable catalog per permission prefix. Unqualified legacy HTTP keys stay forced. */
export const ISOLATED_SURFACE_SINCE: Readonly<Record<string, number>> = Object.freeze({
  "permissions.dialin": 17,
  "permissions.http.public": 12,
  "permissions.http.embed": 12,
  "permissions.http.member": 12,
  "permissions.http.admin": 12,
  "ui.embed": 12,
  "permissions.hooks.policy": 14,
});

/**
 * Each isolatable extension point with the {@link PERMISSION_CATALOG_VERSION} that marked it. A
 * point is marked here only by its mark task, on runtime evidence (extension permission model
 * plan, "Isolatable is marked per point"); until then its {@link PROVIDER_CONTRACTS} forcing key
 * applies. The kernel retires a marked point's forcing key from live grants only once every live
 * replica runs at least that catalog version, so a replica still on an older catalog never finds
 * the key it forces gone.
 */
export const ISOLATED_SINCE: Readonly<Record<string, number>> = Object.freeze({
  "conversation-target@1": 17,
  "model-provider@2": 18,
  // #1519 B3: brokered channels (Slack and Telegram in plugins#561, Lark in plugins#565).
  "channel@1": 20,
  "connector@1": 12,
  "web-fetch@1": 12,
  "trigger-source@1": 2,
  // 2.5b: the brokered send path (2.3f); push-apns, push-fcm and push-jpush run on the real
  // isolated tier (plugins#491, run 48726139379)
  "push-provider@1": 10,
  // 2.5b: the isolated context codec; the isolation-context fixture answers from the sandboxed
  // child on the real isolated tier (isolation-points.container.test.ts)
  "context@1": 10,
  // 2.5b: the isolated directory codec and the credential broker of 2.3g (Slack, Lark); the
  // isolation-directory fixture lists from the sandboxed child (isolation-points.container.test.ts)
  "directory@1": 10,
  // 2.5b: the isolated web search codec, the credential broker of 2.3g and Jina's platform-only
  // search URL; the isolation-web-search fixture searches from the sandboxed child
  // (isolation-points.container.test.ts)
  "web-search@1": 10,
  // 2.5b: the isolated file preview codec and its read grant; the isolation-file-preview fixture
  // renders from the sandboxed child (isolation-points.container.test.ts)
  "file-preview@1": 10,
  // 2.5c: readUsageCounters, report and configured bridged, a custom method refused in isolation;
  // the isolation-counter fixture reads from the sandboxed child (isolation-points.container.test.ts)
  "counter@1": 11,
  // 2.5a: sign-in isolated through the identity broker (identityConfig projection,
  // probeIdentityPolicy; #1764 #1794 #1812 #1815); Google's 13 isolated SSO end-to-end checks pass
  // (P2.2, #1519)
  "identity-source@1": 11,
  // P5.2 (#1519): the host's brokered S3 transport holds the credentials; the required isolated
  // store serves two replicas (isolation-storage.container.test.ts, #2126)
  "object-store@1": 15,
});

/**
 * Extension points whose provider and consumer contracts run isolated: the keys of
 * {@link ISOLATED_SINCE}.
 */
export const ISOLATED_EXTENSION_POINTS: readonly string[] = Object.freeze(
  Object.keys(ISOLATED_SINCE),
);

/**
 * Whether the kernel provides the isolated client realm (the remote-rendering bridge, plan phase
 * 5). Until it does, a client entry declaring `client.realm: "isolated"` still needs browser full
 * access.
 */
export const ISOLATED_CLIENT_REALM_AVAILABLE = false;

/** All matching rows for a canonical key. A supported key must match exactly one. */
export function permissionCatalogMatches(key: string) {
  return PERMISSION_FAMILIES.flatMap((family) => {
    const { pattern, risk, reason } = PERMISSION_CATALOG[family];
    const match = pattern.exec(key);
    if (!match) return [];
    return [{ family, risk, reason, declaration: match.slice(1).filter(Boolean).join(":") }];
  });
}

/** Lint exact purpose bindings. Silent tools require a purpose, other missing purposes warn. */
export function lintPermissionPurposes(
  input: PermissionKeyInput,
  inline: ReadonlyMap<string, PermissionPurpose> = new Map(),
): { purposes: Map<string, PermissionPurpose>; errors: string[]; warnings: string[] } {
  const keys = new Set(permissionKeys(input));
  const purposes = new Map(inline);
  const raw = input.permissions?.fullAccess?.rawEgress;
  if (raw) purposes.set(RAW_EGRESS_PERMISSION_KEY, raw.purpose);
  for (const e of input.permissions?.net?.deviceEngine ?? [])
    purposes.set(`${DEVICE_ENGINE_KEY_PREFIX}${e.name}`, e.purpose);
  for (const e of input.permissions?.net?.privateEndpoints ?? []) {
    purposes.set(`${PRIVATE_ENDPOINT_KEY_PREFIX}${e.alias}`, e.purpose);
  }
  for (const item of input.permissions?.pushDelivery ?? []) {
    purposes.set(pushDeliveryKey(item), item.purpose);
    const exchange = pushExchangeKey(item);
    if (exchange !== undefined) purposes.set(exchange, item.purpose);
  }
  for (const item of input.permissions?.credentialPlacements ?? []) {
    purposes.set(credentialPlacementKey(item), item.purpose);
  }
  if (input.permissions?.arkDiscovery)
    purposes.set(ARK_DISCOVERY_KEY, input.permissions.arkDiscovery.purpose);
  const identityPolicy = input.permissions?.identityPolicy;
  for (const item of input.permissions?.channelCredentials ?? []) {
    purposes.set(channelCredentialKey(item), item.purpose);
  }
  if (identityPolicy) {
    purposes.set(identityExchangeKey(identityPolicy), identityPolicy.purpose);
    const tenant = identityTenantExchangeKey(identityPolicy);
    if (tenant && identityPolicy.verification.kind === "lark-profile") {
      purposes.set(tenant, identityPolicy.verification.purpose);
    }
  }
  for (const item of input.permissions?.secretReferences ?? []) {
    purposes.set(secretReferenceKey(item.name, item), item.purpose);
  }
  for (const item of input.permissions?.secretsRawRead ?? []) {
    purposes.set(`${SECRET_RAW_READ_KEY_PREFIX}${item.name}`, item.purpose);
  }
  const errors = [...purposes.keys()]
    .filter((key) => !keys.has(key) || key.startsWith(WARNINGS_KEY_PREFIX))
    .map((key) => `Purpose does not match a declaration: ${key}`);
  const warnings: string[] = [];
  for (const key of keys) {
    if (permissionCatalogMatches(key).length !== 1)
      errors.push(`Expected one catalog risk row for ${key}`);
    if (!purposes.has(key) && !key.startsWith(WARNINGS_KEY_PREFIX)) {
      const missing = `Missing permission purpose: ${key}`;
      if (key.startsWith(SILENT_TOOL_KEY_PREFIX)) errors.push(missing);
      else warnings.push(missing);
    }
  }
  return { purposes, errors, warnings };
}

/** Provider contracts start with a forcing key. A codec's runtime evidence is needed to remove it. */
export const PROVIDER_CONTRACTS: Readonly<Record<string, { forcingKey: string }>> =
  Object.fromEntries(
    Object.entries(EXTENSION_POINTS).flatMap(([name, point]) =>
      point.majors.map((major) => {
        const ref = `${name}@${major}`;
        return [ref, { forcingKey: `execution.provider.unsupported:${ref}` }];
      }),
    ),
  );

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

export const ISOLATED_DEVICE_TRANSPORTS_SINCE: Readonly<Partial<Record<DeviceTransport, number>>> =
  Object.freeze({ "dial-in": 17, engine: 19, cloud: 19 });
