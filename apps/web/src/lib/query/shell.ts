import { hashKey, type QueryClient } from "@tanstack/react-query";
import { getReadiness } from "../agents";
import { ApiClientError } from "../api";
import {
  type ConversationSearch,
  listConversationGroups,
  listConversations,
  MAX_CONVERSATION_REFS,
} from "../conversations";
import { listInbox } from "../inbox";
import { keepObservationPage, type ObservationClock } from "../observation-clock";
import { getMe, type Me } from "../session";
import { listUiContributions } from "../ui";
import { defineQuery } from "./define";
import { keys } from "./keys";
import { readGroupPage } from "./read-refresh";

/** The pending count the sidebar's inbox entry shows. */
export interface PendingCount {
  count: number;
  more: boolean;
}

/** The signed-in account, its memberships and its current org. */
export const meQuery = () =>
  defineQuery({ key: keys.account("self").me(), fn: getMe, freshness: "mine" });

/**
 * `/me` on a public page (sign-in, invitation): `null` for a visitor without a valid session (a
 * 401 `auth.*`); any other failure throws.
 */
export const maybeMeQuery = () =>
  defineQuery<Me | null>({
    key: keys.account("self").maybeMe(),
    fn: () =>
      getMe().catch((e: unknown) => {
        if (e instanceof ApiClientError && e.status === 401 && e.code.startsWith("auth.")) {
          return null;
        }
        throw e;
      }),
    freshness: "mine",
  });

/** The org's required setup and the viewer's optional checklist progress. */
export const readinessQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).readiness(),
    fn: () => getReadiness(orgId),
    freshness: "orgConfig",
  });

/**
 * The key of a sidebar view: `"default"` for the unfiltered live list (what the layout reads), else
 * the archived flag, the trimmed query and the state.
 */
export function groupsViewKey(s: ConversationSearch = {}): string {
  const archived = s.archived === true;
  const q = (s.q ?? "").trim();
  const state = s.state ?? "all";
  return !archived && q === "" && state === "all"
    ? "default"
    : JSON.stringify([archived, q, state]);
}

// A disabled observer (e.g. the native drawer) can supply the query function
// when a hint refetches this shared key. Resolve the mounted clock at read time.
// Server/prefetch reads without that view have no clock, even on cache reuse.
const mounted = new WeakMap<QueryClient, Map<string, ObservationClock>>();

export function observeGroups(client: QueryClient, hash: string, clock: ObservationClock) {
  const views = mounted.get(client) ?? new Map<string, ObservationClock>();
  mounted.set(client, views);
  views.set(hash, clock);
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.query.queryHash === hash &&
      event.action.type === "invalidate"
    )
      clock.invalidate();
  });
  return () => {
    unsubscribe();
    if (views.get(hash) === clock) views.delete(hash);
    if (!views.size) mounted.delete(client);
  };
}

/** The sidebar's conversation groups (first page) of one view, `search` as the kernel takes it. */
export const conversationGroupsQuery = (orgId: string, search: ConversationSearch = {}) => {
  const key = keys.org(orgId).conversationGroups(groupsViewKey(search));
  return defineQuery({
    key,
    fn: ({ client, signal }) => {
      const clock = mounted.get(client)?.get(hashKey(key));
      const load = () => listConversationGroups(orgId, search, signal);
      return readGroupPage(client, key, signal, (kind) =>
        clock ? clock.read(load, signal, kind) : load(),
      );
    },
    keep: keepObservationPage,
    freshness: "live",
  });
};

/** Each refresh has its own continuation reads. Reusing an older request in flight
 * could bring back rows the viewer can no longer see. */
export const moreConversationsQuery = (
  clock: ObservationClock,
  orgId: string,
  version: string,
  opts: {
    locationKey: string;
    after: string;
  } & ConversationSearch,
) =>
  defineQuery({
    key: keys.org(orgId).conversationGroupsMore("rows", JSON.stringify([version, opts])),
    fn: ({ signal }) => clock.read(() => listConversations(orgId, opts, signal), signal, "more"),
    keep: keepObservationPage,
    freshness: "live",
  });

/** The groups past the shown ones (the sidebar's More groups). */
export const moreGroupsQuery = (
  clock: ObservationClock,
  orgId: string,
  version: string,
  opts: { after: string } & ConversationSearch,
) =>
  defineQuery({
    key: keys.org(orgId).conversationGroupsMore("groups", JSON.stringify([version, opts])),
    fn: ({ signal }) =>
      clock.read(() => listConversationGroups(orgId, opts, signal), signal, "more"),
    keep: keepObservationPage,
    freshness: "live",
  });

/** How many conversations a page of the by-time list holds (the drawer shows the first 20). */
export const CONVERSATION_PAGE = 30;

/** What narrows the by-time list: a title substring and one agent. */
export type ConversationListSearch = {
  q?: string;
  agentId?: string;
  target?: string;
  deviceId?: string;
};

const listParams = (s: ConversationListSearch, after?: string) =>
  JSON.stringify([
    s.q?.trim() ?? "",
    s.agentId ?? "",
    s.target ?? "",
    s.deviceId ?? "",
    after ?? "",
  ]);

/**
 * A page of the conversations page (`GET …/conversations`, my conversations by time, newest
 * first); `after` continues from the previous page's `next`. The first page asks for the exact
 * `total` the page header shows.
 */
export const conversationListQuery = (
  orgId: string,
  search: ConversationListSearch = {},
  after?: string,
) =>
  defineQuery({
    key: keys.org(orgId).conversationList(listParams(search, after)),
    fn: () =>
      listConversations(orgId, {
        limit: CONVERSATION_PAGE,
        ...(search.q?.trim() ? { q: search.q } : {}),
        ...(search.agentId ? { agentId: search.agentId } : {}),
        ...(search.target ? { target: search.target } : {}),
        ...(search.deviceId ? { deviceId: search.deviceId } : {}),
        ...(after !== undefined ? { after } : { withTotal: true, withFacets: true }),
      }),
    freshness: "live",
  });

/**
 * The compact drawer's recent conversations: the newest page of my conversations by time, its own
 * entry (the drawer polls it every 30 s), so it asks for no count. Under the same list prefix, so
 * every write that refreshes the conversations page refreshes it too.
 */
export const drawerRecentQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).conversationList("recent"),
    fn: () => listConversations(orgId, { limit: CONVERSATION_PAGE }),
    freshness: "live",
  });

/** At most this many conversations the composer's `@` menu lists. */
export const CONVERSATION_MENTION_ROWS = 5;

/**
 * How many conversations the composer's `@` search reads: the rows it shows plus the ones it
 * drops client-side (the conversation being written in and up to
 * {@link MAX_CONVERSATION_REFS} already referenced), so a full menu stays full.
 */
export const CONVERSATION_MENTION_LIMIT = CONVERSATION_MENTION_ROWS + 1 + MAX_CONVERSATION_REFS;

/**
 * The composer `@` menu's conversations group (@ conversations spec §3): my newest conversations
 * whose title contains `q` (all of them, newest first, for a blank `q`), at most
 * {@link CONVERSATION_MENTION_LIMIT}. Under the list prefix, so a rename or a new conversation
 * refreshes it.
 */
export const conversationMentionQuery = (orgId: string, q: string) =>
  defineQuery({
    key: keys.org(orgId).conversationList(JSON.stringify(["mention", q.trim()])),
    fn: () =>
      listConversations(orgId, {
        limit: CONVERSATION_MENTION_LIMIT,
        ...(q.trim() !== "" ? { q } : {}),
      }),
    freshness: "live",
  });

/** The inbox entry's count. */
export const inboxCountQuery = (orgId: string) =>
  defineQuery<PendingCount>({
    key: keys.org(orgId).inboxCount(),
    fn: () => listInbox(orgId).then((r) => ({ count: r.items.length, more: r.truncated === true })),
    freshness: "live",
  });

/** The extension pages (slot `org.page`) of the sidebar's More menu. */
export const extensionPagesQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).extensionPages(),
    fn: () =>
      listUiContributions(orgId).then(({ items }) => items.filter((c) => c.slot === "org.page")),
    freshness: "orgConfig",
  });
