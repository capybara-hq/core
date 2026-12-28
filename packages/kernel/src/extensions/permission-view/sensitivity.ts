import {
  CREDENTIAL_PLACEMENT_KEY_PREFIXES,
  IDENTITY_EXCHANGE_KEY_PREFIX,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PUSH_DELIVERY_KEY_PREFIXES,
  RAW_EGRESS_PERMISSION_KEY,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  SILENT_TOOL_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import {
  AGENTS_KEY,
  CLIENT_KEY,
  CONVERSATIONS_KEY,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DIAL_IN_KEY_PREFIX,
  INBOX_KEY,
  PEOPLE_FIELD_KEY_PREFIX,
  PEOPLE_KEY,
  PERSONAL_CREDENTIALS_KEY,
  TRIGGERS_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  WARNINGS_KEY_PREFIX,
} from "../permission-set.js";
import {
  type Category,
  type PermissionItem,
  SENSITIVE_EXTENSION_POINTS,
  type SensitiveReason,
} from "./types.js";

/** The one item of the "client" group (client extensions spec §5.4). */
export const CLIENT_ITEM = "client code";

/** The "deviceAccess" group's item of loopback port grants (`permissions.deviceAccess.loopbackPorts`). */
export const LOOPBACK_PORTS_ITEM = "local ports on the device (loopback)";
export const SITE_ACCESS_ITEM = "profile-approved actions on websites";
/** Item prefix of a host service (`permissions.deviceAccess.hostServices`): `host:<service>`. */
export const HOST_ITEM_PREFIX = "host:";

/** The one item of the "fullAccess" group (`permissions.fullAccess.rawEgress`). */
export const RAW_EGRESS_ITEM = "raw network egress";

/** The one item of the "inbox" group (collaboration spec §4.9). */
export const INBOX_ITEM = "personal inbox items";

/** The items of the read-only org fact groups. */
export const AGENTS_ITEM = "agents a member may use";
export const CONVERSATIONS_ITEM = "conversations of its own subjects";
export const PEOPLE_ITEM = "opaque member IDs";
export const PERSONAL_CREDENTIALS_ITEM = "use the acting account's personal credential";

/** Categories that are always sensitive. */
const ALWAYS_SENSITIVE: ReadonlySet<Category> = new Set<Category>([
  "secrets",
  "publicRoutes",
  "embedRoutes",
  "tools",
  "silentTools",
  "hooks",
  "components",
  "client",
  "deviceAccess",
  "privateEndpoints",
  "peopleFields",
  "personalCredentials",
  "fullAccess",
]);

const CATEGORY_REASON: Partial<Record<Category, SensitiveReason>> = {
  secrets: "secrets",
  publicRoutes: "public_routes",
  embedRoutes: "embed_routes",
  tools: "tools",
  silentTools: "silent_tool",
  hooks: "hooks",
  components: "ui_component",
  client: "client_code",
  deviceAccess: "device_access",
  privateEndpoints: "private_endpoint",
  peopleFields: "people_field",
  personalCredentials: "personal_credential",
  fullAccess: "raw_egress",
};

/**
 * Why an item in a category is sensitive (undefined when it is not; shared by the grouped list, the
 * per-item `added` and the CLI markers): secrets, public routes, tools, hooks and client code are
 * always sensitive, and so are client components (their own group, items are the component ids);
 * {@link SENSITIVE_EXTENSION_POINTS} in "provides"; embedded apps (`embed:<id>`) in "UI".
 */
export function itemReason(category: Category, item: string): SensitiveReason | undefined {
  // storage is not sensitive: ctx.storage keys are prefixed by the kernel with `plugins/<plugin>/<orgId>/`
  if (category === "provides") {
    return SENSITIVE_EXTENSION_POINTS.includes(item)
      ? ((item.split("@")[0] as string).replaceAll("-", "_") as SensitiveReason)
      : undefined;
  }
  if (category === "ui") {
    if (item.startsWith("embed:")) return "ui_embed";
    return undefined;
  }
  if (category === "deviceAccess" && item === LOOPBACK_PORTS_ITEM) return "device_loopback_ports";
  if (category === "deviceAccess" && item === SITE_ACCESS_ITEM) return "device_site_access";
  if (category === "deviceAccess" && item.startsWith(HOST_ITEM_PREFIX))
    return "device_host_service";
  return ALWAYS_SENSITIVE.has(category) ? CATEGORY_REASON[category] : undefined;
}

/** Routes of the `http` group: member and admin (the kernel authenticates a person). */
export const signedIn = (access: string): boolean => access === "member" || access === "admin";

export const routeItem = (r: { method: string; path: string; access: string }): string =>
  `${r.method} ${r.path} (${r.access})`;

export const itemOf = (category: Category, value: string): PermissionItem => {
  const reason = itemReason(category, value);
  return reason === undefined ? { value, sensitive: false } : { value, sensitive: true, reason };
};

const EXACT_KEY_ITEMS: ReadonlyMap<string, { category: Category; item: string }> = new Map([
  ["permissions.secrets", { category: "secrets", item: "secret store" }],
  [CLIENT_KEY, { category: "client", item: CLIENT_ITEM }],
  [INBOX_KEY, { category: "inbox", item: INBOX_ITEM }],
  [RAW_EGRESS_PERMISSION_KEY, { category: "fullAccess", item: RAW_EGRESS_ITEM }],
  [DEVICE_LOOPBACK_PORTS_KEY, { category: "deviceAccess", item: LOOPBACK_PORTS_ITEM }],
  [DEVICE_SITE_ACCESS_KEY, { category: "deviceAccess", item: SITE_ACCESS_ITEM }],
  [AGENTS_KEY, { category: "agents", item: AGENTS_ITEM }],
  [CONVERSATIONS_KEY, { category: "conversations", item: CONVERSATIONS_ITEM }],
  [PEOPLE_KEY, { category: "people", item: PEOPLE_ITEM }],
  [PERSONAL_CREDENTIALS_KEY, { category: "personalCredentials", item: PERSONAL_CREDENTIALS_ITEM }],
]);

const PREFIX_KEY_TABLE: readonly [string, Category, string][] = [
  [SECRET_RAW_READ_KEY_PREFIX, "secrets", "raw-read:"],
  [SECRET_REFERENCE_KEY_PREFIX, "secrets", "reference:"],
  ["provides:", "provides", ""],
  ["permissions.http.public:", "publicRoutes", ""],
  ["permissions.http.embed:", "embedRoutes", ""],
  ["permissions.tools:", "tools", ""],
  [SILENT_TOOL_KEY_PREFIX, "silentTools", ""],
  ["permissions.hooks:", "hooks", ""],
  ["permissions.hooks.policy:", "hooks", "policy:"],
  ["ui.embed:", "ui", "embed:"],
  [UI_COMPONENT_KEY_PREFIX, "components", ""],
  ["ui.view:", "ui", "view:"],
  [DIAL_IN_KEY_PREFIX, "dialIn", ""],
  [DEVICE_ACCESS_KEY_PREFIX, "deviceAccess", ""],
  [DEVICE_HOST_KEY_PREFIX, "deviceAccess", HOST_ITEM_PREFIX],
  [TRIGGERS_KEY_PREFIX, "triggers", ""],
  [PRIVATE_ENDPOINT_KEY_PREFIX, "privateEndpoints", ""],
  [PEOPLE_FIELD_KEY_PREFIX, "peopleFields", ""],
];

/** Category and display item of a permission key (`permissionKeys` format); null if unrelated to sensitivity rules. */
function keyItem(key: string): { category: Category; item: string } | null {
  const exact = EXACT_KEY_ITEMS.get(key);
  if (exact) return exact;
  if (key.startsWith(IDENTITY_EXCHANGE_KEY_PREFIX)) {
    const destination = key.slice(IDENTITY_EXCHANGE_KEY_PREFIX.length, key.lastIndexOf(":"));
    return { category: "secrets", item: `credential-exchange:${destination}` };
  }
  if (PUSH_DELIVERY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { category: "secrets", item: key };
  }
  for (const prefix of CREDENTIAL_PLACEMENT_KEY_PREFIXES) {
    if (key.startsWith(prefix)) {
      return { category: "secrets", item: `placement:${key.slice(prefix.length)}` };
    }
  }
  if (/^config\.(deployment|org)\.secret:/.test(key)) {
    return { category: "secrets", item: key.slice(key.indexOf(":") + 1) };
  }
  for (const [prefix, category, itemPrefix] of PREFIX_KEY_TABLE) {
    if (key.startsWith(prefix)) {
      return { category, item: `${itemPrefix}${key.slice(prefix.length)}` };
    }
  }
  return null;
}

/**
 * Whether a single permission key is sensitive (marked `(sensitive)` by `capybara extensions review / approve`):
 * uses the same rules as `permissionGroups`.
 */
export function isSensitivePermissionKey(key: string): boolean {
  if (key.startsWith(WARNINGS_KEY_PREFIX)) return true;
  const k = keyItem(key);
  return k !== null && itemReason(k.category, k.item) !== undefined;
}

/** Per-item sensitivity flag and reason for permission keys (used by `added`; same rules as `permissionGroups`). */
export function permissionKeyItems(keys: string[]): PermissionItem[] {
  return keys.map((value) => {
    // Migration warning digest (Ruling P4): the warnings themselves live in `warnings`
    if (value.startsWith(WARNINGS_KEY_PREFIX)) {
      return { value, sensitive: true, reason: "migration_warnings" as const };
    }
    const k = keyItem(value);
    if (k === null) return { value, sensitive: false };
    const reason = itemReason(k.category, k.item);
    return reason === undefined ? { value, sensitive: false } : { value, sensitive: true, reason };
  });
}
