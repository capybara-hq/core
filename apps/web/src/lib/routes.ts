import type { OptionalStepId } from "./agents";

/**
 * Pages reachable without signing in. `/s` is a share link (file sharing design §6): the page
 * itself sends a visitor of an internal link to sign in. `/handoff` is a shell's browser handoff
 * (shell external authorization spec §2, §3): the ticket page's layout sends a signed-out visitor
 * to sign in, and the done page only shows a result.
 */
export const PUBLIC_PREFIXES = ["/login", "/setup", "/invite", "/bind", "/s", "/handoff"] as const;

/**
 * Whether a page path (no query) is a browser handoff page: `/handoff/<ticket>` carries its
 * single-use ticket in the address, `/handoff/done` the flow's result and return page. Neither
 * sends a referrer.
 */
export const isHandoffPath = (path: string): boolean => path.startsWith("/handoff/");

/** Whether a page path (no query) is a share page `/s/<code>`. */
export const isSharePath = (path: string): boolean => path.startsWith("/s/");

/**
 * The link page (login extensions spec §5): a third-party sign-in without a linked account
 * finishes here with a username and password. Its ticket is in the query, so the page sends no
 * referrer, and a signed-in visitor stays on it (the sign-in replaces the session).
 */
export const LINK_PAGE_PATH = "/login/link";

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Match a route and its descendants, ignoring query and fragment components. */
export const routeWithin = (url: string, route: string): boolean =>
  under(url.split(/[?#]/, 1)[0] ?? "", route);

/** Build a replacement href while carrying its existing query and fragment. */
export function routeWithLocation(path: string, search: string, hash = ""): string {
  const query = search.startsWith("?") ? search.slice(1) : search;
  return `${path}${query === "" ? "" : `?${query}`}${hash}`;
}

/** Whether a page path (no query) is public: one of {@link PUBLIC_PREFIXES} or below it. */
export const isPublicPath = (path: string): boolean => PUBLIC_PREFIXES.some((p) => under(path, p));

/** Whether a page path (no query) is in the admin console. */
export const isAdminPath = (path: string): boolean => under(path, "/admin");

/**
 * The workspace's home: the new conversation at `/` (maintainer decision 2026-11-07, acceptance;
 * there is no separate home page). The old `/chat` redirects here permanently (`next.config.mjs`),
 * and every "go home" (sign-in, setup, an org switch, the not-found page, the path's org scope)
 * goes here directly.
 */
export const HOME_PATH = "/";

/** The new conversation, with `agentId` picked when given (`/?agent=<id>`). */
export const newConversationPath = (agentId?: string, deviceId?: string): string =>
  agentId === undefined
    ? HOME_PATH
    : `${HOME_PATH}?agent=${encodeURIComponent(agentId)}${deviceId ? `&deviceId=${encodeURIComponent(deviceId)}` : ""}`;

/** Draft at a working location. The kernel rechecks the representative on submission. */
export const locationConversationPath = (locationKey: string, conversationId: string): string =>
  `${HOME_PATH}?${new URLSearchParams({ locationKey, conversationId })}`;

/** The new conversation with an existing library file in its composer. */
export const fileConversationPath = (fileId: string): string =>
  `${HOME_PATH}?${new URLSearchParams({ files: fileId })}`;

/** The home route's unique, ordered library file IDs, bounded by the kernel's attachment cap. */
export function libraryDraftFileIds(values: string | string[] | undefined): string[] {
  const ids = new Set<string>();
  for (const value of [values ?? []].flat()) {
    for (const input of value.split(",")) {
      const id = input.trim();
      if (id !== "" && id !== "." && id !== ".." && id.length <= 100) ids.add(id);
      if (ids.size === 100) return [...ids];
    }
  }
  return [...ids];
}

/** The longest `?draft=` the new conversation reads into its composer; the rest is dropped. */
export const MAX_DRAFT_PARAM = 4000;

/**
 * The new conversation with `draft` in its composer (`/?draft=<text>`): prefilled, never sent; the
 * person reads it and sends it themselves. A draft carries no secret (the callers build it from
 * names and ids only).
 */
export function draftConversationPath(draft: string): string {
  const query = new URLSearchParams({ draft: draft.slice(0, MAX_DRAFT_PARAM) });
  return `${HOME_PATH}?${query}`;
}

/** Opens the new composer with a localized checklist prompt identified by its step. */
export const onboardingConversationPath = (step: OptionalStepId): string => `/onboarding/${step}`;
