import type { ChannelCredentialDeclaration } from "../channel-credentials.js";
import type { CredentialPlacementDeclaration } from "../credential-placement.js";
import type { PolicyHook } from "../hooks.js";
import type { HttpPermission } from "../http-access.js";
import type { IdentityPolicy } from "../identity.js";
import type { PushDeliveryEndpoint } from "../push-delivery.js";
import type { SecretRawReadDeclaration, SecretReferenceDeclaration } from "../secret-reference.js";
import type { ArkDiscoveryDeclaration } from "../vendor-region.js";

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
  /** Kernel-signed endpoint discovery for model listings and deployment checks in either tier. */
  arkDiscovery?: ArkDiscoveryDeclaration;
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
  "arkDiscovery",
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

export const UI_EMBED_PREFIX = "/ui/";

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
