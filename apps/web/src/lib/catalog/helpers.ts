import type {
  CatalogItem,
  CatalogItemDetail,
  GitSourceDetail,
  LocalizedName,
  PluginClientFiles,
  StaticExtensionManifest,
} from "./types";

/**
 * The text holds bidirectional formatting characters (U+061C, U+200E, U+200F, U+202A-U+202E,
 * U+2066-U+2069) or control characters other than tab and line breaks: the kernel's `printable`
 * class, minus the whitespace a file body has. Such text can display in another order than the
 * model reads it ("Trojan Source").
 */
export const hasHiddenCharacters = (s: string): boolean =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this finds
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(
    s,
  );

/** The description in the UI language: the Chinese one in zh when there is one, else the English. */
export const descriptionOf = (
  i: { description: string; descriptionZh?: string | null },
  locale: string,
): string =>
  locale === "zh" && typeof i.descriptionZh === "string" ? i.descriptionZh : i.description;

/**
 * A connector template's setup guide in an item's latest version (the super admin's template
 * page, setup guides v2 spec §9.3): the `connector-template` guide whose `templates` name the
 * template, as the kernel resolves it; null without one.
 */
export function templateGuideIn(
  detail: CatalogItemDetail,
  templateId: string,
): { itemId: string; guideId: string; version: string } | null {
  const v = detail.versions.find((x) => x.version === detail.item.latestVersion);
  const g = (v?.manifest.setupGuides ?? []).find(
    (x) => x.place === "connector-template" && (x.templates ?? []).includes(templateId),
  );
  return g === undefined || v === undefined
    ? null
    : { itemId: detail.item.id, guideId: g.id, version: v.version };
}

/** The display name: the bilingual name in the UI language when there is one, else the item name. */
export function displayNameOf(
  i: { name: string; displayName: LocalizedName | null },
  locale: string,
): string {
  if (!i.displayName) return i.name;
  return locale === "zh" ? i.displayName.zh : i.displayName.en;
}

/** An item's source filter key: `manual` (file / npm import) or `marketplace:<marketplace id>`. */
export const sourceKeyOf = (i: Pick<CatalogItem, "marketplaceId">): string =>
  i.marketplaceId === null ? "manual" : `marketplace:${i.marketplaceId}`;

/** Leaf dot-paths and values of an object (arrays and primitives count as leaves), for displaying endpoint presets. */
export function endpointLeaves(v: Record<string, unknown>, base = ""): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, x] of Object.entries(v)) {
    const p = base === "" ? k : `${base}.${k}`;
    if (typeof x === "object" && x !== null && !Array.isArray(x) && Object.keys(x).length > 0) {
      out.push(...endpointLeaves(x as Record<string, unknown>, p));
    } else out.push([p, x]);
  }
  return out;
}

/** Reads the value at a dot-separated path in an endpoint object. */
export function getPath(v: unknown, path: string): unknown {
  let node: unknown = v;
  for (const seg of path.split(".")) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, seg)) return undefined;
    node = (node as Record<string, unknown>)[seg];
  }
  return node;
}

/** Writes a value at a dot-separated path, creating intermediate objects as needed. */
export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const segs = path.split(".");
  let node = obj;
  for (const seg of segs.slice(0, -1)) {
    const next = node[seg];
    if (typeof next !== "object" || next === null || Array.isArray(next)) node[seg] = {};
    node = node[seg] as Record<string, unknown>;
  }
  node[segs[segs.length - 1] as string] = value;
}

/** Formats an endpoint value for display. */
export function showValue(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

/** Whether an auth preset uses OAuth (org provides client id/secret instead of static credentials). */
export const isOAuth = (auth: Record<string, unknown>): boolean =>
  auth.type === "oauth_code" || auth.type === "oauth_client";

/**
 * What a connector template needs before it can be used: `client` (an OAuth client: the client
 * credentials flow always, the authorization-code flow only with a manually registered client) or
 * `credential` (a static credential the org owns); nothing otherwise.
 */
export function templateNeed(t: {
  auth: Record<string, unknown>;
}): "client" | "credential" | undefined {
  const a = t.auth;
  if (a.type === "oauth_client" || (a.type === "oauth_code" && a.client === "manual")) {
    return "client";
  }
  if (a.type !== "none" && !isOAuth(a) && a.ownership === "org") return "credential";
  return undefined;
}

/** The last segment of a plugin.json path (`./skills/pdf-tools` -> `pdf-tools`). */
const baseName = (path: string): string => path.replace(/\/+$/, "").split("/").pop() ?? path;

/** A skill's directory name from plugin.json `skills[].path`. */
export const skillNameOf = (path: string): string => baseName(path);

/** A connector template's id from plugin.json `connectorTemplates[].path` (`./connectors/gh.json` -> `gh`). */
export const templateIdOf = (path: string): string => baseName(path).replace(/\.json$/i, "");

/** An agent template's name from plugin.json `agents[].path` (`./agents/reviewer.md` -> `reviewer`). */
export const agentTemplateNameOf = (path: string): string => baseName(path).replace(/\.md$/i, "");

/** A client section's files in load order: entry, styles, assets. */
export const clientFilesOf = (c: PluginClientFiles): string[] => [
  ...(c.entry !== undefined ? [c.entry] : []),
  ...(c.styles ?? []),
  ...(c.assets ?? []),
];

/** Routes of the `http` group: member and admin (the kernel authenticates a person). */
const signedIn = (access: string): boolean => access === "member" || access === "admin";

const routeItem = (r: { method: string; path: string; access: string }): string =>
  `${r.method} ${r.path} (${r.access})`;

const flagItems = (enabled: boolean, label: string): string[] => (enabled ? [label] : []);

function clientPermissionItems(
  enabled: boolean | undefined,
  client: PluginClientFiles | undefined,
): string[] {
  if (enabled !== true) return [];
  if (client === undefined) return ["permissions.client"];
  return clientFilesOf(client);
}

/**
 * The permissions an extension declares in its static manifest, by category (the categories of the
 * kernel's permission view; empty ones left out). Only for display: the import review shows the
 * kernel's grouping with the sensitive items. Interface components and client code are groups of
 * their own and `sensitive` (client extensions spec §5.4: both block loading until approved); the
 * client group lists the files of the extension's `client` section when given (entry, styles,
 * assets, in that order), else the one key `permissions.client`.
 */
export function declaredPermissions(
  m: StaticExtensionManifest,
  client?: PluginClientFiles,
): { category: string; items: string[]; sensitive: boolean }[] {
  const p = m.permissions;
  const http = p.http ?? [];
  const groups = [
    { category: "provides", items: m.provides },
    { category: "requires", items: m.requires },
    { category: "optional", items: m.optional },
    { category: "secrets", items: flagItems(Boolean(p.secrets), "secrets") },
    { category: "storage", items: flagItems(Boolean(p.storage), "storage") },
    // routes show their access; public (no sign-in) and embed (embed token) routes form their own
    // groups, as in the kernel
    { category: "http", items: http.filter((r) => signedIn(r.access)).map(routeItem) },
    { category: "publicRoutes", items: http.filter((r) => r.access === "public").map(routeItem) },
    { category: "embedRoutes", items: http.filter((r) => r.access === "embed").map(routeItem) },
    { category: "tools", items: p.tools ?? [] },
    { category: "silentTools", items: p.silentTools ?? [], sensitive: true },
    {
      category: "hooks",
      items: [...(p.hooks ?? []), ...(p.policyHooks ?? []).map((h) => `policy:${h}`)],
    },
    { category: "models", items: (p.models ?? []).map((x) => x.purpose) },
    { category: "network", items: p.network ?? [] },
    {
      category: "privateEndpoints",
      items: (p.net?.privateEndpoints ?? []).map((e) => e.alias),
      sensitive: true,
    },
    { category: "ui", items: [...(p.ui?.views ?? []), ...(p.ui?.embeds ?? [])] },
    { category: "components", items: p.ui?.components ?? [], sensitive: true },
    {
      category: "client",
      items: clientPermissionItems(p.client, client),
      sensitive: true,
    },
    { category: "deviceAccess", items: p.deviceAccess?.services ?? [], sensitive: true },
    { category: "triggers", items: p.triggers?.emit ?? [] },
    { category: "inbox", items: flagItems(p.inbox === true, "personal inbox items") },
    { category: "agents", items: flagItems(p.agents?.read === true, "agents a member may use") },
    {
      category: "conversations",
      items: flagItems(p.conversations?.subjects === true, "conversations of its own subjects"),
    },
    {
      category: "people",
      items: flagItems(p.people?.read === true, "members' names and avatars"),
    },
    {
      category: "fullAccess",
      items: flagItems(Boolean(p.fullAccess?.rawEgress), "raw network egress"),
      sensitive: true,
    },
  ];
  return groups
    .filter((g) => g.items.length > 0)
    .map((g) => ({ category: g.category, items: g.items, sensitive: g.sensitive === true }));
}

/** A short commit for display (the first 7 characters). */
export const shortCommit = (sha: string): string => sha.slice(0, 7);

/** A git location in one line: `host/repo`, with the directory when it is not the root. */
export const gitLocation = (d: Pick<GitSourceDetail, "host" | "repo" | "path">): string =>
  d.path === "." || d.path === "" ? `${d.host}/${d.repo}` : `${d.host}/${d.repo} (${d.path})`;

/**
 * Whether an endpoint value is an http(s) address: such a field lets the connector send requests
 * to it (an isolated connector reaches only the origins of its endpoint's URL fields, #1519).
 */
export function isHttpUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
