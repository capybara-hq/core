import type { FirstMatch, Limits, RecordV1, Session } from "./contract.ts";

export type Manifest = {
  version: 1;
  candidateDigest: string;
  fixtureDigest: string;
  host: string;
  roles: readonly string[];
  layout: "single" | "split";
  window: string;
  roster: readonly { account: string; route: string }[];
  clock: "client-monotonic-ms";
  limits: Limits;
  horizonMs: 60000;
} & (
  | { arm: "first" | "paired"; batch: 5 | 10 | 15 | 20 }
  | {
      arm: "control" | "spread" | "concentrated";
      rate: number;
      durationMs: 360000;
      tickOriginMs: number;
    }
);

export interface Offer extends Session {
  class: "first" | "paired" | "foreground";
  id: string;
  account: string;
  route: string;
  org: "A" | "B";
  turn: 1 | 2;
  marker: string;
  plannedMs: number;
  openMs: number | null;
}
export interface Gate {
  nominalMs: number;
  eligibleMs: number | null;
  blockedMs: number | null;
}

// Each drained burst or six-minute arm has its own window origin and alias namespace.
export function compile(manifest: Manifest): Offer[] {
  const burst = "batch" in manifest;
  const paired = manifest.arm === "paired";
  const count = burst ? manifest.batch : Math.ceil((manifest.rate * manifest.durationMs) / 1000);
  const members = burst ? count : 64;
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count * (paired ? 2 : 1) > 100000 ||
    manifest.roster.length < members ||
    (!burst && manifest.roster.length !== 64) ||
    new Set(manifest.roster.map((m) => m.account)).size !== manifest.roster.length
  ) {
    throw new Error("Invalid offer count or roster");
  }
  const offers: Offer[] = [];
  // The second odd burst gives the extra member to B.
  const offset = burst && manifest.batch === 15 ? 1 : 0;
  for (let i = 0; i < count; i++) {
    const member = manifest.roster[i % members];
    if (!member) throw new Error("Missing member");
    const firstPlanMs = burst ? 0 : Math.floor((i * 1000) / manifest.rate);
    const alias = String(i + 1).padStart(6, "0");
    const conversation = `${manifest.window}/${burst ? manifest.arm : "foreground"}/${alias}`;
    const firstMarker = `AB-${alias}-1`;
    const secondMarker = `AB-${alias}-2`;
    const first: Offer = {
      ...member,
      window: manifest.window,
      conversation,
      org: manifest.layout === "single" || (i + offset) % 2 === 0 ? "A" : "B",
      class: paired ? "paired" : burst ? "first" : "foreground",
      firstPlanMs,
      cutoffMs: firstPlanMs + manifest.horizonMs,
      firstAnswer: firstMarker.padEnd(160, "x"),
      secondAnswer: paired ? secondMarker.padEnd(160, "x") : null,
      id: `${conversation}/1`,
      turn: 1,
      marker: firstMarker,
      plannedMs: firstPlanMs,
      openMs: firstPlanMs - 1000,
    };
    offers.push(first);
    if (paired)
      offers.push({
        ...first,
        id: `${conversation}/2`,
        turn: 2,
        marker: secondMarker,
        plannedMs: firstPlanMs + 2000,
        openMs: null,
      });
  }
  return offers.sort((a, b) => a.plannedMs - b.plannedMs);
}

export function second(firstPlanMs: number, firstVerifiedMs: number | null): Gate {
  const nominalMs = firstPlanMs + 2000;
  if (
    firstVerifiedMs === null ||
    firstVerifiedMs < firstPlanMs ||
    firstVerifiedMs >= firstPlanMs + 60000
  )
    return { nominalMs, eligibleMs: null, blockedMs: null };
  const eligibleMs = Math.max(nominalMs, firstVerifiedMs);
  return { nominalMs, eligibleMs, blockedMs: eligibleMs - nominalMs };
}

function observations(session: Session, records: RecordV1[]) {
  return records
    .filter(
      (r) =>
        r.producer === "client" &&
        r.window === session.window &&
        r.conversation === session.conversation &&
        r.ms >= session.firstPlanMs &&
        r.ms < session.cutoffMs,
    )
    .sort((a, b) => a.seq - b.seq);
}

function ordered(rows: RecordV1[]) {
  return rows.every((r, i) => {
    const prev = rows[i - 1];
    return Number.isSafeInteger(r.seq) && (!prev || (prev.seq < r.seq && prev.ms <= r.ms));
  });
}

// Only explicit client-observed consumption counts. A durable watermark is insufficient.
function match(rows: RecordV1[], turn: 1 | 2, expected: string | null): FirstMatch | null {
  if (expected === null) return null;
  type Run = { userSeq?: number; exact?: boolean; receipt?: number };
  const runs = new Map<string, Run>();
  let acknowledged: number | undefined;
  for (const row of rows) {
    if (row.turn !== turn) continue;
    let candidates: Iterable<Run>;
    if (row.kind === "ack202") {
      acknowledged = row.userSeq;
      candidates = runs.values();
    } else if ("run" in row) {
      const state = runs.get(row.run) ?? {};
      runs.set(row.run, state);
      candidates = [state];
      switch (row.kind) {
        case "consumption":
          state.userSeq = row.userSeq;
          break;
        case "answer":
          state.exact = row.text === expected;
          break;
        case "terminal":
          if (row.success) state.receipt ??= row.ms;
          break;
      }
    } else continue;
    if (acknowledged === undefined) continue;
    for (const state of candidates) {
      if (state.userSeq === acknowledged && state.exact && state.receipt !== undefined)
        return { terminalReceiptMs: state.receipt, firstVerifiedMs: row.ms, verifiedSeq: row.seq };
    }
  }
  return null;
}

export function matchFirst(session: Session, records: RecordV1[]): FirstMatch | null {
  const rows = observations(session, records);
  return ordered(rows) ? match(rows, 1, session.firstAnswer) : null;
}

// Per-session contributions for the paired pass. Turn counts here refer to turn two.
export function assessPair(session: Session, records: RecordV1[], limits: Limits) {
  const rows = observations(session, records);
  const known = ordered(rows);
  const first = known ? match(rows, 1, session.firstAnswer) : null;
  const gate = second(session.firstPlanMs, first?.firstVerifiedMs ?? null);
  const { nominalMs } = gate;
  const eligibleMs =
    gate.eligibleMs !== null && gate.eligibleMs < session.cutoffMs ? gate.eligibleMs : null;
  const admissions = rows.filter((r) => r.turn === 2 && r.kind === "admission");
  const send = admissions[0];
  const early = send && first && send.seq < first.verifiedSeq;
  const errorMs = send && eligibleMs !== null ? send.ms - eligibleMs : null;
  function classify() {
    if (!known) return "unknown";
    if (eligibleMs === null) return send ? "early" : "locked";
    if (!send) return "omitted";
    if (early || send.ms < eligibleMs) return "early";
    return send.ms - eligibleMs > limits.maxLateMs ? "late" : "on-time";
  }
  const status = classify();
  const completion =
    send && status !== "early" && known
      ? match(
          rows.filter((r) => r.seq > send.seq),
          2,
          session.secondAnswer,
        )
      : null;
  return {
    first,
    // Keep uncorrelated frames separate from verified latency samples.
    firstTerminals: rows.filter((r) => r.kind === "terminal" && r.turn === 1),
    nominalMs,
    eligibleMs,
    blockedMs: eligibleMs === null ? null : gate.blockedMs,
    censoredMs: known && eligibleMs === null ? Math.max(0, session.cutoffMs - nominalMs) : null,
    status,
    errorMs,
    plannedSessions: 1,
    eligibleTurns: Number(eligibleMs !== null),
    blockedTurns: Number(eligibleMs !== null && eligibleMs > nominalMs),
    lockedTurns: Number(known && eligibleMs === null),
    dispatches: admissions.length,
    omissions: Number(status === "omitted"),
    successfulPairs: Number(completion !== null && admissions.length === 1),
    nominalToTerminalMs: completion ? completion.terminalReceiptMs - nominalMs : null,
    sendToTerminalMs: completion && send ? completion.terminalReceiptMs - send.ms : null,
  };
}
