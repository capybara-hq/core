import type { ClientRecord, FirstMatch, Limits, RecordV1, Session } from "./contract.ts";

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

function offerClass(paired: boolean, burst: boolean): Offer["class"] {
  if (paired) return "paired";
  if (burst) return "first";
  return "foreground";
}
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
      class: offerClass(paired, burst),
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
  const rows = records
    .filter(
      (r): r is ClientRecord =>
        r.producer === "client" &&
        r.window === session.window &&
        r.conversation === session.conversation,
    )
    .sort((a, b) => a.seq - b.seq);
  // Neither side of a sequence tie has a proven position. Preserve earlier facts.
  const bad = rows.findIndex((r, i) => {
    const prev = rows[i - 1];
    return !Number.isSafeInteger(r.seq) || rows[i + 1]?.seq === r.seq || (prev && prev.ms > r.ms);
  });
  const prefix = bad < 0 ? rows : rows.slice(0, bad);
  const evidence = prefix.filter((r) => r.ms >= session.firstPlanMs);
  const firstCorrelation = match(evidence, 1, session.firstAnswer);
  const first =
    firstCorrelation && firstCorrelation.firstVerifiedMs < session.cutoffMs
      ? firstCorrelation
      : null;
  return { rows, prefix, evidence, first, firstCorrelation, orderInvalid: bad >= 0 };
}

type MatchRun = { userSeq?: number; exact?: boolean; receipt?: number };

function applyRunRow(
  runs: Map<string, MatchRun>,
  row: Extract<ClientRecord, { run: string }>,
  expected: string,
): MatchRun {
  const state = runs.get(row.run) ?? {};
  runs.set(row.run, state);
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
  return state;
}

// Only explicit client-observed consumption counts. A durable watermark is insufficient.
function match(rows: ClientRecord[], turn: 1 | 2, expected: string | null): FirstMatch | null {
  if (expected === null) return null;
  const runs = new Map<string, MatchRun>();
  let acknowledged: number | undefined;
  for (const row of rows) {
    if (row.turn !== turn) continue;
    let candidates: Iterable<MatchRun>;
    if (row.kind === "ack202") {
      acknowledged = row.userSeq;
      candidates = runs.values();
    } else if ("run" in row) {
      candidates = [applyRunRow(runs, row, expected)];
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
  return observations(session, records).first;
}

type AdmissionStatus = "expired" | "early" | "unknown" | "late" | "on-time";

function classifyAdmissionRow(
  row: ClientRecord,
  ctx: {
    cutoffMs: number;
    nominalMs: number;
    lastKnown: ClientRecord | undefined;
    first: FirstMatch | null;
    eligibleMs: number | null;
    maxLateMs: number;
  },
): AdmissionStatus {
  if (row.ms >= ctx.cutoffMs) return "expired";
  if (row.ms < ctx.nominalMs) return "early";
  if (!ctx.lastKnown || row.seq > ctx.lastKnown.seq) return "unknown";
  if (
    !ctx.first ||
    ctx.eligibleMs === null ||
    row.seq < ctx.first.verifiedSeq ||
    row.ms < ctx.eligibleMs
  ) {
    return "early";
  }
  return row.ms - ctx.eligibleMs > ctx.maxLateMs ? "late" : "on-time";
}

function classifyPairStatus(
  send: { status: AdmissionStatus } | undefined,
  orderInvalid: boolean,
  firstAttempt: { status: AdmissionStatus } | undefined,
  eligibleMs: number | null,
) {
  if (send) return send.status;
  if (orderInvalid) return "unknown";
  if (firstAttempt) return firstAttempt.status;
  return eligibleMs === null ? "locked" : "omitted";
}

// Per-session contributions for the paired pass. Turn counts here refer to turn two.
export function assessPair(session: Session, records: RecordV1[], limits: Limits) {
  const { rows, prefix, evidence, first, firstCorrelation, orderInvalid } = observations(
    session,
    records,
  );
  const gate = second(session.firstPlanMs, first?.firstVerifiedMs ?? null);
  const { nominalMs } = gate;
  const eligibleMs =
    gate.eligibleMs !== null && gate.eligibleMs < session.cutoffMs ? gate.eligibleMs : null;
  const admissions = rows.filter((r) => r.turn === 2 && r.kind === "admission");
  const admissionCtx = {
    cutoffMs: session.cutoffMs,
    nominalMs,
    lastKnown: prefix.at(-1),
    first,
    eligibleMs,
    maxLateMs: limits.maxLateMs,
  };
  const attempts = admissions.map((row) => ({
    ...row,
    status: classifyAdmissionRow(row, admissionCtx),
  }));
  const send = attempts.find((r) => r.status === "on-time" || r.status === "late");
  const missedDeadline = eligibleMs !== null && !send && !orderInvalid;
  const status = classifyPairStatus(send, orderInvalid, attempts[0], eligibleMs);
  // Preserve a signed early violation for diagnostics. Only send contributes a timing sample.
  const timed =
    send ??
    (status === "early"
      ? attempts.find((r) => r.status === "early" && r.ms >= session.firstPlanMs)
      : undefined);
  const errorMs = timed && eligibleMs !== null ? timed.ms - eligibleMs : null;
  const completion = send
    ? match(
        evidence.filter((r) => r.seq > send.seq),
        2,
        session.secondAnswer,
      )
    : null;
  const lateVerification = completion !== null && completion.firstVerifiedMs >= session.cutoffMs;
  const locked = !orderInvalid && eligibleMs === null;
  return {
    orderInvalid,
    first,
    firstCorrelation,
    completion,
    lateVerification,
    firstTerminals: rows.filter((r) => r.kind === "terminal" && r.turn === 1),
    secondTerminals: rows.filter((r) => r.kind === "terminal" && r.turn === 2),
    nominalMs,
    eligibleMs,
    blockedMs: eligibleMs === null ? null : gate.blockedMs,
    censoredMs: locked ? Math.max(0, session.cutoffMs - nominalMs) : null,
    status,
    errorMs,
    timingSampleMs: send ? errorMs : null,
    plannedSessions: 1,
    eligibleTurns: Number(eligibleMs !== null),
    blockedTurns: Number(eligibleMs !== null && eligibleMs > nominalMs),
    lockedTurns: Number(locked),
    admissions: attempts,
    dispatches: admissions.length,
    premature: attempts.filter((r) => r.status === "early").length,
    expired: attempts.filter((r) => r.status === "expired").length,
    duplicates: Math.max(0, attempts.length - 1),
    missedDeadline,
    omissions: Number(status === "omitted"),
    successfulPairs: Number(completion !== null && !lateVerification && admissions.length === 1),
    nominalToTerminalMs: completion ? completion.terminalReceiptMs - nominalMs : null,
    sendToTerminalMs: completion && send ? completion.terminalReceiptMs - send.ms : null,
  };
}
