"use client";

import { useTranslations } from "next-intl";
import { useContext } from "react";
import { usePathname } from "../../i18n/navigation";
import {
  ORG_CAPABILITY_SECTIONS,
  ORG_CUSTOMIZE_RESOURCES,
  PLATFORM_CAPABILITY_SECTIONS,
} from "../../lib/capability-routes";
import { HOME_PATH } from "../../lib/routes";
import { ACCOUNT_HOME, useAccountNav } from "../settings-nav";
import { SessionContext } from "./session";

/** One segment of the page head's path line (design `PageHeaderProps.path`). */
export type PathSegment = { label: string; href?: string };

/**
 * Where a page lives: a workspace page (the org's name), a personal page, or the admin console.
 */
export type PathScope = "org" | "home" | "admin";

/**
 * The route words of each scope's paths (spec §2.4): a path names its places by the sidebar's and
 * the tabs' names (`Admin console / Connectors / Templates`), never by URL slugs. Keys are the route words; the
 * labels live in the `path` messages.
 */
export const PATH_WORDS = {
  admin: [
    "root",
    "inbox",
    "audit",
    "accounts",
    "orgs",
    "plugins",
    "extensions",
    "skills",
    "agents",
    "connectors",
    "themes",
    "models",
    "usage",
    "capacity",
    "settings",
    "templates",
    "market",
    "pending",
    "sources",
    "import",
  ],
  org: [
    "root",
    "agents",
    "skills",
    "connectors",
    "automations",
    "files",
    "conversations",
    "inbox",
    "plugins",
    "devices",
    "channels",
    "evals",
    "trajectories",
    "settings",
    "new",
    "install",
    "run",
    "enable",
    "organization",
    "appearance",
    "navigation",
    "models",
    "audit",
    "sandbox",
    "members",
    "shares",
    "tokens",
    "templates",
  ],
  home: [
    "root",
    "profile",
    "preferences",
    "notifications",
    "connections",
    "identities",
    "grants",
    "shares",
  ],
} as const;

/** A route word of `scope` (a key of the `path.<scope>` messages; a test keeps the two in step). */
export type PathWord<S extends PathScope> = (typeof PATH_WORDS)[S][number];

/** Whether `word` is a route word of `scope`. */
export function isPathWord(scope: PathScope, word: string): boolean {
  return (PATH_WORDS[scope] as readonly string[]).includes(word);
}

/**
 * The path of a page head (spec §2.4): the scope first, then the page and the object. An org page
 * starts with the org's display name (as the sidebar's org switcher shows it), never its slug.
 * `rest` are the segments after the scope, route words (from {@link usePathWord}) or object names;
 * segments with an `href` link. The scope links to its root (home, the new conversation, for an
 * org; `/admin` for the admin console; the personal settings' first page for a personal page),
 * each scope named by its `labels` (the admin console's, the personal settings' and the workspace
 * fallback names, never `/admin` or `~`).
 */
export function buildPagePath(
  scope: PathScope,
  orgName: string | undefined,
  rest: PathSegment[],
  labels: { admin: string; home: string; org: string } = {
    admin: "Admin console",
    home: "Personal settings",
    org: "Workspace",
  },
): PathSegment[] {
  let first: PathSegment;
  if (scope === "home") first = { label: labels.home, href: ACCOUNT_HOME };
  else if (scope === "admin") first = { label: labels.admin, href: "/admin" };
  else first = { label: orgName ?? labels.org, href: HOME_PATH };
  return [first, ...rest];
}

/**
 * {@link buildPagePath} for the signed-in account: the current org's name from the session. Safe
 * outside a session (gates, error pages): the org scope then uses the workspace root label.
 */
export function usePagePath(scope: PathScope, ...rest: PathSegment[]): PathSegment[] {
  const me = useContext(SessionContext)?.me;
  const t = useTranslations("path");
  const name = me?.memberships.find((m) => m.orgId === me.currentOrgId)?.name;
  return buildPagePath(scope, name, rest, {
    admin: t("admin.root"),
    home: t("home.root"),
    org: t("org.root"),
  });
}

/**
 * A route word of `scope` as a path segment: its translated name (the sidebar's or the tab's), linked
 * to `href` when given. `usePathWord("admin")("connectors", "/admin/connectors")` reads "Connectors" in en.
 */
export function usePathWord<S extends PathScope>(
  scope: S,
): (word: PathWord<S>, href?: string) => PathSegment {
  const t = useTranslations(`path.${scope}`) as unknown as (key: string) => string;
  return (word, href) => (href === undefined ? { label: t(word) } : { label: t(word), href });
}

/** A UUID segment: shown by its first 8 characters. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every page of the signed-in app (`src/app/(app)/**\/page.tsx`, the catch-all aside; a test keeps
 * the list in step with the files): `[name]` matches one segment. A path segment links only when
 * the path up to it is one of these, so `/settings`, `/account`, `/evals/runs` or `/p/<plugin>`,
 * which have no page, read as plain text.
 */
export const APP_PAGES: readonly string[] = [
  "/",
  "/account/connections",
  "/account/grants",
  "/account/identities",
  "/account/notifications",
  "/account/preferences",
  "/account/profile",
  "/account/shares",
  "/admin",
  "/admin/accounts",
  "/admin/agents",
  "/admin/agents/[id]",
  "/admin/agents/templates",
  "/admin/agents/templates/[id]",
  "/admin/audit",
  "/admin/capabilities",
  "/admin/capabilities/[section]",
  "/admin/capabilities/models/[plugin]",
  "/admin/connectors",
  "/admin/connectors/[id]",
  "/admin/connectors/templates",
  "/admin/connectors/templates/[id]",
  "/admin/erasure-requests/[workId]",
  "/admin/inbox",
  "/admin/marketplace",
  "/admin/marketplace/sources",
  "/admin/orgs",
  "/admin/p/[plugin]/[id]",
  "/admin/plugins",
  "/admin/plugins/[itemId]",
  "/admin/plugins/extensions",
  "/admin/plugins/extensions/[name]",
  "/admin/plugins/extensions/[name]/permissions",
  "/admin/plugins/import",
  "/admin/plugins/pending",
  "/admin/plugins/inventory",
  "/admin/push",
  "/admin/settings",
  "/admin/skills",
  "/admin/skills/[id]",
  "/admin/storage",
  "/admin/themes",
  "/admin/themes/[id]",
  "/admin/usage",
  "/admin/capacity",
  "/agents",
  "/agents/[id]",
  "/agents/new",
  "/agents/templates/[id]",
  "/capabilities",
  "/capabilities/context",
  "/capabilities/file-previews",
  "/capabilities/models",
  "/capabilities/models/[plugin]",
  "/capabilities/trigger-sources",
  "/capabilities/web-tools",
  "/channels",
  "/channels/[id]",
  "/channels/new",
  "/chat/[conversationId]",
  "/connectors",
  "/connectors/[connectorId]",
  "/connectors/install",
  "/conversations",
  "/devices",
  "/devices/[id]",
  "/evals",
  "/evals/[setId]",
  "/evals/[setId]/cases/[caseId]",
  "/evals/[setId]/run",
  "/evals/new",
  "/evals/runs/[runId]",
  "/files",
  "/inbox",
  "/marketplace",
  "/onboarding/[step]",
  "/p/[plugin]/[id]",
  "/plugins",
  "/plugins/[itemId]",
  "/plugins/[itemId]/enable",
  "/plugins/extensions",
  "/plugins/extensions/[name]",
  "/automations",
  "/automations/[id]",
  "/automations/new",
  "/settings/appearance",
  "/settings/audit",
  "/settings/members",
  "/settings/navigation",
  "/settings/organization",
  "/settings/sandbox",
  "/settings/security",
  "/settings/automations",
  "/settings/shares",
  "/settings/tokens",
  "/skills",
  "/skills/[id]",
  "/trajectories",
  "/trajectories/[conversationId]",
];

/** {@link APP_PAGES} as a tree of segments, the way the router walks it. */
type PageNode = { page: boolean; named: Map<string, PageNode>; param?: PageNode };
const newNode = (): PageNode => ({ page: false, named: new Map() });
const PAGE_TREE: PageNode = newNode();
for (const p of APP_PAGES) {
  let node = PAGE_TREE;
  for (const seg of p.split("/").filter((s) => s !== "")) {
    if (seg.startsWith("[")) {
      node.param ??= newNode();
      node = node.param;
    } else {
      let next = node.named.get(seg);
      if (next === undefined) {
        next = newNode();
        node.named.set(seg, next);
      }
      node = next;
    }
  }
  node.page = true;
}

/**
 * Whether `parts` (a path's segments) name a page of {@link APP_PAGES}. As in the router, a named
 * folder wins over a `[param]` one: `/evals/runs` is the folder `runs` (no page), not a set.
 */
export function isAppPage(parts: readonly string[]): boolean {
  let node: PageNode | undefined = PAGE_TREE;
  for (const part of parts) {
    node = node.named.get(part) ?? node.param;
    if (node === undefined) return false;
  }
  // A named model-detail folder shares its index with the dynamic capability section.
  return (
    node.page || PLATFORM_CAPABILITY_SECTIONS.some(({ href }) => href === `/${parts.join("/")}`)
  );
}

/**
 * The segments after the scope of a page path (see {@link useRoutePath}): decoded, UUIDs as their
 * first 8 characters, and every segment but the last linked when the path up to it is a page.
 */
export function routeSegments(pathname: string): { scope: PathScope; rest: PathSegment[] } {
  const parts = pathname.split("/").filter((p) => p !== "");
  let scope: PathScope = "org";
  if (parts[0] === "admin") scope = "admin";
  else if (parts[0] === "account") scope = "home";
  const offset = scope === "org" ? 0 : 1;
  const rest = parts.slice(offset).map((raw, i, all): PathSegment => {
    let label = raw;
    try {
      label = decodeURIComponent(raw);
    } catch {
      // a malformed escape stays as it came
    }
    if (UUID.test(label)) label = label.slice(0, 8);
    const upTo = parts.slice(0, offset + i + 1);
    return i < all.length - 1 && isAppPage(upTo)
      ? { label, href: `/${upTo.join("/")}` }
      : { label };
  });
  return { scope, rest };
}

/** Labels for Customize routes come from the same entries as the capability navigation. */
type OrgCapabilityPathWord =
  | (typeof ORG_CUSTOMIZE_RESOURCES)[number]["id"]
  | (typeof ORG_CAPABILITY_SECTIONS)[number]["id"]
  | "customize";

const ORG_CAPABILITY_PATH_WORDS = new Map<string, OrgCapabilityPathWord>([
  ["/capabilities", "customize"] as const,
  ...[...ORG_CUSTOMIZE_RESOURCES, ...ORG_CAPABILITY_SECTIONS].map(
    ({ href, id }) => [href, id] as const,
  ),
]);

type PlatformCapabilityPathWord =
  | (typeof PLATFORM_CAPABILITY_SECTIONS)[number]["id"]
  | "hub"
  | "marketplace"
  | "push"
  | "storage";

const PLATFORM_CAPABILITY_PATH_WORDS = new Map<string, PlatformCapabilityPathWord>([
  ["/admin/capabilities", "hub"],
  ["/admin/marketplace", "marketplace"],
  ["/admin/push", "push"],
  ["/admin/storage", "storage"],
  ...PLATFORM_CAPABILITY_SECTIONS.map(({ href, id }) => [href, id] as const),
]);

/**
 * The page path of the current route (spec §2.4), for pages that have no head of their own (the
 * error and not-found pages). Personal settings use the labels from their navigation. Every
 * segment but the last links to its route when that route is a page; UUIDs read as their first
 * 8 characters.
 */
export function useRoutePath(): PathSegment[] {
  const pathname = usePathname();
  const { scope, rest } = routeSegments(pathname);
  const t = useTranslations(`path.${scope}`) as unknown as (key: string) => string;
  const capability = useTranslations("capabilityEntry");
  const parts = pathname.split("/").filter((part) => part !== "");
  const accountPages = useAccountNav().flatMap((group) => group.items);
  const named = rest.map((segment, i) => {
    if (scope === "home") {
      if (i > 0) return segment;
      const page = accountPages.find((item) => item.href === `/account/${segment.label}`);
      return page === undefined ? segment : { ...segment, label: page.label };
    }
    const pathWords = scope === "org" ? ORG_CAPABILITY_PATH_WORDS : PLATFORM_CAPABILITY_PATH_WORDS;
    const depth = scope === "org" ? i + 1 : i + 2;
    const word = pathWords.get(`/${parts.slice(0, depth).join("/")}`);
    if (word !== undefined) return { ...segment, label: capability(word) };
    return isPathWord(scope, segment.label) ? { ...segment, label: t(segment.label) } : segment;
  });
  return usePagePath(scope, ...named);
}
