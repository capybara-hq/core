import type { DehydratedState, QueryClient } from "@tanstack/react-query";
import {
  type ConversationEvent,
  listAllEvents,
  listEvents,
  listEventsBefore,
} from "../conversations";
import type { PersonRef } from "../people";
import { keys } from "./keys";

/**
 * The cached part of a conversation's log (history paging spec §3): `events` is a contiguous
 * suffix of the log in seq order, `turnsBefore` how many runs started before its first event.
 */
export interface EventWindow {
  events: ConversationEvent[];
  turnsBefore: number;
  /**
   * The accounts the cached events name, by id (the events response's `people`, read time). An id
   * the map lacks has left the platform. Absent in a window nothing has read yet (a seeded one).
   */
  people?: Record<string, PersonRef>;
}

/** `a` and `b` merged by seq: none twice, ascending. */
function mergeBySeq(
  a: readonly ConversationEvent[],
  b: readonly ConversationEvent[],
): ConversationEvent[] {
  const bySeq = new Map<number, ConversationEvent>();
  for (const e of a) bySeq.set(e.seq, e);
  for (const e of b) if (!bySeq.has(e.seq)) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

/**
 * Two windows of one log united by seq when they overlap or touch (the earlier start's
 * `turnsBefore`); disjoint ones would leave a gap, so `incoming` (the newer read) wins whole.
 */
export function mergeWindows(cached: EventWindow, incoming: EventWindow): EventWindow {
  const a = cached.events;
  const b = incoming.events;
  const people = { ...cached.people, ...incoming.people };
  const withPeople = (w: EventWindow): EventWindow =>
    Object.keys(people).length === 0 ? w : { ...w, people };
  if (a.length === 0) return withPeople(incoming);
  if (b.length === 0) return withPeople(cached);
  const aFirst = (a[0] as ConversationEvent).seq;
  const bFirst = (b[0] as ConversationEvent).seq;
  const aLast = (a.at(-1) as ConversationEvent).seq;
  const bLast = (b.at(-1) as ConversationEvent).seq;
  if (bFirst > aLast + 1 || aFirst > bLast + 1) return withPeople(incoming);
  return withPeople({
    events: mergeBySeq(a, b),
    turnsBefore: aFirst <= bFirst ? cached.turnsBefore : incoming.turnsBefore,
  });
}

const isEventsKey = (k: readonly unknown[]) =>
  k.length === 5 && k[0] === "org" && k[2] === "conversation" && k[4] === "events";

/**
 * A dehydrated state (a later server render: `router.refresh()`) with every conversation log the
 * cache already holds merged into it, so hydrating it never drops events the stream appended
 * after the server read, nor the earlier pages the reader loaded: the cached window and the
 * server's are united by seq ({@link mergeWindows}).
 */
export function mergeHydratedEvents(qc: QueryClient, state: DehydratedState): DehydratedState {
  return {
    ...state,
    queries: state.queries.map((q) => {
      if (!isEventsKey(q.queryKey)) return q;
      const cached = qc.getQueryData<EventWindow>(q.queryKey);
      const incoming = q.state.data as EventWindow | undefined;
      if (cached === undefined || incoming === undefined) return q;
      return { ...q, state: { ...q.state, data: mergeWindows(cached, incoming) } };
    }),
  };
}

/** Joins `people` into the cached window's map (nothing while the log is not cached). */
function addPeople(
  qc: QueryClient,
  orgId: string,
  id: string,
  people: Record<string, PersonRef>,
): void {
  if (Object.keys(people).length === 0) return;
  qc.setQueryData<EventWindow>(keys.org(orgId).conversation(id).events(), (win) =>
    win === undefined ? win : { ...win, people: { ...win.people, ...people } },
  );
}

/** The payload keys of an event that can name an account the page has not read yet. */
const STREAMED_PERSON_KEYS = [
  "authorAccountId",
  "triggerAccountId",
  "byAccountId",
  "requestedFor",
] as const;

/**
 * The people reads in flight, per query client: `<orgId>/<conversation id>/<account id>`. A second
 * frame naming an id whose read still runs reads nothing.
 */
const peopleReads = new WeakMap<QueryClient, Set<string>>();

/**
 * Reads the people a streamed event names when the window does not know them yet (an account that
 * joined the conversation after the page loaded): the events read for that one event carries the
 * sidecar. At most one read runs per conversation and unknown id at a time. Only a window a read
 * filled is checked (a seeded one is the viewer's own conversation: its people are known from the
 * session). A failed read leaves the id as departed.
 */
export async function learnPeople(
  qc: QueryClient,
  orgId: string,
  id: string,
  event: ConversationEvent,
): Promise<void> {
  const payload = event.payload as Record<string, unknown> | null;
  const known = qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events())?.people;
  if (known === undefined) return;
  let inFlight = peopleReads.get(qc);
  if (inFlight === undefined) {
    inFlight = new Set();
    peopleReads.set(qc, inFlight);
  }
  const reading = inFlight;
  const knownMap = new Map(Object.entries(known));
  const payloadMap = payload ? new Map(Object.entries(payload)) : null;
  const ids = new Set<string>();
  for (const k of STREAMED_PERSON_KEYS) {
    const v = payloadMap?.get(k);
    if (typeof v === "string" && !knownMap.has(v) && !reading.has(`${orgId}/${id}/${v}`)) {
      ids.add(`${orgId}/${id}/${v}`);
    }
  }
  if (ids.size === 0) return;
  for (const key of ids) reading.add(key);
  try {
    const page = await listEvents(orgId, id, event.seq - 1, 1);
    addPeople(qc, orgId, id, page.people);
  } catch {
    // cosmetic: the id shows as a former member until the next read
  } finally {
    for (const key of ids) reading.delete(key);
  }
}

/**
 * Merges `events` into the cached log of the conversation by `seq`: none twice, in ascending
 * order. Returns how many were new. Nothing happens while the log is not cached (the stream opens
 * only once it is). `people` (the read's sidecar) joins the window's map.
 */
export function appendEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
  events: readonly ConversationEvent[],
  people?: Record<string, PersonRef>,
  onAdded?: (event: ConversationEvent) => void,
): { added: number } {
  let fresh: ConversationEvent[] = [];
  if (people !== undefined) addPeople(qc, orgId, id, people);
  qc.setQueryData<EventWindow>(keys.org(orgId).conversation(id).events(), (win) => {
    if (win === undefined || events.length === 0) return win;
    const cur = win.events;
    const last = cur.at(-1)?.seq ?? 0;
    const incoming = [...events].sort((a, b) => a.seq - b.seq);
    // The stream's usual case: everything is newer than the log's end.
    if ((incoming[0] as ConversationEvent).seq > last) {
      fresh = incoming.filter((e, i) => i === 0 || e.seq !== incoming[i - 1]?.seq);
      return { ...win, events: [...cur, ...fresh] };
    }
    // An event older than the window's start is above it: the window stays contiguous.
    const first = cur[0]?.seq ?? 0;
    const seen = new Set(cur.map((e) => e.seq));
    for (const e of incoming) {
      if (seen.has(e.seq) || e.seq < first) continue;
      seen.add(e.seq);
      fresh.push(e);
    }
    if (fresh.length === 0) return win;
    return { ...win, events: [...cur, ...fresh].sort((a, b) => a.seq - b.seq) };
  });
  if (onAdded) fresh.forEach(onAdded);
  return { added: fresh.length };
}

/**
 * Reads what the cached log lacks after its end and merges it ({@link appendEvents}): a resync
 * that never replaces the cache, so an event the stream appends meanwhile survives (the log is
 * never refetched wholesale). Nothing is read while the log is not cached.
 */
export async function catchUpEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
  onAdded?: (event: ConversationEvent) => void,
): Promise<{ added: number }> {
  const cached = qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events());
  if (cached === undefined) return { added: 0 };
  const { events, people } = await listAllEvents(orgId, id, cached.events.at(-1)?.seq ?? 0);
  return appendEvents(qc, orgId, id, events, people, onAdded);
}

/**
 * Reads the page before the cached window's first event and prepends it (history paging spec §3):
 * the kernel extends it back to a turn's start, and its `turnsBefore` replaces the window's.
 * Returns how many events were new. Nothing is read while the log is not cached or already starts
 * at the beginning. Like {@link catchUpEvents} it merges into the one cached window (the stream
 * keeps appending to it meanwhile) instead of being a query of its own.
 */
export async function loadEarlierEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
): Promise<{ added: number }> {
  const key = keys.org(orgId).conversation(id).events();
  const cached = qc.getQueryData<EventWindow>(key);
  const first = cached?.events[0]?.seq;
  if (cached === undefined || first === undefined || first === 1) return { added: 0 };
  const page = await listEventsBefore(orgId, id, first);
  addPeople(qc, orgId, id, page.people);
  let added = 0;
  qc.setQueryData<EventWindow>(key, (win) => {
    if (win === undefined) return win;
    const start = win.events[0]?.seq ?? Number.POSITIVE_INFINITY;
    const older = page.events.filter((e) => e.seq < start);
    added = older.length;
    if (added === 0) return win;
    return {
      events: [...older.sort((a, b) => a.seq - b.seq), ...win.events],
      turnsBefore: page.turnsBefore ?? 0,
    };
  });
  return { added };
}

/**
 * Whether a logged event is a `Platform` call that went through: the agent acted for the person
 * (renamed a conversation, switched a tool off in the org, changed its own profile …). The web
 * cannot tell which reads the call touched, so {@link invalidateAfterPlatformCall} marks them all.
 */
export const isPlatformCallDone = (e: ConversationEvent): boolean =>
  e.type === "tool_result" && e.payload.toolKey === "Platform" && !e.payload.isError;

/**
 * After a `Platform` call: every cached read except event logs (kept current by the stream) is
 * stale. Shown reads refetch at once, the rest on their next mount, as after the person's own
 * write; `mine` reads (fresh forever) would otherwise keep the old value until a reload.
 */
export function invalidateAfterPlatformCall(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ predicate: (q) => !q.queryKey.includes("events") });
}

/**
 * What a reopened stream's catch-up makes stale when it delivered events (spec §6, "Returning to
 * a conversation"): the queue, files, device, sub-agents, the agent tree, usage, background
 * tasks, the row, the tool info and the conversation's extension views. Otherwise they follow
 * their freshness class.
 */
export const CONVERSATION_SIDE_KEYS = (orgId: string, id: string): (readonly unknown[])[] => {
  const c = keys.org(orgId).conversation(id);
  return [
    c.queue(),
    c.files(),
    c.device(),
    c.subagents(),
    c.agentTree(),
    c.usage(),
    c.background(),
    c.row(),
    c.toolInfoAll(),
    // the owner's permissions (a profile change while away); a viewer's has no observer
    c.permissions(),
    keys.org(orgId).uiViews(id),
  ];
};
