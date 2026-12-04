import { EXTENSION_POINTS } from "./extension-point.js";
import type { ExtensionPermissions, PermissionPurpose } from "./permissions.js";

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
 * conversations, `ctx.people` the members' names and avatars: no content, no email).
 */
export const AGENTS_KEY = "permissions.agents";
export const CONVERSATIONS_KEY = "permissions.conversations";
export const PEOPLE_KEY = "permissions.people";

/** Key prefix of a client component (`ui.component:<id>`): sensitive and blocking. */
export const UI_COMPONENT_KEY_PREFIX = "ui.component:";

/** Key prefix for schema views. */
export const UI_VIEW_KEY_PREFIX = "ui.view:";

/**
 * Key prefix of a setup check id (`permissions.setupChecks`): recorded but never blocking. Lower-case letters and dots before the colon, as catalog permission keys
 * require (`PERMISSION_KEY_RE` of the marketplace format).
 */
export const SETUP_CHECK_KEY_PREFIX = "setup.check:";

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
  if (p.secrets) keys.push("permissions.secrets");
  if (p.storage) keys.push("permissions.storage");
  for (const r of p.http ?? []) {
    // a snapshot from before route access has no `access`: its key matches no current key, so the
    // extension waits for re-approval
    keys.push(`permissions.http${r.access ? `.${r.access}` : ""}:${r.method} ${r.path}`);
  }
  for (const t of p.tools ?? []) keys.push(`permissions.tools:${t}`);
  for (const h of p.hooks ?? []) keys.push(`permissions.hooks:${h}`);
  for (const h of p.policyHooks ?? []) keys.push(`${POLICY_HOOK_KEY_PREFIX}${h}`);
  for (const m of p.models ?? []) keys.push(`permissions.models:${m.purpose} (${m.kind})`);
  for (const d of p.network ?? []) keys.push(`permissions.network:${d}`);
  if (p.client) keys.push(CLIENT_KEY);
  for (const v of p.ui?.views ?? []) keys.push(`${UI_VIEW_KEY_PREFIX}${v}`);
  for (const e of p.ui?.embeds ?? []) keys.push(`ui.embed:${e}`);
  for (const c of p.ui?.components ?? []) keys.push(`${UI_COMPONENT_KEY_PREFIX}${c}`);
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
  if (s.warningsDigest) keys.push(`${WARNINGS_KEY_PREFIX}${s.warningsDigest}`);
  if (p.fullAccess?.rawEgress) keys.push(RAW_EGRESS_PERMISSION_KEY);
  return [...new Set(keys)].sort();
}

/** Version of the canonical families and their review risks. */
export const PERMISSION_CATALOG_VERSION = 1;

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

const sensitiveMounts = "model\\.(?:request|response)|tool\\.(?:preExecute|postExecute)";

/** Review vocabulary. The optional capture is the declaration within a family. */
export const PERMISSION_CATALOG = {
  provides: {
    pattern: /^provides:(.+)$/,
    risk: "custodian",
    reason: "Implements a kernel capability and sees the resource it serves.",
  },
  requires: {
    pattern: /^requires:(.+)$/,
    risk: "informational",
    reason: "Requires this extension point at startup.",
  },
  optional: {
    pattern: /^optional:(.+)$/,
    risk: "informational",
    reason: "Orders startup after this extension point when present.",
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
    reason: "Reads or stores secrets in its approved namespace.",
  },
  "permissions.storage": {
    pattern: /^permissions\.storage$/,
    risk: "standard",
    reason: "Reads or writes objects in its scoped storage prefix.",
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
    reason: "Reads the names and avatars of org members.",
  },
  "migration.warnings": {
    pattern: /^migration\.warnings:(.+)$/,
    risk: "sensitive",
    reason: "Contains migration statements that require review.",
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

/** The manifest explains a whole enumerated family or one exact declaration within that family. */
export interface PermissionPurposeDeclaration {
  family: PermissionFamily;
  /** The declaration suffix, for example `read` or `public:GET /events`. Omit for the family. */
  declaration?: string;
  purpose: PermissionPurpose;
}

/** All matching rows for a canonical key. A supported key must match exactly one. */
export function permissionCatalogMatches(key: string) {
  return PERMISSION_FAMILIES.flatMap((family) => {
    const { pattern, risk, reason } = PERMISSION_CATALOG[family];
    const match = pattern.exec(key);
    if (!match) return [];
    return [{ family, risk, reason, declaration: match.slice(1).filter(Boolean).join(":") }];
  });
}

/** Resolve manifest purpose rows against actual declarations and report incomplete coverage. */
export function lintPermissionPurposes(
  input: PermissionKeyInput,
  declarations: readonly PermissionPurposeDeclaration[] = [],
): { purposes: Map<string, PermissionPurpose>; errors: string[]; warnings: string[] } {
  const keys = permissionKeys(input);
  const errors: string[] = [];
  const warnings: string[] = [];
  const purposes = new Map<string, PermissionPurpose>();
  const byFamily = new Map<PermissionFamily, { key: string; declaration: string }[]>();
  for (const key of keys) {
    const matches = permissionCatalogMatches(key);
    const match = matches[0];
    if (matches.length !== 1 || !match) {
      errors.push(`Expected one catalog risk row for ${key}`);
      continue;
    }
    const entries = byFamily.get(match.family) ?? [];
    entries.push({ key, declaration: match.declaration });
    byFamily.set(match.family, entries);
  }
  const raw = input.permissions?.fullAccess?.rawEgress;
  if (raw) purposes.set(RAW_EGRESS_PERMISSION_KEY, raw.purpose);

  for (const { family, declaration, purpose } of declarations) {
    const entries = (byFamily.get(family) ?? []).filter(
      (entry) => declaration === undefined || entry.declaration === declaration,
    );
    if (entries.length === 0)
      errors.push(
        `Purpose does not match a declaration: ${family}${declaration === undefined ? "" : `:${declaration}`}`,
      );
    for (const { key } of entries) {
      if (purposes.has(key)) errors.push(`Overlapping purposes for ${key}`);
      else purposes.set(key, purpose);
    }
  }
  for (const key of keys) {
    // The kernel computes migration warning digests after reading SQL.
    if (!purposes.has(key) && !key.startsWith(WARNINGS_KEY_PREFIX))
      warnings.push(`Missing permission purpose: ${key}`);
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
