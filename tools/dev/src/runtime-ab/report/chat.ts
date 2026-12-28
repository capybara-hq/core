import type { Producer, RecordV1, StreamRecord } from "../contract.ts";
import { assessPair, type Manifest, type Offer } from "../trace.ts";
import { indexRows, type SocketLifetime, type SocketLookup } from "./index-rows.ts";
import { isStreamInput } from "./schema.ts";
import { punctuality } from "./stats.ts";
import {
  assessTurn,
  type ChatContext,
  type ChatItem,
  type ConversationData,
  type PairAssessment,
  type RawGate,
  type TurnCounters,
} from "./turn.ts";
import { invalidLifecycles, readPrefix } from "./wire.ts";

type PairSummary = PairAssessment & {
  conversation: string;
  clientMatches: number;
  successfulPairs: number;
};

interface ChatAccumulator extends TurnCounters {
  opens: (number | null)[];
  reconnects: number[];
  unknownOpens: number;
  items: ChatItem[];
  pairs: PairSummary[];
}

function handleConnectionOpen(
  r: Extract<StreamRecord, { kind: "connection-open" }>,
  first: Offer,
  applied: { ms: number; seq: number } | undefined,
  socket: SocketLookup,
  invalid: Set<string>,
  reconnects: number[],
  previousEnd: number | null,
): { lifetime: SocketLifetime | null; initial: number | null } {
  const lifetime = socket(r.connection, first, "sse");
  if (!lifetime) return { lifetime: null, initial: null };
  // Readiness and replay can share a millisecond. The raw client
  // sequence orders them, while the original cutoff stays exclusive.
  const afterApplication =
    applied && (r.ms > applied.ms || (r.ms === applied.ms && r.seq >= applied.seq));
  if (lifetime.start > r.ms || r.ms >= first.cutoffMs || afterApplication) {
    invalid.add("open-horizon");
  }
  if (r.attempt === 1) {
    return { lifetime, initial: lifetime.start - (first.firstPlanMs - 1000) };
  }
  if (previousEnd !== null) {
    if (lifetime.start < previousEnd) invalid.add("reconnect-order");
    reconnects.push(lifetime.start - previousEnd);
  }
  return { lifetime, initial: null };
}

function checkWireConnections(
  wire: StreamRecord[],
  first: Offer,
  applied: { ms: number; seq: number } | undefined,
  horizon: number,
  socket: SocketLookup,
  invalid: Set<string>,
  reconnects: number[],
): number | null {
  let previousEnd: number | null = null;
  let lifetime: SocketLifetime | null = null;
  let initial: number | null = null;
  for (const r of wire) {
    if (r.kind === "connection-open") {
      const opened = handleConnectionOpen(
        r,
        first,
        applied,
        socket,
        invalid,
        reconnects,
        previousEnd,
      );
      lifetime = opened.lifetime;
      if (opened.initial !== null) initial = opened.initial;
    }
    if (!lifetime || r.ms > lifetime.end) invalid.add("stream-lifetime");
    if (r.kind === "connection-end") {
      previousEnd = r.ms;
      if (r.ms > horizon + 2000 || (lifetime && lifetime.end > Math.min(horizon, r.ms) + 2000)) {
        invalid.add("linger");
      }
      lifetime = null;
    } else if (r.ms >= first.cutoffMs) {
      invalid.add("stream-cutoff");
    }
  }
  if (lifetime) invalid.add("missing-end");
  return initial;
}

function computePair(
  first: Offer,
  input: RecordV1[],
  rawGate: RawGate,
  coverageKnown: boolean,
  prefixLengths: Map<string, number>,
  limits: Manifest["limits"],
): PairAssessment {
  // The reducer renumbers each conversation. Restore the global observation
  // boundary before judging a missing unlock or a missing dispatch.
  const prefix = coverageKnown ? input : input.slice(0, prefixLengths.get(first.conversation) ?? 0);
  const proven =
    prefix.length === input.length
      ? rawGate
      : assessPair(first, readPrefix(first, prefix).state.records, limits);
  if (coverageKnown) return rawGate;
  return {
    ...proven,
    lockedTurns: 0,
    omissions: 0,
    missedDeadline: false,
    censoredMs: null,
    status: proven.admissions.length ? proven.status : "unknown",
    rawGate,
  };
}

function assessConversation(first: Offer, ctx: ChatContext, acc: ChatAccumulator) {
  const { m, byId, conversations, prefixLengths, socket, complete, invalid } = ctx;
  const group = conversations.get(first.conversation) ?? [];
  const input = group.filter(isStreamInput);
  const { state, damaged, origins } = readPrefix(first, input);
  if (damaged) invalid.add("wire");
  const badRuns = invalidLifecycles(state);
  if (badRuns.size) invalid.add("wire-lifecycle");
  const finalTurn = first.secondAnswer ? 2 : 1;
  const terminal = state.records.find((r) => r.turn === finalTurn && r.kind === "terminal");
  const applied =
    terminal?.kind === "terminal" ? state.appliedTerminals.get(terminal.run) : undefined;
  const horizon = Math.min(first.cutoffMs, applied?.ms ?? first.cutoffMs);
  const wire = group.filter((r): r is StreamRecord => "connection" in r);
  const initial = checkWireConnections(
    wire,
    first,
    applied,
    horizon,
    socket,
    invalid,
    acc.reconnects,
  );
  if (initial === null && (!complete("client") || !complete("transport"))) acc.unknownOpens++;
  else acc.opens.push(initial);
  const rawGate = assessPair(first, state.records, m.limits);
  const coverageKnown = complete("client") && !damaged;
  const pair = computePair(first, input, rawGate, coverageKnown, prefixLengths, m.limits);
  const startIndex = acc.items.length;
  if (
    first.secondAnswer &&
    (pair.orderInvalid || pair.premature || pair.duplicates || pair.expired || pair.missedDeadline)
  ) {
    invalid.add("paired-admission");
  }
  const conv: ConversationData = {
    first,
    group,
    state,
    damaged,
    origins,
    badRuns,
    initial,
    coverageKnown,
    pair,
  };
  let lastSeq = 0;
  for (const o of [first, byId.get(`${first.conversation}/2`)]) {
    if (!o) continue;
    const { item, nextLastSeq } = assessTurn(o, conv, ctx, acc, lastSeq);
    acc.items.push(item);
    lastSeq = nextLastSeq;
  }
  if (first.secondAnswer) {
    const successfulPairs = Number(
      pair.successfulPairs === 1 &&
        acc.items[startIndex]?.useful === true &&
        acc.items[startIndex + 1]?.useful === true,
    );
    acc.pairs.push({
      conversation: first.conversation,
      ...pair,
      clientMatches: pair.successfulPairs,
      successfulPairs,
    });
  }
}

export function chat(
  m: Manifest,
  offers: Offer[],
  rows: RecordV1[],
  complete: (p: Producer) => boolean,
  clientPrefix: number,
  invalid: Set<string>,
  stops: Set<string>,
) {
  const { conversations, prefixLengths, socket, used, sockets, observed, undisputed } = indexRows(
    rows,
    offers,
    invalid,
    clientPrefix,
  );
  const acc: ChatAccumulator = {
    runs: new Set<string>(),
    opens: [],
    sends: [],
    reconnects: [],
    unknownSends: 0,
    unknownOpens: 0,
    rejectedSends: 0,
    items: [],
    pairs: [],
  };
  const ctx: ChatContext = {
    m,
    byId: new Map(offers.map((o) => [o.id, o])),
    conversations,
    prefixLengths,
    socket,
    undisputed,
    complete,
    invalid,
    stops,
  };
  for (const first of offers) {
    if (first.turn !== 1) continue;
    assessConversation(first, ctx, acc);
  }
  if (used.size !== sockets.size) invalid.add("unbound-socket");
  const open = punctuality(acc.opens, acc.unknownOpens);
  const send = punctuality(acc.sends, acc.unknownSends, acc.rejectedSends);
  if (!open.valid) invalid.add("open");
  if (!send.valid) invalid.add("send");
  acc.items.sort((a, b) => a.plannedMs - b.plannedMs);
  return {
    items: acc.items,
    pairs: acc.pairs,
    open,
    send,
    reconnects: acc.reconnects,
    runs: acc.runs,
    observed,
  };
}
