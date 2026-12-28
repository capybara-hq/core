import type { Binding, Producer, RecordV1 } from "../contract.ts";
import type { reconcileStream } from "../stream.ts";
import type { assessPair, Manifest, Offer } from "../trace.ts";
import type { SocketLifetime, SocketLookup } from "./index-rows.ts";
import { type Kind, same } from "./schema.ts";
import type { FrameOrigin } from "./wire.ts";

export type ReconciledState = ReturnType<typeof reconcileStream>;
export type RawGate = ReturnType<typeof assessPair>;
export type PairAssessment = RawGate & { rawGate?: RawGate };

export interface ChatContext {
  m: Manifest;
  byId: Map<string, Offer>;
  conversations: Map<string, RecordV1[]>;
  prefixLengths: Map<string, number>;
  socket: SocketLookup;
  undisputed: (r: Binding) => boolean;
  complete: (p: Producer) => boolean;
  invalid: Set<string>;
  stops: Set<string>;
}

export interface ConversationData {
  first: Offer;
  group: RecordV1[];
  state: ReconciledState;
  damaged: boolean;
  origins: FrameOrigin[];
  badRuns: Set<string>;
  initial: number | null;
  coverageKnown: boolean;
  pair: PairAssessment;
}

export interface TurnCounters {
  runs: Set<string>;
  sends: (number | null)[];
  unknownSends: number;
  rejectedSends: number;
}

function recordTurnTiming(
  o: Offer,
  a: Kind<"admission"> | undefined,
  pair: RawGate,
  completeClient: boolean,
  coverageKnown: boolean,
  acc: TurnCounters,
) {
  if (o.turn === 1) {
    if (!a && !completeClient) acc.unknownSends++;
    else acc.sends.push(a ? a.ms - o.plannedMs : null);
    return;
  }
  if (pair.eligibleMs === null) return;
  if (pair.timingSampleMs === null && pair.admissions.length) acc.rejectedSends++;
  else if (pair.timingSampleMs === null && !coverageKnown) acc.unknownSends++;
  else acc.sends.push(pair.timingSampleMs);
}

function findClientRun(
  a: Kind<"admission"> | undefined,
  ack: Kind<"ack202"> | undefined,
  admissionsCount: number,
  acksCount: number,
  frames: FrameOrigin[],
  consumed: ReconciledState["records"],
): string | null {
  // An acknowledged contiguous consumption identifies the run even when
  // backend reconciliation is unavailable. An isolated delta cannot.
  const clientRuns = new Set<string>();
  if (
    a &&
    ack &&
    admissionsCount === 1 &&
    acksCount === 1 &&
    ack.seq > a.seq &&
    frames.some((f) => f.userSeq === ack.userSeq)
  ) {
    for (const c of consumed) {
      if (
        c.kind === "consumption" &&
        c.userSeq === ack.userSeq &&
        frames.some((f) => f.run === c.run && f.type === "model_call")
      ) {
        clientRuns.add(c.run);
      }
    }
  }
  return clientRuns.size === 1 ? ([...clientRuns][0] ?? null) : null;
}

function isScriptInvalid(
  scripts: Kind<"script">[],
  script: Kind<"script"> | undefined,
  result: Kind<"result"> | undefined,
  o: Offer,
  fixtureDigest: string,
  frames: FrameOrigin[],
  admissionMs: number | undefined,
): boolean {
  if (scripts.length > 1) return true;
  if (result?.outcome === "success" && !script) return true;
  if (!script) return false;
  if (
    !result ||
    !same(script, result) ||
    script.marker !== o.marker ||
    script.digest !== fixtureDigest ||
    script.chunks !== 40 ||
    script.initialMs !== 0 ||
    script.gapMs !== 50 ||
    script.ms > result.ms ||
    script.ms < (admissionMs ?? 0)
  ) {
    return true;
  }
  return frames.some(
    (f) =>
      f.run === script.run &&
      (f.type === "assistant_message" || f.type === "run_finished") &&
      f.ms < script.ms,
  );
}

function isCancelInvalid(
  cancel: RecordV1 | undefined,
  confirmation: RecordV1 | undefined,
  cancels: RecordV1[],
  a: Kind<"admission"> | undefined,
  timedOut: boolean,
): boolean {
  if (!cancel) return false;
  return (
    !a ||
    !timedOut ||
    cancel.kind !== "cancel" ||
    cancel.ms !== a.ms + 15000 ||
    cancels.length > 2 ||
    cancels.some((r) => !("socket" in r) || r.socket !== a.socket) ||
    (confirmation !== undefined && confirmation.kind !== "cancel-ack")
  );
}

function assessPostAndCancel(
  turn: RecordV1[],
  a: Kind<"admission"> | undefined,
  ack: Kind<"ack202"> | undefined,
  o: Offer,
  result: Kind<"result"> | undefined,
  life: SocketLifetime | null,
  complete: (p: Producer) => boolean,
  invalid: Set<string>,
  stops: Set<string>,
) {
  const admitted = !!a && life?.start === a.ms;
  const observedThrough = (ms: number) =>
    !!life &&
    life.end >= ms &&
    (Number.isFinite(life.end) || (!life.disputed && complete("transport")));
  const cancels = turn.filter((r) => r.kind === "cancel" || r.kind === "cancel-ack");
  const [cancel, confirmation] = cancels;
  const hasMatchingCancel =
    cancel?.kind === "cancel" &&
    a !== undefined &&
    cancel.socket === a.socket &&
    cancel.ms === a.ms + 15000 &&
    life !== null &&
    life.end >= cancel.ms;
  const observedTimeout =
    a !== undefined && (!!ack || complete("client")) && observedThrough(a.ms + 15000);
  const timedOut =
    !!a &&
    admitted &&
    result?.outcome !== "refused" &&
    (!ack || ack.ms > a.ms + 15000) &&
    (hasMatchingCancel || observedTimeout);
  const earlyLoss =
    !!a &&
    admitted &&
    !ack &&
    complete("client") &&
    life !== null &&
    life.end < a.ms + 15000 &&
    result?.outcome !== "refused";
  if (isCancelInvalid(cancel, confirmation, cancels, a, timedOut)) invalid.add("cancel");
  if (a) {
    if (!life || life.start !== a.ms || a.ms >= o.cutoffMs || (ack && life.end < ack.ms)) {
      invalid.add("post-lifetime");
    }
    if (
      life &&
      ((timedOut && life.end > a.ms + 15000 && !cancel) ||
        (confirmation?.ms ?? cancel?.ms ?? life.start) > life.end)
    ) {
      invalid.add("cancel");
    }
    if (timedOut && observedThrough(a.ms + 17001)) {
      invalid.add("release");
      stops.add("release");
    }
  }
  return { admitted, timedOut, earlyLoss, cancel, confirmation };
}

function validateWireFacts(
  frames: FrameOrigin[],
  records: ReconciledState["records"],
  o: Offer,
  a: Kind<"admission"> | undefined,
  result: Kind<"result"> | undefined,
  invalid: Set<string>,
) {
  const unbound = frames.some((f) => f.run !== null && f.run !== result?.run);
  if (unbound) invalid.add("wire-binding");
  const facts = records.filter((r) => r.turn === o.turn && "run" in r);
  const hasBadFact = facts.some(
    (r) =>
      "run" in r &&
      (!a ||
        r.ms < a.ms ||
        r.run !== result?.run ||
        (r.kind === "consumption" && r.userSeq !== result.userSeq)),
  );
  if (hasBadFact) invalid.add("wire-binding");
  if (
    result &&
    facts.some((r) => r.kind === "terminal" && r.success !== (result.outcome === "success"))
  ) {
    invalid.add("terminal-conflict");
  }
  return { unbound, facts };
}

function computeTurnErrorMs(
  turn: number,
  admissionMs: number | undefined,
  plannedMs: number,
  timingSampleMs: number | null,
): number | null {
  if (turn !== 1) return timingSampleMs;
  return admissionMs !== undefined ? admissionMs - plannedMs : null;
}

function computeUseful(witnessed: boolean, success: boolean): boolean | null {
  if (witnessed) return false;
  return success ? true : null;
}

function collectTurnBackendEvidence(
  group: RecordV1[],
  o: Offer,
  a: Kind<"admission"> | undefined,
  ack: Kind<"ack202"> | undefined,
  frames: FrameOrigin[],
  consumed: ReconciledState["records"],
  expected: string | null,
  ctx: ChatContext,
  acc: TurnCounters,
) {
  const { m, undisputed, invalid, stops } = ctx;
  const rawResults = group.filter((r): r is Kind<"result"> => r.kind === "result" && r.id === o.id);
  const results = rawResults.filter(
    (r) =>
      undisputed(r) &&
      !consumed.some(
        (c) => c.kind === "consumption" && c.userSeq === r.userSeq && c.run !== r.run,
      ) &&
      (!ack || ack.userSeq === r.userSeq) &&
      (!a || r.ms >= a.ms) &&
      !frames.some((f) => f.userSeq !== null && f.userSeq !== r.userSeq),
  );
  if (results.length !== rawResults.length) invalid.add("result-binding");
  for (const bound of results) acc.runs.add(bound.run);
  const result = results[0];
  const scripts = group.filter((r): r is Kind<"script"> => r.kind === "script" && r.id === o.id);
  const script = scripts[0];
  const rawSpans = group.filter((r): r is Kind<"span"> => r.kind === "span" && r.id === o.id);
  if (results.length > 1) stops.add("duplicate");
  if (result?.outcome === "refused" && ack) invalid.add("refused-ack");
  if (result?.outcome === "success" && result.answer === null) stops.add("integrity");
  if (
    (!a && (result || script || rawSpans.length)) ||
    (a && !result) ||
    results.length > 1 ||
    (ack && ack.userSeq !== result?.userSeq)
  ) {
    invalid.add("result");
  }
  if (result && a && result.ms < a.ms) invalid.add("result-time");
  const scriptInvalid = isScriptInvalid(scripts, script, result, o, m.fixtureDigest, frames, a?.ms);
  if (scriptInvalid) invalid.add("script");
  const spans = rawSpans.filter(
    (span) =>
      result && same(span, result, true) && span.ms >= span.startMs && span.startMs >= (a?.ms ?? 0),
  );
  if (spans.length !== rawSpans.length) invalid.add("span");
  if (results.some((r) => r.answer !== null && r.answer !== expected)) stops.add("integrity");
  return { results, result, script, scriptInvalid, spans };
}

function evaluateTurnOutcome(params: {
  o: Offer;
  a: Kind<"admission"> | undefined;
  admissionsCount: number;
  acksCount: number;
  pair: RawGate;
  admitted: boolean;
  timedOut: boolean;
  earlyLoss: boolean;
  damaged: boolean;
  unbound: boolean;
  badRuns: Set<string>;
  frames: FrameOrigin[];
  facts: ReconciledState["records"];
  results: Kind<"result">[];
  result: Kind<"result"> | undefined;
  scriptInvalid: boolean;
  clientRun: string | null;
  expected: string | null;
  complete: (p: Producer) => boolean;
  stops: Set<string>;
}) {
  const {
    o,
    a,
    admissionsCount,
    acksCount,
    pair,
    admitted,
    timedOut,
    earlyLoss,
    damaged,
    unbound,
    badRuns,
    frames,
    facts,
    results,
    result,
    scriptInvalid,
    clientRun,
    expected,
    complete,
    stops,
  } = params;
  const answers = facts.filter((r) => r.kind === "answer");
  const wrongAnswer = answers.some((r) => r.run === clientRun && r.text !== expected);
  if (wrongAnswer) stops.add("integrity");
  const match = o.turn === 1 ? pair.firstCorrelation : pair.completion;
  const receipt = match?.terminalReceiptMs ?? facts.find((r) => r.kind === "terminal")?.ms ?? null;
  // Absence requires its own intact observer. Positive evidence can
  // survive a gap elsewhere, but cannot borrow a disputed identity.
  const validDispatch =
    o.turn === 1
      ? a !== undefined && a.ms >= o.plannedMs && a.ms < o.cutoffMs
      : pair.timingSampleMs !== null;
  const clientKnown =
    validDispatch &&
    admitted &&
    complete("client") &&
    !damaged &&
    !unbound &&
    !frames.some((f) => f.run !== null && badRuns.has(f.run)) &&
    admissionsCount === 1 &&
    acksCount <= 1;
  const censored =
    clientKnown && receipt === null && !earlyLoss && !timedOut && result?.outcome !== "refused";
  const witnessed =
    wrongAnswer ||
    timedOut ||
    earlyLoss ||
    results.some((r) => r.outcome !== "success" || r.answer !== expected) ||
    facts.some((r) => r.kind === "terminal" && r.run === result?.run && !r.success) ||
    (clientKnown && (!match || match.firstVerifiedMs >= o.cutoffMs));
  const success =
    clientKnown &&
    !!match &&
    match.firstVerifiedMs < o.cutoffMs &&
    results.length === 1 &&
    result?.outcome === "success" &&
    result.answer === expected &&
    !scriptInvalid &&
    complete("server") &&
    complete("provider") &&
    complete("transport");
  return { answers, match, receipt, censored, witnessed, success };
}

function validateTurnClientOrder(turn: RecordV1[], lastSeq: number, invalid: Set<string>) {
  const admissions = turn.filter((r): r is Kind<"admission"> => r.kind === "admission");
  const a = admissions[0];
  const acks = turn.filter((r): r is Kind<"ack202"> => r.kind === "ack202");
  const ack = acks[0];
  if (
    admissions.length > 1 ||
    acks.length > 1 ||
    (ack && (!a || ack.seq <= a.seq || ack.userSeq <= lastSeq))
  ) {
    invalid.add("client-order");
  }
  if (ack && a && ack.ms < a.ms) invalid.add("client-order");
  return { admissions, a, acks, ack, nextLastSeq: ack ? ack.userSeq : lastSeq };
}

function buildItemSpans(spans: Kind<"span">[]) {
  return spans.map((s) => ({
    name: s.name,
    attempt: s.attempt,
    job: s.job,
    startMs: s.startMs,
    endMs: s.ms,
    uncertaintyMs: s.uncertaintyMs,
    ms: s.uncertaintyMs <= 100 ? s.ms - s.startMs : null,
  }));
}

function buildTurnTimingFields(
  o: Offer,
  a: Kind<"admission"> | undefined,
  ack: Kind<"ack202"> | undefined,
  pair: PairAssessment,
  initial: number | null,
  receipt: number | null,
) {
  return {
    userSeq: ack?.userSeq ?? null,
    cutoffMs: o.cutoffMs,
    eligibleMs: o.turn === 1 ? o.plannedMs : pair.eligibleMs,
    errorMs: computeTurnErrorMs(o.turn, a?.ms, o.plannedMs, pair.timingSampleMs),
    openErrorMs: o.turn === 1 ? initial : null,
    ackLatency: a && ack ? ack.ms - a.ms : null,
    plannedMs: o.plannedMs,
    sendMs: a?.ms ?? null,
    ackMs: ack?.ms ?? null,
    receipt,
    plannedLatency: receipt === null ? null : receipt - o.plannedMs,
    sentLatency: receipt === null || !a ? null : receipt - a.ms,
  };
}

function buildTurnStepFields(
  o: Offer,
  result: Kind<"result"> | undefined,
  spans: Kind<"span">[],
  state: ReconciledState,
) {
  const attempts = new Set(spans.map((s) => s.attempt));
  if (result) attempts.add(result.attempt);
  const step = result ? state.runs.get(result.run)?.get(1) : undefined;
  return {
    resultMs: result?.ms ?? null,
    lateDurable: result?.outcome === "success" && result.ms >= o.cutoffMs,
    retries: Math.max(0, attempts.size - 1),
    firstText: step?.first ?? null,
    largestGapMs: step?.largestGapMs ?? null,
    finalMs: step?.finalReceipt?.ms ?? null,
    outcome: result?.outcome ?? null,
    run: result?.run ?? null,
    job: result?.job ?? null,
    attempt: result?.attempt ?? null,
  };
}

function buildChatItem(params: {
  o: Offer;
  conv: ConversationData;
  complete: (p: Producer) => boolean;
  a: Kind<"admission"> | undefined;
  ack: Kind<"ack202"> | undefined;
  clientRun: string | null;
  frames: FrameOrigin[];
  result: Kind<"result"> | undefined;
  script: Kind<"script"> | undefined;
  spans: Kind<"span">[];
  timedOut: boolean;
  earlyLoss: boolean;
  cancel: RecordV1 | undefined;
  confirmation: RecordV1 | undefined;
  answersCount: number;
  match: RawGate["firstCorrelation"] | RawGate["completion"];
  receipt: number | null;
  censored: boolean;
  witnessed: boolean;
  success: boolean;
}) {
  const {
    o,
    conv: { state, initial, coverageKnown, pair },
    complete,
    a,
    ack,
    clientRun,
    frames,
    result,
    script,
    spans,
    timedOut,
    earlyLoss,
    cancel,
    confirmation,
    answersCount,
    match,
    receipt,
    censored,
    witnessed,
    success,
  } = params;
  const eligible = o.turn === 1 || pair.eligibleMs !== null;
  const turnOneTotals =
    o.turn === 1
      ? { replays: state.replays, superseded: state.superseded, gaps: state.pending.size }
      : {};
  const timing = buildTurnTimingFields(o, a, ack, pair, initial, receipt);
  const stepFields = buildTurnStepFields(o, result, spans, state);
  return {
    id: o.id,
    org: o.org,
    account: o.account,
    class: o.class,
    conversation: o.conversation,
    turn: o.turn,
    route: o.route,
    userSeq: timing.userSeq,
    cutoffMs: timing.cutoffMs,
    eligibleMs: timing.eligibleMs,
    errorMs: timing.errorMs,
    openErrorMs: timing.openErrorMs,
    ackLatency: timing.ackLatency,
    plannedMs: timing.plannedMs,
    sendMs: timing.sendMs,
    ackMs: timing.ackMs,
    receipt: timing.receipt,
    verifiedMs: match?.firstVerifiedMs ?? null,
    answers: answersCount,
    // Publish conversation totals once on the first item.
    ...turnOneTotals,
    readyAtSend: a ? state.readyAtAdmission.has(o.turn) : null,
    admissionSeq: a?.seq ?? null,
    clientRun,
    frames,
    earlyLoss,
    censored,
    omitted: !a && eligible && (o.turn === 1 ? complete("client") : coverageKnown),
    locked: o.turn === 2 && pair.lockedTurns === 1,
    resultMs: stepFields.resultMs,
    lateDurable: stepFields.lateDurable,
    retries: stepFields.retries,
    firstText: stepFields.firstText,
    largestGapMs: stepFields.largestGapMs,
    finalMs: stepFields.finalMs,
    plannedLatency: timing.plannedLatency,
    sentLatency: timing.sentLatency,
    timedOut,
    cancelMs: cancel?.ms ?? null,
    cancelAckMs: confirmation?.ms ?? null,
    outcome: stepFields.outcome,
    run: stepFields.run,
    job: stepFields.job,
    attempt: stepFields.attempt,
    actualMs: script?.actualMs ?? null,
    spans: buildItemSpans(spans),
    useful: computeUseful(witnessed, success),
  };
}

export function assessTurn(
  o: Offer,
  conv: ConversationData,
  ctx: ChatContext,
  acc: TurnCounters,
  lastSeq: number,
) {
  const { first, group, state, damaged, origins, badRuns, coverageKnown, pair } = conv;
  const { socket, complete, invalid, stops } = ctx;
  const turn = group.filter((r) => "turn" in r && r.turn === o.turn);
  const { admissions, a, acks, ack, nextLastSeq } = validateTurnClientOrder(turn, lastSeq, invalid);
  recordTurnTiming(o, a, pair, complete("client"), coverageKnown, acc);
  if (a && a.ms < o.plannedMs) invalid.add("early-send");
  const frames = origins.filter((f) => f.turn === o.turn);
  const consumed = state.records.filter((r) => r.kind === "consumption" && r.turn === o.turn);
  const clientRun = findClientRun(a, ack, admissions.length, acks.length, frames, consumed);
  if (clientRun) acc.runs.add(clientRun);
  const expected = o.turn === 1 ? first.firstAnswer : first.secondAnswer;
  const { results, result, script, scriptInvalid, spans } = collectTurnBackendEvidence(
    group,
    o,
    a,
    ack,
    frames,
    consumed,
    expected,
    ctx,
    acc,
  );
  const life = a ? socket(a.socket ?? "", o, "post") : null;
  const { admitted, timedOut, earlyLoss, cancel, confirmation } = assessPostAndCancel(
    turn,
    a,
    ack,
    o,
    result,
    life,
    complete,
    invalid,
    stops,
  );
  const { unbound, facts } = validateWireFacts(frames, state.records, o, a, result, invalid);
  const { answers, match, receipt, censored, witnessed, success } = evaluateTurnOutcome({
    o,
    a,
    admissionsCount: admissions.length,
    acksCount: acks.length,
    pair,
    admitted,
    timedOut,
    earlyLoss,
    damaged,
    unbound,
    badRuns,
    frames,
    facts,
    results,
    result,
    scriptInvalid,
    clientRun,
    expected,
    complete,
    stops,
  });
  const item = buildChatItem({
    o,
    conv,
    complete,
    a,
    ack,
    clientRun,
    frames,
    result,
    script,
    spans,
    timedOut,
    earlyLoss,
    cancel,
    confirmation,
    answersCount: answers.length,
    match,
    receipt,
    censored,
    witnessed,
    success,
  });
  return { item, nextLastSeq };
}

export type ChatItem = ReturnType<typeof assessTurn>["item"];
