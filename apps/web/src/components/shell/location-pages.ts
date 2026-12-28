import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  ConversationGroup,
  ConversationGroupsPage,
  ConversationListPage,
  ConversationSearch,
} from "../../lib/conversations";
import type { ObservationClock } from "../../lib/observation-clock";
import { moreConversationsQuery, moreGroupsQuery } from "../../lib/query/shell";

type Page = Pick<ConversationGroupsPage, "groups" | "next">;
type Depth = { groups: number; rows: Map<string, number> };
const empty: Depth = { groups: 0, rows: new Map() };

function extend(depth: Depth, key?: string): Depth {
  if (key === undefined) return { ...depth, groups: depth.groups + 1 };
  const rows = new Map(depth.rows);
  rows.set(key, (rows.get(key) ?? 0) + 1);
  return { ...depth, rows };
}

/** Keep each row at its first occurrence even if a binding changes between page reads. */
function unique(page: Page): Page {
  const keys = new Set<string>();
  const ids = new Set<string>();
  const groups: ConversationGroup[] = [];
  for (const g of page.groups) {
    if (keys.has(g.key)) continue;
    keys.add(g.key);
    const conversations = g.conversations.filter((c) => !ids.has(c.id) && ids.add(c.id));
    if (conversations.length) groups.push({ ...g, conversations });
  }
  return { ...page, groups };
}

// Compare the exact pages that supplied the expanded rows. A changed cursor,
// membership, device, authority or pending decision rules out holding the old
// tree. The short-lived positive itself is never carried over by the clock.
function shape(page: Page | ConversationListPage) {
  return JSON.stringify(page, (key, value) => {
    if (key === "localProcess" && value?.state !== "stopped") return undefined;
    return value;
  });
}

type Loaded = { page: Page; depth: Depth; shapes: Map<string, string> };
async function load(
  qc: QueryClient,
  clock: ObservationClock,
  orgId: string,
  search: ConversationSearch,
  from: State,
  wanted: Depth,
  current: () => boolean,
  checked: (key: string, shape: string) => void,
): Promise<Loaded | null> {
  // A failed renewal must remove the old menu immediately, even if the client
  // normally retries a transient read before reporting a failure.
  const options = { gcTime: 0, ...(from.renewal && from.rechecking && { retry: false }) };
  const shapes = new Map(from.shapes);
  const verify = (key: string, page: Page | ConversationListPage) => {
    const signature = shape(page);
    shapes.set(key, signature);
    checked(key, signature);
  };
  const groups = [...from.page.groups];
  let next = from.page.next;
  let count = from.depth.groups;
  while (count < wanted.groups && next !== null && current()) {
    const page = await qc.fetchQuery({
      ...moreGroupsQuery(clock, orgId, from.version, { after: next, ...search }),
      ...options,
    });
    if (page.cursorMissing || next === page.next) return null;
    verify(JSON.stringify([next]), page);
    groups.push(...page.groups);
    next = page.next;
    count++;
  }
  const rows = new Map<string, number>();
  for (const [index, g] of groups.entries()) {
    const target = wanted.rows.get(g.key) ?? 0;
    if (!target) continue;
    let loaded = from.depth.rows.get(g.key) ?? 0;
    let group = g;
    while (loaded < target && group.next !== null && current()) {
      const page = await qc.fetchQuery({
        ...moreConversationsQuery(clock, orgId, from.version, {
          locationKey: g.key,
          after: group.next,
          ...search,
        }),
        ...options,
      });
      if (page.cursorMissing || group.next === page.next) return null;
      verify(JSON.stringify([g.key, group.next]), page);
      group = {
        ...group,
        conversations: [...group.conversations, ...page.conversations],
        more: page.next !== null,
        next: page.next,
      };
      loaded++;
    }
    if (loaded) rows.set(g.key, loaded);
    groups[index] = group;
  }
  return { page: unique({ groups, next }), depth: { groups: count, rows }, shapes };
}

type State = Loaded & {
  view: string;
  first: Page | undefined;
  version: string;
  wanted: Depth;
  rechecking: boolean;
  renewal: boolean;
};

/**
 * Retain expansion depth across a refresh. For passive expiry only, keep the
 * same mounted rows until their replacements are ready. Re-read only pages the
 * viewer opened, following the new cursors and checking visibility even for unchanged
 * first pages. A missing anchor resets depth before one same-view refresh.
 */
export function useLocationPages(
  clock: ObservationClock,
  orgId: string,
  view: string,
  search: ConversationSearch,
  first: Page | undefined,
  version: string,
  ready: boolean,
  preserve: boolean,
  retry: () => void,
  onError?: (e: unknown) => void,
) {
  const qc = useQueryClient();
  const [state, setState] = useState<State | null>(null);
  const [held, setHeld] = useState<Loaded>();
  const callbacks = useRef({ retry, onError });
  callbacks.current = { retry, onError };
  let shown = state;
  if (!shown || shown.view !== view || shown.first !== first || shown.version !== version) {
    const wanted = first && shown?.view === view ? shown.wanted : empty;
    const renewal = !!first && clock.isRenewal(first);
    const retain =
      renewal &&
      first &&
      shown &&
      shown.view === view &&
      shown.first &&
      !shown.rechecking &&
      shown.wanted === shown.depth &&
      shown.shapes.size &&
      shape(shown.first) === shape(first);
    setHeld(retain && shown ? shown : undefined);
    shown = {
      view,
      first,
      version,
      page: first ?? { groups: [], next: null },
      renewal,
      shapes: new Map(),
      depth: empty,
      wanted,
      rechecking: wanted.groups > 0 || wanted.rows.size > 0,
    };
    setState(shown);
  }
  if (held && (!preserve || !ready || !shown.rechecking || !first || !clock.isRenewal(first)))
    setHeld(undefined);
  const snapshot = shown;
  const retired = snapshot.renewal && snapshot.rechecking && !clock.isRenewal(snapshot.page);
  useEffect(() => {
    if (!ready || retired || snapshot.wanted === snapshot.depth) return;
    let current = true;
    const valid = () =>
      current && (!snapshot.renewal || !snapshot.rechecking || clock.isRenewal(snapshot.page));
    const checked = (key: string, signature: string) => {
      if (current)
        setHeld((previous) => (previous?.shapes.get(key) === signature ? previous : undefined));
    };
    void load(qc, clock, orgId, search, snapshot, snapshot.wanted, valid, checked)
      .then((result) => {
        if (!valid()) return;
        if (!result) {
          setState(null);
          callbacks.current.retry();
          return;
        }
        setState({ ...snapshot, ...result, rechecking: false, wanted: result.depth });
      })
      .catch((error: unknown) => {
        if (!valid()) return;
        setState({ ...snapshot, rechecking: false, wanted: snapshot.depth });
        callbacks.current.onError?.(error);
      });
    return () => {
      current = false;
    };
  }, [snapshot, ready, retired, qc, clock, orgId, search]);
  const more = (key?: string) => {
    if (!ready) return;
    setState((s) =>
      s && s.view === view && s.wanted === s.depth ? { ...s, wanted: extend(s.depth, key) } : s,
    );
  };
  const rechecking = ready && !retired && shown.rechecking;
  return { page: held?.page ?? shown.page, more, rechecking };
}
