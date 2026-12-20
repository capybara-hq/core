import { createHash } from "node:crypto";
import {
  ARK_DISCOVERY_KEY,
  ARK_REGION_PROFILE,
  type ChannelCredentialDeclaration,
  CREDENTIAL_PLACEMENT_KEY_PREFIXES,
  type CredentialDestination,
  channelCredentialKey,
  credentialPlacementKey,
  DEVICE_ENGINE_KEY_PREFIX,
  type HttpAccess,
  IDENTITY_EXCHANGE_KEY_PREFIX,
  type IdentityPolicy,
  identityExchangeKey,
  identityTenantExchangeKey,
  type LocalizedName,
  lintPermissionPurposes,
  type PermissionPurpose,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PUSH_DELIVERY_KEY_PREFIXES,
  permissionCatalogMatches,
  pushDeliveryKey,
  pushExchangeKey,
  RAW_EGRESS_PERMISSION_KEY,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  SILENT_TOOL_KEY_PREFIX,
  secretReferenceKey,
  type UiDropReason,
  vendorRegionOrigins,
} from "@capybara-hq/plugin-sdk";
import type { PluginScope } from "../catalog/scope.js";
import type { ReportBodyInput } from "../client/client.schemas.js";
import { pluginSchemaName } from "../ctx/create-ctx.js";
import { EXTENSION_RLS_PREDICATE } from "../db/extension-rls-predicate.js";
import { isDestructiveSql, splitSqlStatements } from "../db/sql-statements.js";
import { reviewModelPath, vendorRegionPrefix } from "../net/model-routes.js";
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
  type PermissionSet,
  permissionKeys,
  type RouteFacts,
  TRIGGERS_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  WARNINGS_KEY_PREFIX,
} from "./permission-set.js";
import type { ExtensionSource, ReplicaServing } from "./sources.js";

/**
 * The declared purpose of each permission key (inline purposes plus the raw egress
 * purpose), for the legacy listings (`capybara extensions approve`, `review`). Plain text.
 */
export function permissionPurposes(set: PermissionSet): Map<string, PermissionPurpose> {
  return lintPermissionPurposes(set, new Map(Object.entries(set.purposes ?? {}))).purposes;
}

/** Both review surfaces describe the exact profile covered by the grant. */
function socketReview(
  item: Extract<ChannelCredentialDeclaration, { scheme: "slack-socket" | "lark-socket" }>,
) {
  if (item.scheme === "lark-socket") {
    const p = item.profile;
    return `Lark v${p.version} · ${p.method} ${p.feishuOrigin} / ${p.larkOrigin} ${p.discoveryPath} · ${p.protocol} ${p.port} ${p.feishuHostPattern} / ${p.larkHostPattern} ${p.pathPrefix} · redirect ${p.redirect}`;
  }
  const p = item.profile;
  return [
    `Slack Socket Mode v${p.version}`,
    `${p.method} ${p.discoveryOrigin}${p.discoveryPath} → ${p.selector}`,
    `${p.protocol} port ${p.port}, host ${p.hostPattern}, redirect ${p.redirect}`,
    `Native ping every ${p.pingIntervalMs} ms, tolerate ${p.initialMisses} initial misses`,
    `Pong deadline ${p.pongTimeoutMs} ms, server ping deadline ${p.serverPingTimeoutMs} ms (${p.activity})`,
  ].join(" · ");
}

/** Review data contains plain purpose text. Renderers escape it as text on output. */
export function reviewPermissionRows(set: PermissionSet) {
  const { purposes, errors, warnings } = lintPermissionPurposes(
    set,
    new Map(Object.entries(set.purposes ?? {})),
  );
  const socket = set.permissions.channelCredentials?.find(
    (item) => item.scheme === "slack-socket" || item.scheme === "lark-socket",
  );
  const socketKey = socket && channelCredentialKey(socket);
  const rows = permissionKeys(set).flatMap((key) => {
    const [entry, ...otherMatches] = permissionCatalogMatches(key);
    if (!entry || otherMatches.length > 0) return [];
    return [
      {
        key,
        family: entry.family,
        risk: entry.risk,
        reason: socket && key === socketKey ? socketReview(socket) : entry.reason,
        purpose: purposes.get(key),
      },
    ];
  });
  return { rows, errors, warnings };
}

/**
 * Bind the review to the permission keys and any migration warnings. The caller returns
 * this digest when approving so the kernel can reject stale reviews.
 */
export function reviewHash(set: PermissionSet, warnings: readonly PackageWarning[] = []): string {
  const h = createHash("sha256").update(permissionKeys(set).join("\n"));
  if (warnings.length > 0) {
    h.update("\n--warnings--\n");
    h.update(warnings.map((w) => `${w.kind}\t${w.file}:${w.line}\t${w.statement}`).join("\n"));
  }
  return h.digest("hex").slice(0, 16);
}

/** 权限清单展示用的一组：按类别分组，`sensitive` 标出需要管理员特别留意的类别。 */
export interface PermissionGroup {
  category:
    | "provides"
    | "requires"
    | "optional"
    | "config"
    | "tables"
    | "secrets"
    | "storage"
    | "http"
    | "publicRoutes"
    | "embedRoutes"
    | "tools"
    | "silentTools"
    | "hooks"
    | "models"
    | "network"
    | "deviceEngine"
    | "privateEndpoints"
    | "ui"
    | "components"
    | "client"
    | "dialIn"
    | "deviceAccess"
    | "triggers"
    | "inbox"
    | "agents"
    | "conversations"
    | "people"
    | "peopleFields"
    | "personalCredentials"
    | "fullAccess";
  /**
   * Sensitive category: secrets, public routes, tools, hooks, client components, client code,
   * device services, raw egress; also
   * the "provides" group when it holds one of {@link SENSITIVE_EXTENSION_POINTS}, and the "UI" group
   * (views and embeds) when it holds an embedded app (embed: the extension's own page in an iframe).
   */
  sensitive: boolean;
  items: string[];
  /** 与 `items` 一一对应：逐项的敏感标记与原因（界面据此高亮并写原因，不自己判定）。 */
  entries: PermissionItem[];
}

/**
 * Sensitive reason codes (the UI translates them by code): secrets, public routes, embed routes,
 * tools, hooks, embedded apps, client code and client components (client extensions spec §5.4: code that runs with
 * full trust in members' browsers), device services (`device_access`: long-lived processes in
 * conversations' devices), loopback port grants (`device_loopback_ports`: its device services may
 * reach local ports of the person's device), and sensitive extension points
 * ({@link SENSITIVE_EXTENSION_POINTS}; the code is the extension point name without `@<major>`, with
 * `-` replaced by `_`).
 */
export type SensitiveReason =
  | "secrets"
  | "public_routes"
  | "embed_routes"
  | "tools"
  | "silent_tool"
  | "hooks"
  | "ui_embed"
  | "client_code"
  | "ui_component"
  | "channel"
  | "directory"
  | "identity_source"
  | "device_provider"
  | "object_store"
  | "context"
  | "push_provider"
  | "device_access"
  | "device_loopback_ports"
  | "device_site_access"
  | "device_host_service"
  | "raw_egress"
  | "device_engine"
  | "private_endpoint"
  | "people_field"
  | "personal_credential"
  | "migration_warnings";

/** 权限清单里的一项（分组里的一项，或 `added` 里的一个权限键）。 */
export interface PermissionItem {
  value: string;
  sensitive: boolean;
  /** 敏感时的原因码。 */
  reason?: SensitiveReason;
  /** The publisher's declared purpose, rendered as plain text. */
  purpose?: PermissionPurpose;
  /** Whether the exact revision has a serving grant for this silent tool (admin view). */
  granted?: boolean;
  /**
   * On the identity exchange entry: the reviewed conditions that narrow a verified email
   * (`identityPolicy.mapping.emailVerifiedRequireAny`), shown so the reviewer sees what they approve.
   */
  emailVerifiedRequireAny?: EmailVerifiedRule;
  /**
   * On a route entry (plan task 3.2c): its access and the facts the kernel enforces besides it
   * (surfaces, response mode, extra request headers, limits). Bound to the revision, shown so the
   * reviewer sees them; they do not change the route's permission key.
   */
  route?: { access: HttpAccess } & RouteFacts & {
      /** Its response mode differs from the approved revision's (`from`), highlighted in reviews. */
      responseChanged?: { from: string };
    };
}

/** The groups whose items are routes. */
const ROUTE_CATEGORIES: ReadonlySet<string> = new Set(["http", "publicRoutes", "embedRoutes"]);

type EmailVerifiedRule = NonNullable<IdentityPolicy["mapping"]["emailVerifiedRequireAny"]>;

/**
 * Sensitive capabilities (D10 + planned extensions, F-AI): `device-provider@2` runs arbitrary commands in
 * the deployment, `object-store@1` holds every attachment and plugin package (D10); `channel@1`
 * receives the org's IM conversations (Ruling A33), `directory@1` can add people to orgs (creating
 * their accounts and identities), `identity-source@1` decides who can sign in as which account;
 * `context@1` adds text to the model's context in conversations of orgs that enable it (memory
 * plugin spec §6.1); `push-provider@1` receives the title and in-app path of every push
 * notification and the device tokens it delivers to (mobile app spec §9);
 * `conversation-target@1` receives the messages people send to their local agents (local agents
 * spec, part 2). A plugin providing any
 * of them has its "provides" group marked sensitive and `sensitive` true in the admin plugin
 * list, for the super admin to approve. Display only: the keys of the normalized permission set do not
 * change.
 */
export const SENSITIVE_EXTENSION_POINTS: readonly string[] = [
  "channel@1",
  "directory@1",
  "identity-source@1",
  "device-provider@2",
  "object-store@1",
  "context@1",
  "push-provider@1",
  "conversation-target@1",
];

type Category = PermissionGroup["category"];

/** The one item of the "client" group (client extensions spec §5.4). */
const CLIENT_ITEM = "client code";

/** The "deviceAccess" group's item of loopback port grants (`permissions.deviceAccess.loopbackPorts`). */
const LOOPBACK_PORTS_ITEM = "local ports on the device (loopback)";
const SITE_ACCESS_ITEM = "profile-approved actions on websites";
/** Item prefix of a host service (`permissions.deviceAccess.hostServices`): `host:<service>`. */
const HOST_ITEM_PREFIX = "host:";

/** The one item of the "fullAccess" group (`permissions.fullAccess.rawEgress`). */
const RAW_EGRESS_ITEM = "raw network egress";

/** The one item of the "inbox" group (collaboration spec §4.9). */
const INBOX_ITEM = "personal inbox items";

/** The items of the read-only org fact groups. */
const AGENTS_ITEM = "agents a member may use";
const CONVERSATIONS_ITEM = "conversations of its own subjects";
const PEOPLE_ITEM = "opaque member IDs";
const PERSONAL_CREDENTIALS_ITEM = "use the acting account's personal credential";

/** 总是敏感的类别。 */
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
  "deviceEngine",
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
  deviceEngine: "device_engine",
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
function itemReason(category: Category, item: string): SensitiveReason | undefined {
  // storage 不算敏感：ctx.storage 的键由内核加前缀 `plugins/<插件>/<orgId>/`，插件只能读写自己的前缀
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
const signedIn = (access: string): boolean => access === "member" || access === "admin";

const routeItem = (r: { method: string; path: string; access: string }): string =>
  `${r.method} ${r.path} (${r.access})`;

const itemOf = (category: Category, value: string): PermissionItem => {
  const reason = itemReason(category, value);
  return reason === undefined ? { value, sensitive: false } : { value, sensitive: true, reason };
};

/** 权限键（{@link permissionKeys} 的格式）所属的类别与展示项；不属于敏感判定相关类别的返回 null。 */
function keyItem(key: string): { category: Category; item: string } | null {
  const after = (prefix: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : null);
  if (key.startsWith(IDENTITY_EXCHANGE_KEY_PREFIX)) {
    const destination = key.slice(IDENTITY_EXCHANGE_KEY_PREFIX.length, key.lastIndexOf(":"));
    return { category: "secrets", item: `credential-exchange:${destination}` };
  }
  if (key === "permissions.secrets") return { category: "secrets", item: "secret store" };
  const rawRead = after(SECRET_RAW_READ_KEY_PREFIX);
  if (rawRead !== null) return { category: "secrets", item: `raw-read:${rawRead}` };
  const reference = after(SECRET_REFERENCE_KEY_PREFIX);
  if (reference !== null) return { category: "secrets", item: `reference:${reference}` };
  if (PUSH_DELIVERY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)))
    return { category: "secrets", item: key };
  for (const prefix of CREDENTIAL_PLACEMENT_KEY_PREFIXES) {
    const placement = after(prefix);
    if (placement !== null) return { category: "secrets", item: `placement:${placement}` };
  }
  if (key === CLIENT_KEY) return { category: "client", item: CLIENT_ITEM };
  if (key === INBOX_KEY) return { category: "inbox", item: INBOX_ITEM };
  if (key === RAW_EGRESS_PERMISSION_KEY) return { category: "fullAccess", item: RAW_EGRESS_ITEM };
  if (key === DEVICE_LOOPBACK_PORTS_KEY)
    return { category: "deviceAccess", item: LOOPBACK_PORTS_ITEM };
  if (key === DEVICE_SITE_ACCESS_KEY) return { category: "deviceAccess", item: SITE_ACCESS_ITEM };
  if (key === AGENTS_KEY) return { category: "agents", item: AGENTS_ITEM };
  if (key === CONVERSATIONS_KEY) return { category: "conversations", item: CONVERSATIONS_ITEM };
  if (key === PEOPLE_KEY) return { category: "people", item: PEOPLE_ITEM };
  if (key === PERSONAL_CREDENTIALS_KEY)
    return { category: "personalCredentials", item: PERSONAL_CREDENTIALS_ITEM };
  if (/^config\.(deployment|org)\.secret:/.test(key))
    return { category: "secrets", item: key.slice(key.indexOf(":") + 1) };
  const table: [string, Category, string][] = [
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
    [DEVICE_ENGINE_KEY_PREFIX, "deviceEngine", ""],
    [PRIVATE_ENDPOINT_KEY_PREFIX, "privateEndpoints", ""],
    [PEOPLE_FIELD_KEY_PREFIX, "peopleFields", ""],
  ];
  for (const [prefix, category, itemPrefix] of table) {
    const rest = after(prefix);
    if (rest !== null) return { category, item: `${itemPrefix}${rest}` };
  }
  return null;
}

/**
 * 单个权限键是否敏感（`capybara extensions review / approve` 逐项标 `(sensitive)`）：
 * 与 {@link permissionGroups} 的敏感分组同一套规则。
 */
export function isSensitivePermissionKey(key: string): boolean {
  if (key.startsWith(WARNINGS_KEY_PREFIX)) return true;
  const k = keyItem(key);
  return k !== null && itemReason(k.category, k.item) !== undefined;
}

/** 权限键逐项的敏感标记与原因（`added` 用；与 {@link permissionGroups} 同一套规则）。 */
export function permissionKeyItems(keys: string[]): PermissionItem[] {
  return keys.map((value) => {
    // 迁移警告的摘要（Ruling P4）：警告本身见 `warnings`
    if (value.startsWith(WARNINGS_KEY_PREFIX)) {
      return { value, sensitive: true, reason: "migration_warnings" as const };
    }
    const k = keyItem(value);
    if (k === null) return { value, sensitive: false };
    const reason = itemReason(k.category, k.item);
    return reason === undefined ? { value, sensitive: false } : { value, sensitive: true, reason };
  });
}

/** A vendor-region destination shows every origin its profile can choose, verbatim. */
const destinationLabel = (destination: CredentialDestination) =>
  destination.kind === "origin"
    ? destination.origin
    : destination.kind === "vendor-region"
      ? `vendor-region:${destination.profile} {${vendorRegionOrigins(destination.profile).join(" | ")}}${vendorRegionPrefix(destination.profile)}`
      : `config:${destination.field}`;

/** Group declared permissions in display order, omitting empty groups. */
export function permissionGroups(
  set: PermissionSet,
  servingGrantKeys?: ReadonlySet<string>,
  /**
   * The approved revision's response mode per route permission key ({@link approvedRouteResponses}):
   * a route of this set with the same key and another mode carries `responseChanged`.
   */
  approvedResponses?: ReadonlyMap<string, string>,
): PermissionGroup[] {
  const p = set.permissions;
  const ui = p.ui;
  const components = ui.components;
  // Level-prefixed like the config group (`deployment:<path>`).
  const secretFields = set.config.deployment
    .filter((f) => f.secret)
    .map((f) => `deployment:${f.path || "<root>"}`);
  const configFields = set.config.deployment.map((f) => `deployment:${f.path || "<root>"}`);
  const scopedSecretItems = new Map<
    string,
    { key: string; purpose: PermissionPurpose; emailVerifiedRequireAny?: EmailVerifiedRule }
  >();
  for (const item of p.pushDelivery ?? []) {
    scopedSecretItems.set(
      `push:${item.id} (${item.credential.scheme}): ${item.method} ${item.origin}${item.path}`,
      { key: pushDeliveryKey(item), purpose: item.purpose },
    );
    const exchange = pushExchangeKey(item);
    if (exchange !== undefined && item.credential.scheme === "google-service-account") {
      const { origin, path } = item.credential.exchange;
      scopedSecretItems.set(`push exchange:${item.id}: POST ${origin}${path}`, {
        key: exchange,
        purpose: item.purpose,
      });
    }
  }
  for (const item of p.channelCredentials ?? []) {
    const label = `channel:${item.scheme} (${item.operation})`;
    scopedSecretItems.set(
      item.scheme === "slack-socket" || item.scheme === "lark-socket"
        ? `${label} · ${socketReview(item)}`
        : label,
      {
        key: channelCredentialKey(item),
        purpose: item.purpose,
      },
    );
  }
  if (p.arkDiscovery) {
    const { origins, query } = ARK_REGION_PROFILE.listEndpoints;
    scopedSecretItems.set(
      `Ark POST {${Object.values(origins).join(" | ")}}/?${query} {PageNumber 1–100, PageSize 1–100} (Volcengine V4 HMAC-SHA256, service ark, management.accessKeyId, management.secretAccessKey)`,
      { key: ARK_DISCOVERY_KEY, purpose: p.arkDiscovery.purpose },
    );
  }
  for (const item of p.credentialPlacements ?? []) {
    const dest = `${item.method} ${destinationLabel(item.destination)}${reviewModelPath(item)}`;
    const source =
      item.scheme === "credential-exchange"
        ? ` via POST ${destinationLabel(item.exchange.destination)}${item.exchange.path}`
        : ` from config:${item.field}`;
    scopedSecretItems.set(`placement:${item.id} (${item.placement.kind}): ${dest}${source}`, {
      key: credentialPlacementKey(item),
      purpose: item.purpose,
    });
  }
  for (const item of p.secretReferences ?? []) {
    const key = secretReferenceKey(item.name, item);
    scopedSecretItems.set(`reference:${key.slice(SECRET_REFERENCE_KEY_PREFIX.length)}`, {
      key,
      purpose: item.purpose,
    });
  }
  for (const item of p.secretsRawRead ?? []) {
    scopedSecretItems.set(`raw-read:${item.name}`, {
      key: `${SECRET_RAW_READ_KEY_PREFIX}${item.name}`,
      purpose: item.purpose,
    });
  }
  if (p.identityPolicy) {
    const tenant = identityTenantExchangeKey(p.identityPolicy);
    const v = p.identityPolicy.verification;
    if (tenant && v.kind === "lark-profile") {
      scopedSecretItems.set(`identity tenant: POST ${v.tenantTokenUrl} → GET ${v.tenantQueryUrl}`, {
        key: tenant,
        purpose: v.purpose,
      });
    }
    scopedSecretItems.set(`credential-exchange:${p.identityPolicy.tokenUrl}`, {
      key: identityExchangeKey(p.identityPolicy),
      purpose: p.identityPolicy.purpose,
      ...(p.identityPolicy.mapping.emailVerifiedRequireAny && {
        emailVerifiedRequireAny: p.identityPolicy.mapping.emailVerifiedRequireAny,
      }),
    });
  }
  const secretItems = [
    ...(p.secrets ? ["secret store"] : []),
    ...secretFields,
    ...scopedSecretItems.keys(),
  ];
  const groups: Omit<PermissionGroup, "sensitive" | "entries">[] = [
    {
      category: "provides",
      items: set.provides,
    },
    { category: "requires", items: set.requires },
    { category: "optional", items: set.optional },
    { category: "config", items: configFields },
    { category: "tables", items: set.tables },
    { category: "secrets", items: secretItems },
    { category: "storage", items: p.storage ? ["storage"] : [] },
    // routes show their access; public (no sign-in) and embed (embed token) are sensitive groups
    { category: "http", items: p.http.filter((r) => signedIn(r.access)).map(routeItem) },
    {
      category: "publicRoutes",
      items: p.http.filter((r) => r.access === "public").map(routeItem),
    },
    { category: "embedRoutes", items: p.http.filter((r) => r.access === "embed").map(routeItem) },
    { category: "tools", items: p.tools },
    { category: "silentTools", items: p.silentTools ?? [] },
    { category: "hooks", items: [...p.hooks, ...(p.policyHooks ?? []).map((h) => `policy:${h}`)] },
    {
      category: "models",
      items: p.models.map((m) => `${m.purpose} (${m.kind})`),
    },
    { category: "network", items: p.network },
    // private origins an operator's alias grants (sensitive; enforced from plan task 1.5a)
    {
      category: "deviceEngine",
      items: (p.net?.deviceEngine ?? []).map((e) => e.name),
    },
    {
      category: "privateEndpoints",
      items: (p.net?.privateEndpoints ?? []).map((e) => e.alias),
    },
    {
      category: "ui",
      items: [...ui.views.map((v) => `view:${v}`), ...ui.embeds.map((e) => `embed:${e}`)],
    },
    { category: "components", items: components },
    { category: "client", items: p.client === true ? [CLIENT_ITEM] : [] },
    // machines that connect to the deployment for this provider's devices, speaking its protocol
    { category: "dialIn", items: p.dialIn ? [p.dialIn.protocol] : [] },
    // long-lived services the extension runs in conversations' devices
    // and, when declared, local ports of the device its services may be granted
    {
      category: "deviceAccess",
      items: [
        ...(p.deviceAccess?.services ?? []),
        ...(p.deviceAccess?.loopbackPorts === true ? [LOOPBACK_PORTS_ITEM] : []),
        ...(p.deviceAccess?.siteAccess === true ? [SITE_ACCESS_ITEM] : []),
        ...(p.deviceAccess?.hostServices ?? []).map((s) => `${HOST_ITEM_PREFIX}${s}`),
      ],
    },
    // the event types it emits for the orgs' event automations (not sensitive)
    { category: "triggers", items: p.triggers?.emit ?? [] },
    // personal inbox items for the orgs' members (not sensitive)
    { category: "inbox", items: p.inbox === true ? [INBOX_ITEM] : [] },
    // read-only org facts (not sensitive)
    { category: "agents", items: p.agents?.read === true ? [AGENTS_ITEM] : [] },
    {
      category: "conversations",
      items: p.conversations?.subjects === true ? [CONVERSATIONS_ITEM] : [],
    },
    { category: "people", items: p.people?.read === true ? [PEOPLE_ITEM] : [] },
    { category: "peopleFields", items: p.people?.fields ?? [] },
    {
      category: "personalCredentials",
      items: p.personalCredentials ? [PERSONAL_CREDENTIALS_ITEM] : [],
    },
    // traffic outside ctx.net (sensitive: full access for the server realm)
    { category: "fullAccess", items: p.fullAccess?.rawEgress ? [RAW_EGRESS_ITEM] : [] },
  ];
  const rawEgressPurpose = p.fullAccess?.rawEgress.purpose;
  // each route item's facts (plan task 3.2c): shown beside the route, never part of its key
  const routes = new Map(
    p.http.map(({ method, path, access, ...facts }) => {
      const before = approvedResponses?.get(`permissions.http.${access}:${method} ${path}`);
      const now = facts.response ?? "unary";
      return [
        routeItem({ method, path, access }),
        {
          access,
          ...facts,
          ...(before !== undefined && before !== now && { responseChanged: { from: before } }),
        },
      ];
    }),
  );
  const aliasPurposes = new Map((p.net?.privateEndpoints ?? []).map((e) => [e.alias, e.purpose]));
  return groups
    .filter((g) => g.items.length > 0)
    .map((g) => {
      const entries = g.items.map((i) => {
        const item = itemOf(g.category, i);
        const key =
          g.category === "silentTools"
            ? `${SILENT_TOOL_KEY_PREFIX}${i}`
            : g.category === "peopleFields"
              ? `${PEOPLE_FIELD_KEY_PREFIX}${i}`
              : g.category === "personalCredentials"
                ? PERSONAL_CREDENTIALS_KEY
                : undefined;
        if (key) {
          const purpose = set.purposes?.[key];
          return {
            ...item,
            ...(purpose && { purpose }),
            ...(servingGrantKeys && { granted: servingGrantKeys.has(key) }),
          };
        }
        const scopedSecret = g.category === "secrets" && scopedSecretItems.get(i);
        if (scopedSecret) {
          return {
            ...item,
            purpose: scopedSecret.purpose,
            ...(scopedSecret.emailVerifiedRequireAny && {
              emailVerifiedRequireAny: scopedSecret.emailVerifiedRequireAny,
            }),
            ...(servingGrantKeys && { granted: servingGrantKeys.has(scopedSecret.key) }),
          };
        }
        const route = ROUTE_CATEGORIES.has(g.category) ? routes.get(i) : undefined;
        if (route) return { ...item, route };
        if (g.category === "deviceEngine") {
          const purpose = p.net?.deviceEngine?.find((e) => e.name === i)?.purpose;
          return purpose ? { ...item, purpose } : item;
        }
        const aliasPurpose = g.category === "privateEndpoints" ? aliasPurposes.get(i) : undefined;
        return g.category === "fullAccess" && rawEgressPurpose
          ? { ...item, purpose: rawEgressPurpose }
          : aliasPurpose
            ? { ...item, purpose: aliasPurpose }
            : item;
      });
      return { ...g, sensitive: entries.some((e) => e.sensitive), entries };
    });
}

/**
 * 部署级插件状态（后台展示；F-I：副本行存原因，这里推导展示用的状态）。
 * `dependency`：必需能力没有（加载着的）提供方（F-M：排在 `failed` 之后、`pending_approval` 之前）。
 * `conflict`: it provides a single-provider extension point another loaded extension provides (same
 * rank as `dependency`); it loads once that one is disabled.
 */
export type DeploymentExtensionStatus =
  | "enabled"
  | "disabled"
  | "pending_approval"
  | "pending_config"
  | "pending_migration"
  | "converging"
  /** Some replica's isolation supervisor fails: that replica does not serve it (the others do). */
  | "degraded"
  | "failed"
  | "dependency"
  | "conflict"
  /**
   * A bootstrap install on a version that is neither this kernel's pin nor one the deployment
   * recorded: no trust to admit it by (`BootstrapPinMovedError`); updating it to the pin fixes it.
   */
  | "bootstrap_pin_moved";

/**
 * 需要超级管理员处理的状态（后台概览「需要处理的插件」）：待批准、待配置、失败、依赖缺失，以及副本不一致
 * （`converging` 收敛中、`pending_migration` 待迁移）。
 */
export function extensionNeedsAction(status: DeploymentExtensionStatus): boolean {
  return status !== "enabled" && status !== "disabled";
}

/** One item of the admin extension list (`GET /api/v1/admin/extensions`). */
export interface AdminExtensionView {
  name: string;
  /** The plugin's display name (`ExtensionDisplayNames`); null when it has none. */
  displayName: LocalizedName | null;
  /**
   * The URL of its plugin's icon on the admin catalog route (`PluginIcons`); null when the plugin's
   * latest version has none or there is no catalog item; absent on a degraded view (the read failed).
   */
  icon?: string | null;
  version: string;
  source: ExtensionSource;
  /** 安装记录的包；配置声明为 null。 */
  sha256: string | null;
  status: DeploymentExtensionStatus;
  /** 安装记录的期望状态；配置声明为 null（始终期望启用）。 */
  desired: { version: string; sha256: string; state: "enabled" | "disabled" } | null;
  serving: ReplicaServing;
  /** Each replica's most recent load report. */
  replicas: {
    replicaId: string;
    version: string;
    state: string;
    reason: string | null;
    detail: string | null;
    /** 这一行的版本没加载成、该副本仍在用的旧版本（新版失败 / 待批准时旧版照常）；否则 null。 */
    servingVersion: string | null;
    heartbeatAt: string;
  }[];
  permissions: PermissionGroup[];
  /** Reviewed tool defaults for the installed revision when it is loaded on this replica. */
  toolDefaults?: Record<string, "allow" | "ask">;
  /** 相对已批准快照多出 / 少了的权限键（没有快照时全部算新增）。 */
  added: string[];
  /** `added` 逐项的敏感标记与原因。 */
  addedItems: PermissionItem[];
  removed: string[];
  /** 见 {@link reviewHash}：网页批准时回传。 */
  reviewHash: string;
  /** 任一权限分组敏感（与 `permissions[].sensitive` 一致，界面据此高亮）。 */
  sensitive: boolean;
  /**
   * 安装记录包里迁移 SQL 的审阅警告（与上传时的 `PackageReview.warnings` 相同；配置声明为空）。
   * 批准前界面同样高亮并要求确认。
   */
  warnings: PackageWarning[];
  /**
   * The extension points the manifest provides, in declared order (the extension page draws one
   * section per point in this order); empty when the package cannot be read.
   */
  provides: string[];
  /** 有部署级配置字段。 */
  configurable: boolean;
  configValid: boolean;
  /**
   * Only when the platform config leaves required overridable fields empty (spec A §5.4a; the
   * extension still runs): the number of orgs where it is on and that still need their own config.
   */
  orgsNeedingConfig?: number;
  /** 能从部署卸载（只有安装记录，必需的引导插件除外；卸载前须先停用）。 */
  removable: boolean;
  /**
   * A required bootstrap plugin (package ecosystem spec §7): enabled in every org, cannot be
   * disabled or uninstalled; a super admin may upgrade it.
   */
  required: boolean;
  /** The scope of the catalog plugin the extension ships in (builtin: `all`); null without one. */
  scope: PluginScope | null;
  /** Orgs where the extension is enabled (a required plugin: every org). */
  enabledOrgs?: number;
  /** Shipped with the deployment (a builtin plugin or a required bootstrap plugin). */
  builtin: boolean;
  /**
   * The catalog item whose detail owns the extension's tab on the platform's Plugins surface: its
   * one live source item; null without one (declared in the startup config) or with several.
   */
  canonicalItemId: string | null;
  /** Every live source item of the extension (`extension_catalog_sources`), by id. */
  sourceItemIds: string[];
  /** Where the install record came from (`bootstrap` for the bootstrap step); null for config-declared. */
  installSource: "npm" | "file" | "catalog" | "bootstrap" | null;
  /**
   * UI contributions this replica's loaded instance left out at load (UI slots spec §3.2): a slot the
   * catalog does not know, or not at that version. `[]` when the extension is not loaded here.
   */
  uiDropped: { id: string; ref: string; reason: UiDropReason }[];
  /**
   * The client build that runs (client extensions spec §9.1, §9.3, §10.4): the one a live replica
   * serves (the install's own package when it runs, else the older one still served beside an
   * upgrade awaiting approval or failed), or the install record package's build when no replica
   * serves one; its id (the package sha256), every file with its size, and the client API
   * version; null when that package has no client code (or the view is degraded).
   */
  client: { build: string; files: { path: string; bytes: number }[]; apiVersion: number } | null;
  /**
   * Crash and load reports of that build, newest first, at most 50: `orgId` is null for admin
   * pages and may name an org deleted since (rows stay until the 30-day prune). Empty without a
   * client build.
   */
  clientReports: {
    orgId: string | null;
    contribution: string | null;
    /** As the report was sent (`ReportBody.kind`). */
    kind: ReportBodyInput["kind"];
    count: number;
    firstAt: string;
    lastAt: string;
    lastMessage: string;
  }[];
  /**
   * Only with status `conflict`: the single-provider extension point and the other extensions that
   * provide it (they keep this one from loading; disabling them loads it, no restart).
   */
  conflict?: {
    extensionPoint: string;
    providers: { name: string; displayName: LocalizedName | null }[];
    /**
     * The provider the single-provider election picked (the first of `providers`) is not loaded
     * (failed, pending), so the point has no running provider: an admin warning.
     */
    unprovided?: true;
  };
  /**
   * Only on a disabled install record: another enabled extension provides a single-provider
   * extension point this one provides, so enabling it is refused (409
   * `extension.single_provider_enabled`) until that one is disabled; `required`: that one is a
   * required bootstrap plugin, which cannot be disabled, so this one cannot replace it (409
   * `extension.single_provider_required`).
   */
  enableBlocked?: {
    extensionPoint: string;
    enabled: { name: string; displayName: LocalizedName | null };
    required?: true;
  };
  /**
   * Why the install record's package cannot be read (bytes missing or corrupt, over the current
   * size limit; status failed); permissions
   * are then empty.
   */
  error?: string;
  /**
   * The extension's dedicated login (`extension_db_logins`); null while it has no row yet. Only `desired: active` with `state:
   * ready` passes the start gate; otherwise the replicas report `reason: db_login` with the cause
   * in `detail` (`failed: isolated_auth` included). Never a login name or a password.
   */
  dbLogin?: {
    desired: "active" | "disabled" | "purged";
    state: "pending" | "ready" | "disabled" | "failed";
    /** The cause of `failed` (a provisioner code, `purge_unconfirmed`) or `purge_settling`. */
    errorCode: string | null;
    /** Bumped by every desired-state change and every retry. */
    generation: number;
    provisionedAt: string | null;
  } | null;
}

/** Input of {@link deriveExtensionStatus}. */
export interface StatusInput {
  source: ExtensionSource;
  /** 安装记录的期望包与状态；配置声明为 null。 */
  desired: { sha256: string; state: "enabled" | "disabled" } | null;
  /** 权限集合未被快照覆盖（F-N：与期望状态无关）。 */
  pendingApproval: boolean;
  configValid: boolean;
  /** 安装记录的 `migrated_sha`。 */
  migratedSha: string | null;
  /** 计入的副本行（调用方已按心跳筛过）。 */
  replicas: { state: string; reason: string | null; sha256: string | null }[];
}

/**
 * The deployment status derived from the desired state, the snapshot, the config validation,
 * `migrated_sha` and the replicas' rows, in this priority: `failed` > `dependency` > `conflict` >
 * `bootstrap_pin_moved` > `pending_approval` > `pending_config` > `pending_migration` >
 * `converging` > `enabled` / `disabled`.
 * - An install record looks only at the replica rows of its target package (`desired.sha256`):
 *   a failure of the old package does not count;
 * - a disabled install record ignores migrations, and is `converging` while a replica still has
 *   it loaded;
 * - a config-declared extension is always wanted enabled.
 */
export function deriveExtensionStatus(i: StatusInput): DeploymentExtensionStatus {
  const target = i.desired?.sha256 ?? null;
  const rows = target === null ? i.replicas : i.replicas.filter((r) => r.sha256 === target);
  if (rows.some((r) => r.state === "failed")) return "failed";
  if (
    rows.some((r) => r.reason === "dependency" && (r.state === "pending" || r.state === "unloaded"))
  )
    return "dependency";
  if (rows.some((r) => r.reason === "conflict" && r.state === "pending")) return "conflict";
  if (rows.some((r) => r.reason === "bootstrap_pin_moved" && r.state === "pending")) {
    return "bootstrap_pin_moved";
  }
  if (i.pendingApproval) return "pending_approval";
  if (!i.configValid) return "pending_config";
  const wantLoaded = i.desired === null || i.desired.state === "enabled";
  if (!wantLoaded) return i.replicas.some((r) => r.state === "loaded") ? "converging" : "disabled";
  if (i.desired !== null && i.migratedSha !== i.desired.sha256) return "pending_migration";
  if (rows.some((r) => r.state === "pending" && r.reason === "migration"))
    return "pending_migration";
  // a replica whose supervisor fails does not serve a revision that runs isolated (1.5a)
  if (rows.some((r) => r.state === "pending" && r.reason === "isolation_unavailable"))
    return "degraded";
  const done =
    i.replicas.length > 0 &&
    i.replicas.every((r) => r.state === "loaded" && (target === null || r.sha256 === target));
  return done ? "enabled" : "converging";
}

/**
 * 迁移 SQL 的审阅警告：破坏性语句（`destructive_migration`）、内容不做静态检查的 `DO` 块（`dynamic_sql`，
 * 块里可以执行任意语句），以及写到插件自己 schema 之外或改权限 / 角色 / 事务的语句（`foreign_schema`，
 * 见 {@link isForeignSchemaSql}）。都标敏感，不拒绝。
 */
export function migrationWarnings(
  files: { file: string; sql: string }[],
  plugin: string,
): PackageWarning[] {
  const own = pluginSchemaName(plugin);
  return files.flatMap((m) =>
    splitSqlStatements(m.sql).flatMap((st): PackageWarning[] => {
      if (m.sql.slice(st.startOffset, st.endOffset) === EXTENSION_RLS_PREDICATE) return [];
      const base = { sensitive: true as const, file: m.file, line: st.line, statement: st.text };
      if (/^DO\b/i.test(st.text)) return [{ kind: "dynamic_sql", ...base }];
      if (isForeignSchemaSql(withQuoted(st), own)) return [{ kind: "foreign_schema", ...base }];
      if (isDestructiveSql(st.text)) return [{ kind: "destructive_migration", ...base }];
      return [];
    }),
  );
}

/**
 * 迁移警告的摘要（种类、文件与语句，不含行号：只挪行不算变化）：sha256 前 16 位十六进制；没有警告时为空串。
 * 记进安装记录包的权限集合（`warningsDigest`，Ruling P4）：权限不变、警告变了（如新增 `GRANT`）同样要重新批准。
 */
export function warningsDigest(warnings: readonly PackageWarning[]): string {
  if (warnings.length === 0) return "";
  return createHash("sha256")
    .update(warnings.map((w) => `${w.kind}\t${w.file}\t${w.statement}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

const IDENT_RE = `(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const TARGET_RE = String.raw`(${IDENT_RE}(?:\s*\.\s*${IDENT_RE})?)`;
/**
 * Targets of write statements (creating / altering / dropping tables, indexes, views and so on, and
 * the table of INSERT / UPDATE / DELETE / TRUNCATE / MERGE / COPY).
 */
const WRITE_TARGETS: RegExp[] = [
  new RegExp(String.raw`^INSERT\s+INTO\s+${TARGET_RE}`, "i"),
  new RegExp(String.raw`^UPDATE\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^DELETE\s+FROM\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^MERGE\s+INTO\s+${TARGET_RE}`, "i"),
  new RegExp(String.raw`^COPY\s+${TARGET_RE}`, "i"),
  new RegExp(
    String.raw`^(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|MATERIALIZED|UNIQUE|FOREIGN)\s+)?(?:TABLE|INDEX|VIEW|SEQUENCE|TYPE|DOMAIN)\s+(?:CONCURRENTLY\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?${TARGET_RE}`,
    "i",
  ),
  // CREATE INDEX … ON <表>
  new RegExp(String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\b.*?\bON\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
];

/** 标识符规范化：带引号的去引号（`""` 还原），不带引号的转小写。 */
const normIdent = (s: string) =>
  s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();

/** 写语句的目标里有带 schema、且不是 `own` 的。 */
function writesOtherSchema(t: string, own: string): boolean {
  for (const re of WRITE_TARGETS) {
    const m = re.exec(t);
    if (!m) continue;
    const parts = (m[1] as string).match(new RegExp(IDENT_RE, "g")) ?? [];
    if (parts.length === 2 && normIdent(parts[0] as string) !== own) return true;
  }
  return false;
}

/** 把语句 `text` 里抹掉的双引号标识符填回去（`"capybara".x` 这类引用才看得见）。 */
function withQuoted(st: { text: string; quoted: string[] }): string {
  let k = 0;
  return st.text.replace(/""/g, () => `"${st.quoted[k++] ?? ""}"`);
}

/**
 * 语句是否越出插件自己的 schema（`own`，即 `plugin_<name>`；够用即可，不是 SQL 解析器）：引用内核 schema
 * `capybara`（`capybara.x` / `"capybara".x`）、写到别的 schema 的对象（`other.x`）、`GRANT` / `REVOKE`、
 * `CREATE` / `ALTER` / `DROP ROLE|USER|GROUP`、`ALTER DEFAULT PRIVILEGES`、`ALTER … OWNER TO`、
 * `SET ROLE` / `SET SESSION AUTHORIZATION` / `SET search_path`、`CREATE SCHEMA`、`CREATE EXTENSION`、
 * `CREATE [OR REPLACE] FUNCTION|PROCEDURE|TRIGGER|EVENT TRIGGER`、`COPY … PROGRAM`，以及事务控制
 * `COMMIT` / `ROLLBACK` / `BEGIN` / `START TRANSACTION` / `END`（迁移器把每个文件放在一个事务里）。
 */
export function isForeignSchemaSql(t: string, own: string): boolean {
  return (
    /(?:^|[^\w$"])"?capybara"?\s*\./i.test(t) ||
    writesOtherSchema(t, own) ||
    /^ALTER\b.*\bOWNER\s+TO\b/i.test(t) ||
    /^SET\s+(?:SESSION\s+|LOCAL\s+)?search_path\b/i.test(t) ||
    /^CREATE\s+(?:SCHEMA|EXTENSION)\b/i.test(t) ||
    /^COPY\b.*\bPROGRAM\b/i.test(t) ||
    /^(?:GRANT|REVOKE)\b/i.test(t) ||
    /^(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP)\b/i.test(t) ||
    /^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(t) ||
    /^SET\s+(?:SESSION\s+|LOCAL\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i.test(t) ||
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|EVENT\s+TRIGGER)\b/i.test(
      t,
    ) ||
    /^(?:COMMIT|ROLLBACK|BEGIN|START\s+TRANSACTION|END|ABORT)\b/i.test(t)
  );
}

/** {@link PackageReview.warnings} 的一项。 */
export interface PackageWarning {
  /**
   * `dynamic_sql`：`DO` 块，块内语句没有检查；`foreign_schema`：写到插件自己 schema 之外、改权限 / 角色、
   * 建函数 / 触发器或控制事务（{@link isForeignSchemaSql}）。
   */
  kind: "destructive_migration" | "dynamic_sql" | "foreign_schema";
  sensitive: true;
  /** 迁移文件名（`capybara.migrations` 目录下）。 */
  file: string;
  line: number;
  /** 语句（压成一行，字符串字面量已抹掉）。 */
  statement: string;
}

export interface ExtensionOrgCounts {
  name: string;
  enabledOrgs: number;
  orgsNeedingConfig?: number;
}
