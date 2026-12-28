import type { QueryClient, UseQueryOptions } from "@tanstack/react-query";
import type { ApiClientError } from "../../api";
import { myRole, type OrgRole, roleAtLeast } from "../../members";
import type { Me } from "../../session";
import type { UiLocale } from "../../ui";

/** What a route's queries are built from. */
export interface RouteCtx {
  /** The dynamic segments, decoded (`[...rest]` joined with `/`). */
  params: Record<string, string>;
  search: URLSearchParams;
  /** `null` on the public (auth) pages, which read no session first. */
  me: Me | null;
  /** The current org; `null` without one. */
  orgId: string | null;
  /** The page's UI locale (reads that render text in it, such as an extension view). */
  locale: UiLocale;
  /** A cookie of the document request (the viewer's zone `cb-tz`, a remembered view). */
  cookie: (name: string) => string | undefined;
  /** The request's time (ms): what "today" is for a read keyed by days. */
  now: number;
}

/**
 * One page of the app: the queries its first paint needs (web query cache spec §3.1). The layout
 * prefetches them on a document request; the page's view reads them by the same options.
 */
export interface RouteEntry {
  /** The app-dir form without the route group: `/chat/[conversationId]`, `/[...rest]`. */
  pattern: string;
  queries(ctx: RouteCtx): UseQueryOptions<unknown, ApiClientError>[];
  /**
   * Reads that need the first wave's answers; run after it. It only prefetches (through `qc`) and
   * must not rely on throwing: `prefetchRoute` swallows a rejection, and what it started stays in
   * the cache as it is.
   */
  then?(ctx: RouteCtx, qc: QueryClient): Promise<void>;
  /** Why the entry prefetches nothing. */
  none?: string;
  /**
   * A management page that is handed off in the native touch shell (mobile touch plan Task 29):
   * the shell shows "Manage this on a computer" in its place. Set from `DESKTOP_ONLY_PREFIXES`;
   * presentation only, the kernel still decides access. `"orgAdmins"`: only for an org admin, who
   * manages there; a member reads the page on touch (`MEMBER_READABLE_ON_TOUCH`, decided by
   * `desktopOnlyFor`).
   */
  desktopOnly?: boolean | "orgAdmins";
}

/** The query and follow-up handlers bound to a route pattern in `routes.ts`. */
export type RouteHandlers = Pick<RouteEntry, "queries" | "then">;

/**
 * A query of any data type as a route entry lists it (the options are not assignable to
 * `UseQueryOptions<unknown>` as they are: their callbacks take `T`).
 */
export const q = <T>(o: UseQueryOptions<T, ApiClientError>) =>
  o as unknown as UseQueryOptions<unknown, ApiClientError>;

/** Shared empty-queries handler for routes that declare `none`. */
export const noQueries: RouteEntry["queries"] = () => [];

/** Whether the session's role in its current org reaches `min` (a page gated below it reads nothing). */
export const atLeast = (me: Me | null, min: OrgRole): boolean =>
  me !== null && roleAtLeast(myRole(me), min);

/** Whether the session is a super admin's (the admin console reads nothing for anyone else). */
export const superAdmin = (me: Me | null): boolean => me?.account.isSuperAdmin === true;
