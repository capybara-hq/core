import type { Limits, RecordV1, TransportRecord } from "./contract.ts";
import { type Offer, second } from "./trace.ts";

interface Edge {
  ms: number;
  delta: number;
  account: string;
  replica: string;
}
export interface Occupancy {
  global: number;
  perAccount: number;
  perAccountReplica: number;
}
export interface Peak {
  sse: Occupancy;
  post: Occupancy | { global: number };
  sseShortfall?: number;
  logical?: Occupancy;
  overlap?: Occupancy;
}

function sweep(edges: Edge[]): Occupancy {
  const peak = { global: 0, perAccount: 0, perAccountReplica: 0 };
  const accounts = new Map<string, number>();
  const routes = new Map<string, number>();
  let total = 0;
  for (const { delta, account, replica } of edges.sort(
    (a, b) => a.ms - b.ms || a.delta - b.delta,
  )) {
    total += delta;
    const key = JSON.stringify([account, replica]);
    const member = (accounts.get(account) ?? 0) + delta;
    const routed = (routes.get(key) ?? 0) + delta;
    accounts.set(account, member);
    routes.set(key, routed);
    peak.global = Math.max(peak.global, total);
    peak.perAccount = Math.max(peak.perAccount, member);
    peak.perAccountReplica = Math.max(peak.perAccountReplica, routed);
  }
  return peak;
}

function checkedLimit(ms: number | undefined): number {
  if (ms === undefined || !Number.isSafeInteger(ms) || ms < 0)
    throw new Error("Invalid or missing transport limit");
  return ms;
}

// The POST reservation is fixed. Its observed occupancy depends on actual releases.
export function budget(offers: Offer[], limits: Limits): Peak {
  const jitter = checkedLimit(limits.maxLateMs);
  const linger = checkedLimit(limits.streamLingerMs);
  const logical: Edge[] = [];
  const expanded: Edge[] = [];
  for (const { account, route: replica, openMs, cutoffMs } of offers) {
    if (openMs === null) continue;
    const owner = { account, replica };
    logical.push({ ...owner, ms: openMs, delta: 1 }, { ...owner, ms: cutoffMs, delta: -1 });
    expanded.push(
      { ...owner, ms: openMs - jitter, delta: 2 },
      { ...owner, ms: cutoffMs + jitter + linger, delta: -2 },
    );
  }
  const raw = sweep(logical);
  const sse = sweep(expanded);
  return {
    logical: raw,
    overlap: {
      global: 2 * raw.global,
      perAccount: 2 * raw.perAccount,
      perAccountReplica: 2 * raw.perAccountReplica,
    },
    sse,
    sseShortfall: Math.max(0, sse.global - checkedLimit(limits.sseSlots)),
    post: { global: checkedLimit(limits.postSlots) },
  };
}

interface TransportTracker {
  lifetimes: Map<TransportRecord, TransportRecord | null>;
  disputed: Set<string>;
  edges: { post: Edge[]; sse: Edge[] };
  sockets: Map<string, TransportRecord>;
  seen: Set<string>;
  ambiguous: Set<string>;
  error: string | null;
}

function advanceConcurrentAcquires(
  ordered: TransportRecord[],
  start: number,
  row: TransportRecord,
  concurrent: Set<string>,
): number {
  concurrent.clear();
  let next = start;
  for (; next < ordered.length; next++) {
    const peer = ordered[next];
    if (!peer || peer.seq !== row.seq || peer.ms !== row.ms) break;
    if (peer.kind === "acquire") concurrent.add(JSON.stringify([peer.window, peer.socket]));
  }
  return next;
}

function applyTransportRow(
  row: TransportRecord,
  concurrent: Set<string>,
  t: TransportTracker,
): void {
  const key = JSON.stringify([row.window, row.socket]);
  if (row.kind === "close" && concurrent.has(key)) {
    t.ambiguous.add(key);
    t.disputed.add(row.socket);
    t.error ??= "Ambiguous socket order";
    return;
  }
  if (row.kind === "acquire") {
    if (t.seen.has(key)) {
      // A second acquisition before release makes subsequent closes
      // ambiguous. Reuse after a bound close cannot undo that evidence.
      if (t.sockets.has(key)) t.ambiguous.add(key);
      t.error ??= "Duplicate socket";
      t.disputed.add(row.socket);
      return;
    }
    t.lifetimes.set(row, null);
    t.seen.add(key);
    t.sockets.set(key, row);
    return;
  }
  const start = t.sockets.get(key);
  if (
    !start ||
    row.ms < start.ms ||
    row.pool !== start.pool ||
    row.account !== start.account ||
    row.replica !== start.replica
  ) {
    t.error ??= "Unmatched socket event";
    t.disputed.add(row.socket);
    return;
  }
  if (row.kind === "close" && !t.ambiguous.has(key)) {
    t.lifetimes.set(start, row);
    t.sockets.delete(key);
    if (start.ms !== row.ms) t.edges[row.pool].push({ ...start, delta: 1 }, { ...row, delta: -1 });
  }
}

// Rejected events cannot release a reservation or witness its lifetime.
export function transportEvidence(records: RecordV1[]) {
  const tracker: TransportTracker = {
    lifetimes: new Map(),
    disputed: new Set(),
    edges: { post: [], sse: [] },
    sockets: new Map(),
    seen: new Set(),
    ambiguous: new Set(),
    error: null,
  };
  const ordered = records
    .filter((r): r is TransportRecord => r.producer === "transport" && r.kind !== "footer")
    .sort((a, b) => a.seq - b.seq || a.ms - b.ms);
  // Inspect acquisitions at the same producer position before attributing
  // any close. File order cannot distinguish release from socket reuse.
  const concurrent = new Set<string>();
  let next = 0;
  for (const [index, row] of ordered.entries()) {
    if (index === next) next = advanceConcurrentAcquires(ordered, next, row, concurrent);
    applyTransportRow(row, concurrent, tracker);
  }
  for (const start of tracker.sockets.values()) {
    tracker.edges[start.pool].push({ ...start, delta: 1 });
  }
  return {
    peak: { sse: sweep(tracker.edges.sse), post: sweep(tracker.edges.post) },
    lifetimes: tracker.lifetimes,
    disputed: tracker.disputed,
    error: tracker.error,
  };
}
export function observedPeak(records: RecordV1[]): Peak {
  const evidence = transportEvidence(records);
  if (evidence.error) throw new Error(evidence.error);
  return evidence.peak;
}

export interface Intent {
  id: string;
  kind: "open" | "reconnect" | "post";
  dueMs: number;
  cutoffMs: number;
  enqueuedMs?: number;
  admittedMs?: number;
  closedMs?: number;
  closeRequestedMs?: number;
  cancellationAckMs?: number;
  releaseOverrun?: boolean;
  expired?: boolean;
  starved?: boolean;
  late?: boolean;
  serverDelayed?: boolean;
  superseded?: boolean;
}
export interface State {
  limits: Limits;
  work: Intent[];
  stoppedMs?: number;
}
// A true result confirms immediate usable transport. A queued reservation returns false.
export type Sink = Record<Intent["kind"], (intent: Intent, ms: number) => boolean>;

export function schedule(
  offers: Offer[],
  verified: ReadonlyMap<string, number> = new Map(),
): Intent[] {
  const work: Intent[] = [];
  for (const offer of offers) {
    const { conversation, id, cutoffMs, openMs } = offer;
    if (openMs !== null) work.push({ id: conversation, kind: "open", dueMs: openMs, cutoffMs });
    const dueMs =
      offer.turn === 1
        ? offer.plannedMs
        : second(offer.firstPlanMs, verified.get(conversation) ?? null).eligibleMs;
    if (dueMs !== null && dueMs < cutoffMs) work.push({ id, kind: "post", dueMs, cutoffMs });
  }
  return work.sort((a, b) => a.dueMs - b.dueMs);
}

export function reconnect(state: State, original: Intent, ms: number): void {
  if (
    original.kind !== "open" ||
    original.admittedMs === undefined ||
    ms < original.admittedMs ||
    ms >= original.cutoffMs ||
    state.work.some((i) => i.kind === "reconnect" && i.id === original.id)
  )
    throw new Error("Invalid reconnect");
  state.work.push({ id: original.id, kind: "reconnect", dueMs: ms, cutoffMs: original.cutoffMs });
}

// Call on the final applied terminal (turn two for a pair). Physical close is independent.
export function finishStream(state: State, conversation: string, ms: number): void {
  for (const i of state.work) {
    if (i.kind !== "post" && i.id === conversation) i.cutoffMs = Math.min(i.cutoffMs, ms);
  }
}

function accountAdmittedWork(
  nowMs: number,
  state: State,
  cancel: number,
  grace: number,
  free: { post: number; sse: number },
): void {
  for (const i of state.work) {
    if (i.admittedMs === undefined) continue;
    const end = Math.min(nowMs, i.closedMs ?? Infinity);
    const deadline = i.kind === "post" ? i.admittedMs + cancel : i.cutoffMs;
    if (end >= deadline && (i.closedMs ?? Infinity) > deadline) i.closeRequestedMs ??= deadline;
    if (i.kind === "post" && end > deadline + grace) {
      i.releaseOverrun = true;
      state.stoppedMs ??= nowMs;
    }
    if ((i.closedMs ?? Infinity) > nowMs) free[i.kind === "post" ? "post" : "sse"]--;
  }
}

// The virtual clock advances at arrivals, releases, cancellation deadlines and cutoffs.
export function dispatchDue(nowMs: number, state: State, sink: Sink): void {
  const { limits, work } = state;
  const maxLate = checkedLimit(limits.maxLateMs);
  const cancel = checkedLimit(limits.postCancelMs);
  const grace = checkedLimit(limits.postReleaseGraceMs);
  const free = { post: checkedLimit(limits.postSlots), sse: checkedLimit(limits.sseSlots) };
  accountAdmittedWork(nowMs, state, cancel, grace, free);
  for (const i of work) {
    if (i.admittedMs !== undefined || i.dueMs > nowMs) continue;
    if (nowMs >= i.cutoffMs) {
      i.expired = true;
      continue;
    }
    if (state.stoppedMs !== undefined) continue;
    i.enqueuedMs ??= nowMs;
    const pool = i.kind === "post" ? "post" : "sse";
    if (free[pool] <= 0 || !sink[i.kind](i, nowMs)) {
      i.starved = true;
      continue;
    }
    free[pool]--;
    i.admittedMs = nowMs;
    i.late = nowMs - i.dueMs > (pool === "post" ? maxLate : 0);
  }
}

export function outcomes(work: Intent[]) {
  const posts = work.filter((i) => i.kind === "post");
  return {
    omissions: posts.filter((i) => i.expired).length,
    latePosts: posts.filter((i) => i.late).length,
    lateOpens: work.filter((i) => i.kind === "open" && i.late).length,
    pendingSse: work.filter(
      (i) =>
        i.kind !== "post" && i.enqueuedMs !== undefined && i.admittedMs === undefined && !i.expired,
    ).length,
    starvation: work.filter((i) => i.starved).length,
    serverDelays: work.filter((i) => i.serverDelayed).length,
    supersessions: work.filter((i) => i.superseded).length,
    overruns: posts.filter((i) => i.releaseOverrun).length,
    outstanding: work.filter((i) => i.admittedMs === undefined && !i.expired).map((i) => i.id),
  };
}
