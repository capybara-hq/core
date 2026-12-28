import { transportEvidence } from "../budget.ts";
import type { Binding, RecordV1, TransportRecord } from "../contract.ts";
import type { Offer } from "../trace.ts";
import { isStreamInput } from "./schema.ts";

export interface SocketLifetime {
  start: number;
  end: number;
  disputed: boolean;
}

export type SocketLookup = (key: string, o: Offer, pool: string) => SocketLifetime | null;

interface RowIndexState {
  conversations: Map<string, RecordV1[]>;
  prefixLengths: Map<string, number>;
  ids: Map<string, Offer>;
  runs: Set<string>;
  jobs: Set<string>;
  disputedRuns: Set<string>;
  disputedJobs: Set<string>;
  invalid: Set<string>;
  clientPrefix: number;
}

function validateBindingRow(r: RecordV1 & Binding, state: RowIndexState): boolean {
  const o = state.ids.get(r.id);
  if (!o || o.account !== r.account || o.org !== r.org || o.conversation !== r.conversation) {
    state.invalid.add("binding");
    return false;
  }
  if (r.kind === "result") {
    if (state.runs.has(r.run)) state.disputedRuns.add(r.run);
    if (state.jobs.has(r.job)) state.disputedJobs.add(r.job);
    state.runs.add(r.run);
    state.jobs.add(r.job);
  }
  return true;
}

function indexConversationRow(r: RecordV1, index: number, state: RowIndexState) {
  if (r.kind === "footer" || !("conversation" in r)) return;
  const bucket = state.conversations.get(r.conversation);
  if (!bucket) state.invalid.add("conversation");
  if ("turn" in r && !state.ids.has(`${r.conversation}/${r.turn}`)) state.invalid.add("turn");
  if ("id" in r && !validateBindingRow(r, state)) return;
  if (index < state.clientPrefix && isStreamInput(r)) {
    state.prefixLengths.set(r.conversation, (state.prefixLengths.get(r.conversation) ?? 0) + 1);
  }
  bucket?.push(r);
}

function createSocketLookup(
  sockets: Map<string, { start: TransportRecord; close: TransportRecord | null }>,
  disputed: Set<string>,
  used: Set<string>,
  invalid: Set<string>,
): SocketLookup {
  return (key, o, pool) => {
    const { start, close } = sockets.get(key) ?? {};
    if (
      start?.kind !== "acquire" ||
      start.account !== o.account ||
      start.replica !== o.route ||
      start.pool !== pool ||
      used.has(key)
    ) {
      invalid.add("socket");
      return null;
    }
    used.add(key);
    if (!close) invalid.add("unreleased");
    return { start: start.ms, end: close?.ms ?? Infinity, disputed: disputed.has(key) };
  };
}

export function indexRows(
  rows: RecordV1[],
  offers: Offer[],
  invalid: Set<string>,
  clientPrefix: number,
) {
  // Physical membership is fixed at ingestion. A later duplicate sequence
  // must never move a row across the first coverage defect.
  const state: RowIndexState = {
    conversations: new Map(offers.map((o) => [o.conversation, [] as RecordV1[]])),
    prefixLengths: new Map<string, number>(),
    ids: new Map(offers.map((o) => [o.id, o])),
    runs: new Set<string>(),
    jobs: new Set<string>(),
    disputedRuns: new Set<string>(),
    disputedJobs: new Set<string>(),
    invalid,
    clientPrefix,
  };
  const transport = transportEvidence(rows);
  if (transport.error) invalid.add("transport");
  const sockets = new Map(
    Array.from(transport.lifetimes, ([start, close]) => [start.socket, { start, close }] as const),
  );
  const used = new Set<string>();

  for (const [index, r] of rows.entries()) {
    if (r.kind === "footer") continue;
    indexConversationRow(r, index, state);
  }

  const socket = createSocketLookup(sockets, transport.disputed, used, invalid);
  if (state.disputedRuns.size || state.disputedJobs.size) invalid.add("identity");
  const undisputed = (r: Binding) =>
    !state.disputedRuns.has(r.run) && !state.disputedJobs.has(r.job);
  return {
    conversations: state.conversations,
    prefixLengths: state.prefixLengths,
    socket,
    used,
    sockets,
    undisputed,
    observed: transport.peak,
  };
}
