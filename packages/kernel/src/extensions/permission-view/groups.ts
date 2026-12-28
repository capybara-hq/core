import { createHash } from "node:crypto";
import {
  ARK_DISCOVERY_KEY,
  ARK_REGION_PROFILE,
  type ChannelCredentialDeclaration,
  type CredentialDestination,
  channelCredentialKey,
  credentialPlacementKey,
  identityExchangeKey,
  identityTenantExchangeKey,
  lintPermissionPurposes,
  type PermissionPurpose,
  permissionCatalogMatches,
  pushDeliveryKey,
  pushExchangeKey,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  SILENT_TOOL_KEY_PREFIX,
  secretReferenceKey,
  vendorRegionOrigins,
} from "@capybara-hq/plugin-sdk";
import { reviewModelPath, vendorRegionPrefix } from "../../net/model-routes.js";
import {
  PEOPLE_FIELD_KEY_PREFIX,
  PERSONAL_CREDENTIALS_KEY,
  type PermissionSet,
  permissionKeys,
} from "../permission-set.js";
import {
  AGENTS_ITEM,
  CLIENT_ITEM,
  CONVERSATIONS_ITEM,
  HOST_ITEM_PREFIX,
  INBOX_ITEM,
  itemOf,
  LOOPBACK_PORTS_ITEM,
  PEOPLE_ITEM,
  PERSONAL_CREDENTIALS_ITEM,
  RAW_EGRESS_ITEM,
  routeItem,
  SITE_ACCESS_ITEM,
  signedIn,
} from "./sensitivity.js";
import {
  type Category,
  type EmailVerifiedRule,
  type PackageWarning,
  type PermissionGroup,
  type PermissionItem,
  ROUTE_CATEGORIES,
} from "./types.js";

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

/** A vendor-region destination shows every origin its profile can choose, verbatim. */
function destinationLabel(destination: CredentialDestination): string {
  if (destination.kind === "origin") return destination.origin;
  if (destination.kind === "vendor-region") {
    return `vendor-region:${destination.profile} {${vendorRegionOrigins(destination.profile).join(" | ")}}${vendorRegionPrefix(destination.profile)}`;
  }
  return `config:${destination.field}`;
}

type ScopedSecretMeta = {
  key: string;
  purpose: PermissionPurpose;
  emailVerifiedRequireAny?: EmailVerifiedRule;
};

function collectScopedSecretItems(p: PermissionSet["permissions"]): Map<string, ScopedSecretMeta> {
  const items = new Map<string, ScopedSecretMeta>();
  for (const item of p.pushDelivery ?? []) {
    items.set(
      `push:${item.id} (${item.credential.scheme}): ${item.method} ${item.origin}${item.path}`,
      { key: pushDeliveryKey(item), purpose: item.purpose },
    );
    const exchange = pushExchangeKey(item);
    if (exchange !== undefined && item.credential.scheme === "google-service-account") {
      const { origin, path } = item.credential.exchange;
      items.set(`push exchange:${item.id}: POST ${origin}${path}`, {
        key: exchange,
        purpose: item.purpose,
      });
    }
  }
  for (const item of p.channelCredentials ?? []) {
    const label = `channel:${item.scheme} (${item.operation})`;
    const display =
      item.scheme === "slack-socket" || item.scheme === "lark-socket"
        ? `${label} · ${socketReview(item)}`
        : label;
    items.set(display, { key: channelCredentialKey(item), purpose: item.purpose });
  }
  if (p.arkDiscovery) {
    const { origins, query } = ARK_REGION_PROFILE.listEndpoints;
    items.set(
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
    items.set(`placement:${item.id} (${item.placement.kind}): ${dest}${source}`, {
      key: credentialPlacementKey(item),
      purpose: item.purpose,
    });
  }
  for (const item of p.secretReferences ?? []) {
    const key = secretReferenceKey(item.name, item);
    items.set(`reference:${key.slice(SECRET_REFERENCE_KEY_PREFIX.length)}`, {
      key,
      purpose: item.purpose,
    });
  }
  for (const item of p.secretsRawRead ?? []) {
    items.set(`raw-read:${item.name}`, {
      key: `${SECRET_RAW_READ_KEY_PREFIX}${item.name}`,
      purpose: item.purpose,
    });
  }
  if (p.identityPolicy) {
    const tenant = identityTenantExchangeKey(p.identityPolicy);
    const v = p.identityPolicy.verification;
    if (tenant && v.kind === "lark-profile") {
      items.set(`identity tenant: POST ${v.tenantTokenUrl} → GET ${v.tenantQueryUrl}`, {
        key: tenant,
        purpose: v.purpose,
      });
    }
    items.set(`credential-exchange:${p.identityPolicy.tokenUrl}`, {
      key: identityExchangeKey(p.identityPolicy),
      purpose: p.identityPolicy.purpose,
      ...(p.identityPolicy.mapping.emailVerifiedRequireAny && {
        emailVerifiedRequireAny: p.identityPolicy.mapping.emailVerifiedRequireAny,
      }),
    });
  }
  return items;
}

function purposeKeyForCategory(category: Category, value: string): string | undefined {
  if (category === "silentTools") return `${SILENT_TOOL_KEY_PREFIX}${value}`;
  if (category === "peopleFields") return `${PEOPLE_FIELD_KEY_PREFIX}${value}`;
  if (category === "personalCredentials") return PERSONAL_CREDENTIALS_KEY;
  return undefined;
}

function buildGroupEntry(
  category: Category,
  value: string,
  ctx: {
    set: PermissionSet;
    scopedSecretItems: Map<string, ScopedSecretMeta>;
    routes: Map<string, PermissionItem["route"]>;
    aliasPurposes: Map<string, PermissionPurpose>;
    rawEgressPurpose: PermissionPurpose | undefined;
    servingGrantKeys: ReadonlySet<string> | undefined;
  },
): PermissionItem {
  const item = itemOf(category, value);
  const key = purposeKeyForCategory(category, value);
  if (key) {
    const purpose = ctx.set.purposes?.[key];
    return {
      ...item,
      ...(purpose && { purpose }),
      ...(ctx.servingGrantKeys && { granted: ctx.servingGrantKeys.has(key) }),
    };
  }
  const scopedSecret = category === "secrets" ? ctx.scopedSecretItems.get(value) : undefined;
  if (scopedSecret) {
    return {
      ...item,
      purpose: scopedSecret.purpose,
      ...(scopedSecret.emailVerifiedRequireAny && {
        emailVerifiedRequireAny: scopedSecret.emailVerifiedRequireAny,
      }),
      ...(ctx.servingGrantKeys && { granted: ctx.servingGrantKeys.has(scopedSecret.key) }),
    };
  }
  const route = ROUTE_CATEGORIES.has(category) ? ctx.routes.get(value) : undefined;
  if (route) return { ...item, route };
  if (category === "fullAccess" && ctx.rawEgressPurpose) {
    return { ...item, purpose: ctx.rawEgressPurpose };
  }
  const aliasPurpose = category === "privateEndpoints" ? ctx.aliasPurposes.get(value) : undefined;
  if (aliasPurpose) return { ...item, purpose: aliasPurpose };
  return item;
}

/** Group declared permissions in display order, omitting empty groups. */
export function permissionGroups(
  set: PermissionSet,
  servingGrantKeys?: ReadonlySet<string>,
  /**
   * The approved revision's response mode per route permission key (`approvedRouteResponses`):
   * a route of this set with the same key and another mode carries `responseChanged`.
   */
  approvedResponses?: ReadonlyMap<string, string>,
): PermissionGroup[] {
  const p = set.permissions;
  const ui = p.ui;
  // Level-prefixed like the config group (`deployment:<path>`).
  const secretFields = set.config.deployment
    .filter((f) => f.secret)
    .map((f) => `deployment:${f.path || "<root>"}`);
  const configFields = set.config.deployment.map((f) => `deployment:${f.path || "<root>"}`);
  const scopedSecretItems = collectScopedSecretItems(p);
  const secretItems = [
    ...(p.secrets ? ["secret store"] : []),
    ...secretFields,
    ...scopedSecretItems.keys(),
  ];
  const groups: Omit<PermissionGroup, "sensitive" | "entries">[] = [
    { category: "provides", items: set.provides },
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
    { category: "models", items: p.models.map((m) => `${m.purpose} (${m.kind})`) },
    { category: "network", items: p.network },
    // private origins an operator's alias grants (sensitive; enforced from plan task 1.5a)
    {
      category: "privateEndpoints",
      items: (p.net?.privateEndpoints ?? []).map((e) => e.alias),
    },
    {
      category: "ui",
      items: [...ui.views.map((v) => `view:${v}`), ...ui.embeds.map((e) => `embed:${e}`)],
    },
    { category: "components", items: ui.components },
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
  // each route item's facts (plan task 3.2c): shown beside the route, never part of its key
  const routes = new Map<string, PermissionItem["route"]>(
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
  const entryCtx = {
    set,
    scopedSecretItems,
    routes,
    aliasPurposes: new Map((p.net?.privateEndpoints ?? []).map((e) => [e.alias, e.purpose])),
    rawEgressPurpose: p.fullAccess?.rawEgress.purpose,
    servingGrantKeys,
  };
  return groups
    .filter((g) => g.items.length > 0)
    .map((g) => {
      const entries = g.items.map((value) => buildGroupEntry(g.category, value, entryCtx));
      return { ...g, sensitive: entries.some((e) => e.sensitive), entries };
    });
}
