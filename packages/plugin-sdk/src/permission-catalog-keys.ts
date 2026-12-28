import type { SecretReferenceUse } from "./secret-reference.js";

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
