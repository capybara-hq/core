import { budget, transportEvidence } from "./budget.ts";
import type { Binding, Producer, RecordV1, Report, StreamRecord } from "./contract.ts";
import { assessOccurrence, type Occurrence } from "./occurrence.ts";
import { reconcileStream } from "./stream.ts";
import { assessPair, compile, type Manifest, type Offer } from "./trace.ts";

type Rule = (v: unknown) => boolean;
type Shape = Record<string, Rule>;
const one =
  (...allowed: unknown[]): Rule =>
  (v) =>
    allowed.includes(v);
const number =
  (min = 0, max = 86400000): Rule =>
  (v) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const time = number(-86400000);
const count = number(),
  positive = number(1);
const id: Rule = (v) =>
  typeof v === "string" &&
  /^[a-zA-Z0-9_-]{1,64}$/.test(v) &&
  !/cookie|auth|session|credential|secret|bearer|token|password|^sk-|^cap_/i.test(v);
const digest: Rule = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const marker: Rule = (v) => typeof v === "string" && /^AB-(?:S\d{2}|\d{6}-[12])$/.test(v);
const answer: Rule = (v) =>
  typeof v === "string" && v.length === 160 && marker(v.replace(/x+$/, ""));
const nullable =
  (rule: Rule): Rule =>
  (v) =>
    v === null || rule(v);
const list =
  (rule: Rule, max = 64): Rule =>
  (v) =>
    Array.isArray(v) && v.length <= max && v.every(rule);
function shape(fields: Shape, optional: Shape = {}): Rule {
  return (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    return (
      Object.keys(obj).every(
        (k) => Object.hasOwn(fields, k) || (Object.hasOwn(optional, k) && optional[k]?.(obj[k])),
      ) && Object.entries(fields).every(([k, rule]) => Object.hasOwn(obj, k) && rule(obj[k]))
    );
  };
}
function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid synthetic evidence");
}

function occurrences(m: Manifest): Occurrence[] {
  if (!("rate" in m) || m.arm === "control") return [];
  return Array.from({ length: 12 }, (_, i) => {
    const id = String(i + 1).padStart(2, "0");
    const scheduledFor =
      m.tickOriginMs + (m.arm === "spread" ? 120000 + 60000 * Math.floor(i / 4) : 180000);
    const marker = `AB-S${id}`;
    return {
      id,
      ownerId: `owner${id}`,
      taskId: `task${id}`,
      scheduledFor,
      dueMs: scheduledFor,
      marker,
      expectedAnswer: marker.padEnd(160, "x"),
    };
  });
}
export function plan(m: Manifest) {
  const burst = "batch" in m;
  const common = {
    version: one(1),
    candidateDigest: digest,
    fixtureDigest: digest,
    host: id,
    roles: list(id),
    layout: one("single", "split"),
    window: id,
    roster: list(shape({ account: id, route: id })),
    clock: one("client-monotonic-ms"),
    horizonMs: one(60000),
    limits: shape({
      sseSlots: positive,
      postSlots: positive,
      maxLateMs: one(250),
      postCancelMs: one(15000),
      postReleaseGraceMs: one(2000),
      streamLingerMs: one(2000),
    }),
  };
  valid(
    shape(
      burst
        ? { ...common, arm: one("first", "paired"), batch: one(5, 10, 15, 20) }
        : {
            ...common,
            arm: one("control", "spread", "concentrated"),
            durationMs: one(360000),
            rate: (v) => typeof v === "number" && v > 0 && Math.ceil(v * 360) <= 100000,
            tickOriginMs: number(-30000, 30000),
          },
    )(m),
  );
  valid(m.roles.length && new Set(m.roles).size === m.roles.length);
  const scheduled = occurrences(m);
  valid(!scheduled.some((p) => m.roster.some((r) => r.account === p.ownerId)));
  const offers = compile(m);
  const peak = budget(offers, m.limits);
  const last = Math.max(offers.at(-1)?.plannedMs ?? 0, ...scheduled.map((s) => s.dueMs));
  const endMs = Math.max(last + 120000, burst ? 0 : 360000);
  return {
    exit: peak.sseShortfall ? 2 : 0,
    window: m.window,
    offers,
    scheduled,
    peak,
    last,
    endMs,
  };
}

const key = { id, taskId: id, ownerId: id, scheduledFor: time, taskRunId: id };
const link = { conversationId: nullable(id), owningRunId: nullable(id) };
const scan = shape({
  invocationId: id,
  tickMs: time,
  cutoffMs: time,
  uncertaintyMs: count,
  complete: one(true, false),
  acquired: list(shape({ ...key, acquiredMs: time, committedMs: time }), 2000),
});
const effect = shape(
  {
    ...key,
    ...link,
    invocationId: id,
    taskRunLink: shape({ ...link, taskRunId: id }),
    settlement: one("completed", "failed", "pending", "skipped"),
    catchUp: one(true, false),
    fireMs: nullable(time),
    admissionMs: nullable(time),
    messageSeq: nullable(positive),
    consumer: nullable(
      shape({
        conversationId: id,
        runId: id,
        executionId: id,
        consumedUpToSeq: positive,
        modelInput: list(shape({ seq: positive, marker })),
        outcome: one("success", "failed", "aborted", "pending"),
      }),
    ),
    answers: list(shape({ conversationId: id, executionId: id, text: answer })),
  },
  { skipReason: id },
);
const base = { version: one(1), window: id, ms: time, seq: positive };
const row = (producer: Producer, kind: string, fields: Shape, optional?: Shape) =>
  shape({ ...base, producer: one(producer), kind: one(kind), ...fields }, optional);
const alias: Rule = (v) =>
  typeof v === "string" &&
  v.length <= 96 &&
  /^[\w-]+\/(?:first|paired|foreground)\/\d{6}(?:\/[12])?$/.test(v);
const client = { conversation: alias, turn: one(1, 2) };
const wire = { ...client, connection: id, attempt: one(1, 2) };
const binding = {
  id: alias,
  account: id,
  org: one("A", "B"),
  conversation: alias,
  userSeq: positive,
  run: id,
  job: id,
  attempt: positive,
};
const rules = new Map<string, Rule>([
  ["admission", row("client", "admission", { ...client, socket: id })],
  ["ack202", row("client", "ack202", { ...client, userSeq: positive })],
  [
    "connection-open",
    row("client", "connection-open", { ...wire, after: count }, { lastEventId: count }),
  ],
  ["connection-end", row("client", "connection-end", wire)],
  [
    "stream-bytes",
    row("client", "stream-bytes", {
      ...wire,
      base64: (v) => typeof v === "string" && v.length > 0 && v.length <= 262144,
    }),
  ],
  ["cancel", row("client", "cancel", { ...client, socket: id })],
  ["cancel-ack", row("client", "cancel-ack", { ...client, socket: id })],
  ["depth", row("queue", "depth", { outstanding: count })],
  ["scan", row("scanner", "scan", { scan })],
  ["effect", row("tracker", "effect", { effect })],
  [
    "result",
    row("server", "result", {
      ...binding,
      outcome: one("success", "failed", "pending", "aborted", "refused"),
      answer: nullable(answer),
    }),
  ],
  [
    "script",
    row("provider", "script", {
      ...binding,
      marker,
      digest,
      gapMs: count,
      initialMs: count,
      chunks: positive,
      actualMs: nullable(count),
    }),
  ],
  [
    "span",
    row("server", "span", {
      ...binding,
      startMs: time,
      uncertaintyMs: count,
      name: one("pickup", "providerWait", "processor", "lock", "lease", "maintenance"),
    }),
  ],
]);
for (const kind of ["acquire", "idle", "close"])
  rules.set(
    kind,
    row("transport", kind, { pool: one("post", "sse"), socket: id, account: id, replica: id }),
  );

// Validate raw order before conversation filtering or derived client sequence numbering.
function collect(
  m: Manifest,
  source: Iterable<RecordV1 | null>,
  end: number,
  invalid: Set<string>,
) {
  const producers: Producer[] = ["client", "transport", "server", "provider", "queue"];
  if ("rate" in m) producers.push("scanner", "tracker");
  const states = new Map(
    producers.map((p) => [
      p,
      {
        producer: p,
        seq: 0,
        ms: -Infinity,
        complete: true,
        fromMs: null as number | null,
        drops: null as number | null,
      },
    ]),
  );
  const rows: RecordV1[] = [];
  let clientPrefix = 0;
  for (const r of source) {
    if (!r) {
      invalid.add("input");
      for (const s of states.values()) s.complete = false;
      continue;
    }
    const state = states.get(r.producer);
    // Quarantine malformed input without erasing independent failures.
    if (
      !state ||
      r.window !== m.window ||
      !(r.kind === "footer"
        ? row(r.producer, "footer", { fromMs: time, drops: count })(r)
        : rules.get(r.kind)?.(r))
    ) {
      invalid.add("input");
      if (state) state.complete = false;
      else for (const s of states.values()) s.complete = false;
      continue;
    }
    // The previous client row was only provisionally trusted. A tie at
    // the first defect excludes both rows, even across interleaved producers.
    if (state.complete && r.producer === "client" && r.seq === state.seq && r.ms === state.ms)
      clientPrefix = Math.max(0, clientPrefix - 1);
    if (
      state.drops !== null ||
      state.seq + 1 !== r.seq ||
      state.ms > r.ms ||
      r.ms < -2000 ||
      r.ms > end
    )
      state.complete = false;
    if (r.producer === "client" && r.kind !== "footer" && state.complete)
      clientPrefix = rows.length + 1;
    state.seq = r.seq;
    state.ms = r.ms;
    if (r.kind === "footer") {
      state.drops = r.drops;
      state.fromMs = r.fromMs;
      if (r.drops || r.fromMs > -2000 || r.ms !== end) state.complete = false;
    } else rows.push(r);
  }
  valid(rows.length || !invalid.has("input"));
  for (const s of states.values()) {
    if (s.drops === null) s.complete = false;
    if (!s.complete) invalid.add(`coverage:${s.producer}`);
  }
  return {
    coverage: Array.from(states.values()),
    clientPrefix,
    rows,
    complete: (p: Producer) => states.get(p)?.complete === true,
  };
}

export function punctuality(errors: (number | null)[], unknown = 0, rejected = 0) {
  const samples = errors.filter((e) => e !== null);
  const within = samples.filter((e) => Math.abs(e) <= 50).length;
  const beyond = samples.filter((e) => Math.abs(e) > 250).length;
  return {
    eligible: errors.length + unknown + rejected,
    unknown,
    rejected,
    omissions: errors.length - samples.length,
    within,
    beyond,
    percent:
      !unknown && errors.length + rejected > 0 ? (100 * within) / (errors.length + rejected) : null,
    valid:
      !unknown &&
      !rejected &&
      !beyond &&
      samples.length === errors.length &&
      100 * within >= 99 * errors.length,
  };
}
function tails(values: (number | null)[]) {
  const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
  const rank = (p: number) => {
    const rank = Math.ceil((p * sorted.length) / 100);
    return { rank, value: sorted[rank - 1] ?? null };
  };
  return { n: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99) };
}

// Restrict the reducer's general SSE dialect to the synthetic, single-step fixture.
const payloads = new Map<string, Rule>([
  ["user_message", shape({ text: marker })],
  [
    "model_call",
    shape({
      step: one(1),
      request: shape({ fromSeq: positive, toSeq: positive, absorbedUpToSeq: positive }),
    }),
  ],
  [
    "assistant_message",
    shape({
      step: one(1),
      stopReason: one("end_turn"),
      content: list(shape({ type: one("text"), text: answer }), 1),
    }),
  ],
  ["run_finished", shape({ reason: one("completed"), consumedUpToSeq: positive })],
  ["run_failed", shape({}, { reason: id })],
  ["run_aborted", shape({}, { reason: id })],
]);
const partial = {
  runId: id,
  step: one(1),
  text: (v: unknown) => typeof v === "string" && /^[ABSx0-9-]{0,160}$/.test(v),
};
const transient = new Map<string, Rule>([
  ["delta", shape({ ...partial, offset: count, delta: one("text") })],
  ["draft", shape(partial, { thinking: one(""), tools: list(id, 0) })],
  ["closed", shape({ reason: id })],
  ["error", shape({ reason: id })],
  ["heartbeat", shape({})],
]);
// A truncated synthetic header is allowed on disconnect. Never discard arbitrary data.
function truncatedHeader(buffer: string) {
  if (!buffer) return true;
  if ("id: ".startsWith(buffer) || /^id: [1-9]\d*$/.test(buffer)) return true;
  const head = /^id: [1-9]\d*\n/.exec(buffer);
  if (head) return "event: event\ndata: ".startsWith(buffer.slice(head[0].length));
  return [...transient.keys()].some((k) => `event: ${k}\ndata: `.startsWith(buffer));
}
type FrameStart = { startSeq: number; startPosition: number };
function inspectFrames(rows: RecordV1[], o: Offer, final: boolean) {
  const admitted = new Map<number, number>();
  const seen = new Set<number>();
  const origins: {
    turn: number;
    seq: number;
    position: number;
    startSeq: number;
    startPosition: number;
    run: string | null;
    ms: number;
    type: string;
    userSeq: number | null;
  }[] = [];
  let interrupted: (FrameStart & { text: string }) | null = null;
  let buffer = "";
  let pendingStart: FrameStart | null = null;
  for (const r of rows) {
    if (r.kind === "admission") admitted.set(r.turn, r.seq);
    if (r.kind === "connection-end") {
      valid(interrupted === null);
      if (!truncatedHeader(buffer)) {
        // Only an exact prefix of a validated resumed event can justify a
        // partial data line. Never feed that prefix into the next decoder.
        valid(r.attempt === 1 && buffer.startsWith("id: "));
        valid(pendingStart);
        interrupted = { ...pendingStart, text: buffer };
      }
      pendingStart = null;
      buffer = "";
    }
    if (r.kind !== "stream-bytes") continue;
    buffer += Buffer.from(r.base64, "base64").toString("latin1");
    const frames = buffer.replaceAll("\r\n", "\n").split("\n\n");
    buffer = frames.pop() ?? "";
    valid(buffer.length <= 262144);
    const carried: FrameStart | null = pendingStart;
    pendingStart = buffer.length
      ? frames.length === 0 && carried
        ? carried
        : { startSeq: r.seq, startPosition: frames.length }
      : null;
    for (const [position, frame] of frames.entries()) {
      if (!frame || frame === ": heartbeat") continue;
      const parts = /^(?:id: *(\d+)\n)?event: *(\w+)\ndata: *([^\n]+)$/.exec(frame);
      valid(parts?.[2] && parts[3]);
      const data = JSON.parse(parts[3]);
      let start: FrameStart =
        position === 0 && carried ? carried : { startSeq: r.seq, startPosition: position };
      if (parts[2] === "event") {
        valid(
          shape({
            seq: positive,
            conversationId: one(o.conversation),
            type: id,
            runId: nullable(id),
            payload: () => true,
          })(data) && payloads.get(data.type)?.(data.payload),
        );
        if (interrupted !== null && r.attempt === 2 && frame.startsWith(interrupted.text)) {
          // Retain the original start without exposing or reusing partial bytes.
          start = { startSeq: interrupted.startSeq, startPosition: interrupted.startPosition };
          interrupted = null;
        }
        // Task 3 verifies structural equality before applying any duplicate.
        if (seen.has(data.seq)) continue;
        seen.add(data.seq);
        if (data.type === "user_message")
          valid(
            data.runId === null && data.payload.text === `AB-${o.marker.slice(3, 9)}-${r.turn}`,
          );
        else valid(data.runId !== null);
      } else valid(transient.get(parts[2])?.(data));
      if (parts[2] === "event" || data.runId) {
        const send = admitted.get(r.turn);
        valid(send !== undefined && send < start.startSeq);
        origins.push({
          turn: r.turn,
          seq: r.seq,
          position,
          ...start,
          ms: r.ms,
          run: data.runId,
          type: data.type ?? parts[2],
          userSeq: data.type === "user_message" ? data.seq : null,
        });
      }
    }
  }
  if (final) valid(interrupted === null);
  return origins;
}
type Kind<K extends string> = Extract<RecordV1, { kind: K }>;
function same(a: Binding, b: Binding, allowRetry = false) {
  return (
    a.id === b.id &&
    a.account === b.account &&
    a.org === b.org &&
    a.conversation === b.conversation &&
    a.userSeq === b.userSeq &&
    a.run === b.run &&
    a.job === b.job &&
    (allowRetry || a.attempt === b.attempt)
  );
}
function isStreamInput(row: RecordV1) {
  return (
    row.producer === "client" &&
    row.kind !== "footer" &&
    row.kind !== "cancel" &&
    row.kind !== "cancel-ack"
  );
}
function indexRows(rows: RecordV1[], offers: Offer[], invalid: Set<string>, clientPrefix: number) {
  // Physical membership is fixed at ingestion. A later duplicate sequence
  // must never move a row across the first coverage defect.
  const prefixLengths = new Map<string, number>();
  const conversations = new Map(offers.map((o) => [o.conversation, [] as RecordV1[]]));
  const transport = transportEvidence(rows);
  if (transport.error) invalid.add("transport");
  const sockets = new Map(
    Array.from(transport.lifetimes, ([start, close]) => [start.socket, { start, close }] as const),
  );
  const ids = new Map(offers.map((o) => [o.id, o]));
  const used = new Set<string>();
  const disputedRuns = new Set<string>(),
    disputedJobs = new Set<string>();
  const runs = new Set<string>(),
    jobs = new Set<string>();
  for (const [index, r] of rows.entries()) {
    if (r.kind === "footer") continue;
    if ("conversation" in r) {
      const bucket = conversations.get(r.conversation);
      if (!bucket) invalid.add("conversation");

      if ("turn" in r && !ids.has(`${r.conversation}/${r.turn}`)) invalid.add("turn");
      if ("id" in r) {
        const o = ids.get(r.id);
        if (!o || o.account !== r.account || o.org !== r.org || o.conversation !== r.conversation) {
          invalid.add("binding");
          continue;
        }
        if (r.kind === "result") {
          if (runs.has(r.run)) disputedRuns.add(r.run);
          if (jobs.has(r.job)) disputedJobs.add(r.job);
          runs.add(r.run);
          jobs.add(r.job);
        }
      }
      if (index < clientPrefix && isStreamInput(r))
        prefixLengths.set(r.conversation, (prefixLengths.get(r.conversation) ?? 0) + 1);
      bucket?.push(r);
    }
  }
  function socket(key: string, o: Offer, pool: string) {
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
    return { start: start.ms, end: close?.ms ?? Infinity, disputed: transport.disputed.has(key) };
  }
  if (disputedRuns.size || disputedJobs.size) invalid.add("identity");
  const undisputed = (r: Binding) => !disputedRuns.has(r.run) && !disputedJobs.has(r.job);
  return {
    conversations,
    prefixLengths,
    socket,
    used,
    sockets,
    undisputed,
    observed: transport.peak,
  };
}

// Recover the longest validated prefix only on the exceptional path.
// A complete SSE frame is a unit of proof even inside a larger byte row.
function readPrefix(first: Offer, input: RecordV1[]) {
  function read(rows: RecordV1[]) {
    const origins = inspectFrames(rows, first, rows === input);
    return { state: reconcileStream(first, rows), origins };
  }
  try {
    return { ...read(input), damaged: false };
  } catch {
    let state = read([]);
    function recover(count: number, candidate: (n: number) => RecordV1[]) {
      let good = 0,
        bad = count + 1;
      while (good + 1 < bad) {
        const n = Math.floor((good + bad) / 2);
        try {
          state = read(candidate(n));
          good = n;
        } catch {
          bad = n;
        }
      }
      return good;
    }
    const index = recover(input.length - 1, (n) => input.slice(0, n));
    const row = input[index];
    if (row?.kind === "stream-bytes") {
      const bytes = Buffer.from(row.base64, "base64");
      if (bytes.toString("base64") === row.base64) {
        // Include a delimiter completed by a leading LF or CRLF when the
        // preceding fragment already contains the first line ending.
        const ends: number[] = [];
        for (let i = 0; i < bytes.length - 1; i++) {
          if (bytes[i] !== 10) continue;
          const prev = bytes[i - 1] === 13 ? i - 2 : i - 1;
          if (prev < 0 || bytes[prev] === 10) ends.push(i + 1);
        }
        recover(ends.length, (n) => [
          ...input.slice(0, index),
          { ...row, base64: bytes.subarray(0, ends[n - 1]).toString("base64") },
        ]);
      }
    }
    return { ...state, damaged: true };
  }
}

// Missing IDs may hide prerequisites, but can never reverse two observed
// stages. Only the stream reducer applies events and grants consumption.
function invalidLifecycles(state: ReturnType<typeof reconcileStream>) {
  const stages = new Map<string, { stage: number; holes: number }>();
  const invalid = new Set<string>();
  let previous = 0,
    holes = 0;
  for (const [seq, event] of [...state.seen].sort(([a], [b]) => a - b)) {
    holes += seq - previous - 1;
    previous = seq;
    if (typeof event.runId !== "string") continue;
    const run = event.runId;
    const prior = stages.get(run) ?? { stage: 0, holes: 0 };
    const stage = event.type === "model_call" ? 1 : event.type === "assistant_message" ? 2 : 3;
    const failure = event.type === "run_failed" || event.type === "run_aborted";
    // A successful step needs a call and an answer. An abort may skip either.
    const missingStages = stage - prior.stage - 1;
    if (stage <= prior.stage || (!failure && missingStages > holes - prior.holes)) invalid.add(run);
    stages.set(run, { stage, holes });
  }
  return invalid;
}

function chat(
  m: Manifest,
  offers: Offer[],
  rows: RecordV1[],
  complete: (p: Producer) => boolean,
  clientPrefix: number,
  invalid: Set<string>,
  stops: Set<string>,
) {
  const runs = new Set<string>();
  const { conversations, prefixLengths, socket, used, sockets, observed, undisputed } = indexRows(
    rows,
    offers,
    invalid,
    clientPrefix,
  );
  const opens: (number | null)[] = [],
    sends: (number | null)[] = [],
    reconnects: number[] = [];
  let unknownSends = 0,
    unknownOpens = 0,
    rejectedSends = 0;
  const pairs = [];
  const items = [];
  const byId = new Map(offers.map((o) => [o.id, o]));
  for (const first of offers) {
    if (first.turn !== 1) continue;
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
    let previousEnd: number | null = null;
    let lifetime: null | { start: number; end: number } = null;
    let initial: number | null = null;
    for (const r of wire) {
      if (r.kind === "connection-open") {
        lifetime = socket(r.connection, first, "sse");
        if (lifetime) {
          // Readiness and replay can share a millisecond. The raw client
          // sequence orders them, while the original cutoff stays exclusive.
          const afterApplication =
            applied && (r.ms > applied.ms || (r.ms === applied.ms && r.seq >= applied.seq));
          if (lifetime.start > r.ms || r.ms >= first.cutoffMs || afterApplication)
            invalid.add("open-horizon");
          if (r.attempt === 1) initial = lifetime.start - (first.firstPlanMs - 1000);
          else if (previousEnd !== null) {
            if (lifetime.start < previousEnd) invalid.add("reconnect-order");
            reconnects.push(lifetime.start - previousEnd);
          }
        }
      }
      if (!lifetime || r.ms > lifetime.end) invalid.add("stream-lifetime");
      if (r.kind === "connection-end") {
        previousEnd = r.ms;
        if (r.ms > horizon + 2000 || (lifetime && lifetime.end > Math.min(horizon, r.ms) + 2000))
          invalid.add("linger");
        lifetime = null;
      } else if (r.ms >= first.cutoffMs) invalid.add("stream-cutoff");
    }
    if (lifetime) invalid.add("missing-end");
    if (initial === null && (!complete("client") || !complete("transport"))) unknownOpens++;
    else opens.push(initial);
    const rawGate = assessPair(first, state.records, m.limits);
    // The reducer renumbers each conversation. Restore the global observation
    // boundary before judging a missing unlock or a missing dispatch.
    const coverageKnown = complete("client") && !damaged;
    const prefix = coverageKnown
      ? input
      : input.slice(0, prefixLengths.get(first.conversation) ?? 0);
    const proven =
      prefix.length === input.length
        ? rawGate
        : assessPair(first, readPrefix(first, prefix).state.records, m.limits);
    const pair = coverageKnown
      ? rawGate
      : {
          ...proven,
          lockedTurns: 0,
          omissions: 0,
          missedDeadline: false,
          censoredMs: null,
          status: proven.admissions.length ? proven.status : "unknown",
          rawGate,
        };
    const startIndex = items.length;
    if (first.secondAnswer) {
      if (
        pair.orderInvalid ||
        pair.premature ||
        pair.duplicates ||
        pair.expired ||
        pair.missedDeadline
      )
        invalid.add("paired-admission");
    }
    let lastSeq = 0;
    for (const o of [first, byId.get(`${first.conversation}/2`)]) {
      if (!o) continue;
      const turn = group.filter((r) => "turn" in r && r.turn === o.turn);
      const admissions = turn.filter((r) => r.kind === "admission");
      const a = admissions[0];
      const acks = turn.filter((r) => r.kind === "ack202");
      const ack = acks[0];
      if (
        admissions.length > 1 ||
        acks.length > 1 ||
        (ack && (!a || ack.seq <= a.seq || ack.userSeq <= lastSeq))
      )
        invalid.add("client-order");
      if (ack) lastSeq = ack.userSeq;
      if (ack && a && ack.ms < a.ms) invalid.add("client-order");
      if (o.turn === 1) {
        if (!a && !complete("client")) unknownSends++;
        else sends.push(a ? a.ms - o.plannedMs : null);
      } else if (pair.eligibleMs !== null) {
        if (pair.timingSampleMs === null && pair.admissions.length) rejectedSends++;
        else if (pair.timingSampleMs === null && !coverageKnown) unknownSends++;
        else sends.push(pair.timingSampleMs);
      }
      if (a && a.ms < o.plannedMs) invalid.add("early-send");
      const frames = origins.filter((f) => f.turn === o.turn);
      const rawResults = group.filter(
        (r): r is Kind<"result"> => r.kind === "result" && r.id === o.id,
      );
      const consumed = state.records.filter((r) => r.kind === "consumption" && r.turn === o.turn);
      // An acknowledged contiguous consumption identifies the run even when
      // backend reconciliation is unavailable. An isolated delta cannot.
      const clientRuns = new Set<string>();
      if (
        a &&
        ack &&
        admissions.length === 1 &&
        acks.length === 1 &&
        ack.seq > a.seq &&
        frames.some((f) => f.userSeq === ack.userSeq)
      ) {
        for (const c of consumed)
          if (
            c.kind === "consumption" &&
            c.userSeq === ack.userSeq &&
            frames.some((f) => f.run === c.run && f.type === "model_call")
          )
            clientRuns.add(c.run);
      }
      const clientRun = clientRuns.size === 1 ? ([...clientRuns][0] ?? null) : null;
      if (clientRun) runs.add(clientRun);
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
      for (const bound of results) runs.add(bound.run);
      const result = results[0];
      const scripts = group.filter(
        (r): r is Kind<"script"> => r.kind === "script" && r.id === o.id,
      );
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
      )
        invalid.add("result");
      if (result && a && result.ms < a.ms) invalid.add("result-time");
      const scriptInvalid =
        scripts.length > 1 ||
        (result?.outcome === "success" && !script) ||
        (script &&
          (!result ||
            !same(script, result) ||
            script.marker !== o.marker ||
            script.digest !== m.fixtureDigest ||
            script.chunks !== 40 ||
            script.initialMs !== 0 ||
            script.gapMs !== 50 ||
            script.ms > result.ms ||
            frames.some(
              (f) =>
                f.run === script.run &&
                (f.type === "assistant_message" || f.type === "run_finished") &&
                f.ms < script.ms,
            ) ||
            script.ms < (a?.ms ?? 0)));
      if (scriptInvalid) invalid.add("script");
      const spans = rawSpans.filter(
        (span) =>
          result &&
          same(span, result, true) &&
          span.ms >= span.startMs &&
          span.startMs >= (a?.ms ?? 0),
      );
      if (spans.length !== rawSpans.length) invalid.add("span");
      const expected = o.turn === 1 ? first.firstAnswer : first.secondAnswer;
      if (results.some((r) => r.answer !== null && r.answer !== expected)) stops.add("integrity");
      const life = a ? socket(a.socket ?? "", o, "post") : null;
      const admitted = !!a && life?.start === a.ms;
      const observedThrough = (ms: number) =>
        !!life &&
        life.end >= ms &&
        (Number.isFinite(life.end) || (!life.disputed && complete("transport")));
      const cancels = turn.filter((r) => r.kind === "cancel" || r.kind === "cancel-ack");
      const [cancel, confirmation] = cancels;
      const timedOut =
        !!a &&
        admitted &&
        result?.outcome !== "refused" &&
        (!ack || ack.ms > a.ms + 15000) &&
        ((cancel?.kind === "cancel" &&
          cancel.socket === a.socket &&
          cancel.ms === a.ms + 15000 &&
          life &&
          life.end >= cancel.ms) ||
          ((!!ack || complete("client")) && observedThrough(a.ms + 15000))) === true;
      const earlyLoss =
        !!a &&
        admitted &&
        !ack &&
        complete("client") &&
        life !== null &&
        life.end < a.ms + 15000 &&
        result?.outcome !== "refused";
      if (
        cancel &&
        (!a ||
          !timedOut ||
          cancel.kind !== "cancel" ||
          cancel.ms !== a.ms + 15000 ||
          cancels.length > 2 ||
          cancels.some((r) => !("socket" in r) || r.socket !== a.socket) ||
          (confirmation && confirmation.kind !== "cancel-ack"))
      )
        invalid.add("cancel");
      if (a) {
        if (!life || life.start !== a.ms || a.ms >= o.cutoffMs || (ack && life.end < ack.ms))
          invalid.add("post-lifetime");
        if (
          life &&
          ((timedOut && life.end > a.ms + 15000 && !cancel) ||
            (confirmation?.ms ?? cancel?.ms ?? life.start) > life.end)
        )
          invalid.add("cancel");
        if (timedOut && observedThrough(a.ms + 17001)) {
          invalid.add("release");
          stops.add("release");
        }
      }
      const unbound = frames.some((f) => f.run !== null && f.run !== result?.run);
      if (unbound) invalid.add("wire-binding");
      const facts = state.records.filter((r) => r.turn === o.turn && "run" in r);
      if (
        facts.some(
          (r) =>
            "run" in r &&
            (!a ||
              r.ms < a.ms ||
              r.run !== result?.run ||
              (r.kind === "consumption" && r.userSeq !== result.userSeq)),
        )
      )
        invalid.add("wire-binding");
      if (
        result &&
        facts.some((r) => r.kind === "terminal" && r.success !== (result.outcome === "success"))
      )
        invalid.add("terminal-conflict");
      const answers = facts.filter((r) => r.kind === "answer");
      const wrongAnswer = answers.some((r) => r.run === clientRun && r.text !== expected);
      if (wrongAnswer) stops.add("integrity");
      const match = o.turn === 1 ? pair.firstCorrelation : pair.completion;
      const receipt =
        match?.terminalReceiptMs ?? facts.find((r) => r.kind === "terminal")?.ms ?? null;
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
        admissions.length === 1 &&
        acks.length <= 1;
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
      const eligible = o.turn === 1 || pair.eligibleMs !== null;
      const attempts = new Set(spans.map((s) => s.attempt));
      if (result) attempts.add(result.attempt);
      const step = result ? state.runs.get(result.run)?.get(1) : undefined;
      items.push({
        id: o.id,
        org: o.org,
        account: o.account,
        class: o.class,
        conversation: o.conversation,
        turn: o.turn,
        route: o.route,
        userSeq: ack?.userSeq ?? null,
        cutoffMs: o.cutoffMs,
        eligibleMs: o.turn === 1 ? o.plannedMs : pair.eligibleMs,
        errorMs: o.turn === 1 ? (a ? a.ms - o.plannedMs : null) : pair.timingSampleMs,
        openErrorMs: o.turn === 1 ? initial : null,
        ackLatency: a && ack ? ack.ms - a.ms : null,
        plannedMs: o.plannedMs,
        sendMs: a?.ms ?? null,
        ackMs: ack?.ms ?? null,
        receipt,
        verifiedMs: match?.firstVerifiedMs ?? null,
        answers: answers.length,
        // Publish conversation totals once on the first item.
        ...(o.turn === 1
          ? { replays: state.replays, superseded: state.superseded, gaps: state.pending.size }
          : {}),
        readyAtSend: a ? state.readyAtAdmission.has(o.turn) : null,
        admissionSeq: a?.seq ?? null,
        clientRun,
        frames,
        earlyLoss,
        censored,
        omitted: !a && eligible && (o.turn === 1 ? complete("client") : coverageKnown),
        locked: o.turn === 2 && pair.lockedTurns === 1,
        resultMs: result?.ms ?? null,
        lateDurable: result?.outcome === "success" && result.ms >= o.cutoffMs,
        retries: Math.max(0, attempts.size - 1),
        firstText: step?.first ?? null,
        largestGapMs: step?.largestGapMs ?? null,
        finalMs: step?.finalReceipt?.ms ?? null,
        plannedLatency: receipt === null ? null : receipt - o.plannedMs,
        sentLatency: receipt === null || !a ? null : receipt - a.ms,
        timedOut,
        cancelMs: cancel?.ms ?? null,
        cancelAckMs: confirmation?.ms ?? null,
        outcome: result?.outcome ?? null,
        run: result?.run ?? null,
        job: result?.job ?? null,
        attempt: result?.attempt ?? null,
        actualMs: script?.actualMs ?? null,
        spans: spans.map((s) => ({
          name: s.name,
          attempt: s.attempt,
          job: s.job,
          startMs: s.startMs,
          endMs: s.ms,
          uncertaintyMs: s.uncertaintyMs,
          ms: s.uncertaintyMs <= 100 ? s.ms - s.startMs : null,
        })),
        useful: witnessed ? false : success ? true : null,
      });
    }
    if (first.secondAnswer) {
      const successfulPairs = Number(
        pair.successfulPairs === 1 &&
          items[startIndex]?.useful === true &&
          items[startIndex + 1]?.useful === true,
      );
      pairs.push({
        conversation: first.conversation,
        ...pair,
        clientMatches: pair.successfulPairs,
        successfulPairs,
      });
    }
  }
  if (used.size !== sockets.size) invalid.add("unbound-socket");
  const open = punctuality(opens, unknownOpens),
    send = punctuality(sends, unknownSends, rejectedSends);
  if (!open.valid) invalid.add("open");
  if (!send.valid) invalid.add("send");
  items.sort((a, b) => a.plannedMs - b.plannedMs);
  return { items, pairs, open, send, reconnects, runs, observed };
}
function counts(rows: { useful: boolean | null }[]) {
  const planned = rows.length,
    failed = rows.filter((r) => r.useful === false).length,
    successful = rows.filter((r) => r.useful).length;
  return {
    planned,
    failed,
    successful,
    unknown: planned - failed - successful,
    percent: planned ? (100 * failed) / planned : null,
  };
}
type Item = ReturnType<typeof chat>["items"][number];
function stats(items: Item[], end: number, start = 0) {
  const good = items.filter((i) => i.useful);
  const within = good.filter((i) => i.receipt !== null && i.receipt < end + start).length;
  return {
    ...counts(items),
    sent: items.filter((i) => i.sendMs !== null).length,
    accepted: items.filter((i) => i.ackMs !== null).length,
    censored: items.filter((i) => i.censored).length,
    omitted: items.filter((i) => i.omitted).length,
    locked: items.filter((i) => i.locked).length,
    earlyLoss: items.filter((i) => i.earlyLoss).length,
    lateDurable: items.filter((i) => i.lateDurable).length,
    retries: items.reduce((n, i) => n + i.retries, 0),
    refused: items.filter((i) => i.outcome === "refused").length,
    aborted: items.filter((i) => i.outcome === "aborted").length,
    unfinished: items.filter((i) => i.outcome === "pending").length,
    ackLatency: tails(items.map((i) => i.ackLatency)),
    timedOut: items.filter((i) => i.timedOut).length,
    plannedLatency: tails(good.map((i) => i.plannedLatency)),
    sentLatency: tails(good.map((i) => i.sentLatency)),
    within,
    late: good.length - within,
    perSecond: (within * 1000) / end,
  };
}

export function summarize(m: Manifest, records: Iterable<RecordV1 | null>) {
  const p = plan(m);
  const invalid = new Set<string>(),
    stops = new Set<string>();
  const { coverage, rows, complete, clientPrefix } = collect(m, records, p.endMs, invalid);
  if (p.exit) invalid.add("budget");
  const { runs, ...client } = chat(m, p.offers, rows, complete, clientPrefix, invalid, stops);
  if (
    client.observed.post.global > m.limits.postSlots ||
    client.observed.sse.global > m.limits.sseSlots
  )
    invalid.add("capacity");
  const scans = rows.flatMap((r) => (r.kind === "scan" ? [r.scan] : []));
  const effects: Kind<"effect">["effect"][] = [];
  const disputedEffects = new Set<number>();
  const disputes: { index: number; trackerSeq: number; reasons: string[] }[] = [];
  for (const r of rows) {
    if (
      r.kind === "scan" &&
      (r.scan.uncertaintyMs > 100 ||
        r.scan.cutoffMs > r.ms ||
        r.scan.acquired.some((a) => a.committedMs > r.ms))
    )
      invalid.add("scan-clock");
    if (r.kind === "effect") {
      const e = r.effect;
      const claim = scans
        .find((s) => s.invocationId === e.invocationId)
        ?.acquired.find((a) => a.taskRunId === e.taskRunId);
      const index = effects.push(e) - 1;
      const reasons = [];
      if (
        claim &&
        (r.ms < claim.committedMs || (e.fireMs !== null && e.fireMs < claim.committedMs))
      )
        reasons.push("before-commit");
      if (e.consumer && (!e.messageSeq || e.admissionMs === null || e.fireMs === null))
        reasons.push("missing-link");
      if (
        (e.fireMs ?? 0) > r.ms ||
        (e.admissionMs ?? 0) > r.ms ||
        (e.admissionMs !== null && (e.fireMs === null || e.admissionMs < e.fireMs))
      )
        reasons.push("fire-order");
      if ((e.owningRunId && runs.has(e.owningRunId)) || (e.consumer && runs.has(e.consumer.runId)))
        reasons.push("foreground-run");
      if (reasons.length) {
        invalid.add("effect-binding");
        disputedEffects.add(index);
        disputes.push({ index, trackerSeq: r.seq, reasons });
      }
    }
  }
  const assessment =
    "rate" in m
      ? assessOccurrence(p.scheduled, scans, effects, {
          arm: m.arm,
          originMs: m.tickOriginMs,
          scansComplete: complete("scanner"),
          effectsComplete: complete("tracker"),
          disputedEffects,
        })
      : null;
  if (assessment) {
    if (assessment.exposure !== "valid") invalid.add("exposure");
    if (assessment.unassigned.length) invalid.add("unassigned");
    if (assessment.counts.duplicates || assessment.items.some((i) => i.incorrectAnswer))
      stops.add("integrity");
  }
  const settlements = rows.flatMap((r) => (r.kind === "effect" ? [r.ms] : []));
  const scheduled = {
    ...counts(assessment?.items ?? []),
    settlements,
    disputes,
    latency: tails(
      assessment?.items.map((i) => {
        const index = i.effectIndices[0],
          due = p.scheduled.find((s) => s.id === i.id)?.dueMs;
        const ms = index === undefined ? undefined : settlements[index];
        return i.useful && due !== undefined && ms !== undefined ? ms - due : null;
      }) ?? [],
    ),
  };
  const end = "rate" in m ? m.durationMs : m.horizonMs;
  const foreground = stats(client.items, end);
  if ((scheduled.percent ?? 0) > 1) stops.add("scheduled");
  if ((foreground.percent ?? 0) > 1) stops.add("chat");
  const depth = rows.filter((r) => r.kind === "depth");
  // Keep every observation. Repetition is invalid and disagreement
  // withholds only the decisions that depend on this timestamp.
  const samples = new Map<number, number | null>();
  for (const { ms, outstanding } of depth) {
    const prior = samples.get(ms);
    if (prior !== undefined) invalid.add("depth");
    samples.set(ms, prior === undefined || prior === outstanding ? outstanding : null);
  }
  let growth = 0;
  for (let t = 0; t <= p.last + 120000; t += 30000) {
    const n = samples.get(t),
      prev = samples.get(t - 30000);
    if (n === undefined) invalid.add("depth");
    growth = n != null && prev != null && n - prev >= 5 ? growth + 1 : 0;
    if (growth >= 3) stops.add("growth");
  }
  const drain = samples.get(p.last + 120000);
  if (drain == null) invalid.add("drain");
  else if (drain) stops.add("backlog");
  const cohorts =
    "rate" in m
      ? [120000, 180000, 240000].map((delta) => {
          const tick = m.tickOriginMs + delta;
          return {
            tick,
            before: stats(
              client.items.filter((i) => i.plannedMs >= tick - 30000 && i.plannedMs < tick),
              30000,
              tick - 30000,
            ),
            after: stats(
              client.items.filter((i) => i.plannedMs >= tick && i.plannedMs < tick + 30000),
              30000,
              tick,
            ),
            scheduled: counts(
              assessment?.items.filter((i) =>
                p.scheduled.some((s) => s.id === i.id && s.scheduledFor === tick),
              ) ?? [],
            ),
          };
        })
      : [];
  return {
    exit: invalid.size ? 2 : stops.size ? 1 : 0,
    invalid: [...invalid],
    stops: [...stops],
    window: m.window,
    arm: m.arm,
    host: m.host,
    scope: "shared contention only",
    candidateDigest: m.candidateDigest,
    fixtureDigest: m.fixtureDigest,
    layout: m.layout,
    roles: m.roles,
    endMs: p.endMs,
    drainAtMs: p.last + 120000,
    sessions: {
      planned: client.pairs.length,
      incomplete: client.pairs.filter((i) => !i.successfulPairs).length,
      successful: client.pairs.filter((i) => i.successfulPairs).length,
      blocked: client.pairs.filter((i) => i.blockedTurns).length,
      locked: client.pairs.filter((i) => i.lockedTurns).length,
    },
    coverage,
    peak: p.peak,
    ...client,
    foreground,
    orgs: ["A", "B"].map((org) => ({
      org,
      chat: stats(
        client.items.filter((i) => i.org === org),
        end,
      ),
      scheduled: org === "A" ? scheduled : counts([]),
    })),
    assessment,
    scheduled,
    cohorts,
    depth,
    drain,
  };
}
export function evaluate(manifest: Manifest, records: Iterable<RecordV1 | null>): Report {
  return summarize(manifest, records);
}
