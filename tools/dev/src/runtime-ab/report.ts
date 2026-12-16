import { budget, observedPeak } from "./budget.ts";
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
      name: one("providerWait", "processor", "lock", "lease", "maintenance"),
    }),
  ],
]);
for (const kind of ["acquire", "idle", "close"])
  rules.set(
    kind,
    row("transport", kind, { pool: one("post", "sse"), socket: id, account: id, replica: id }),
  );

// Validate raw order before conversation filtering or derived client sequence numbering.
function collect(m: Manifest, source: Iterable<RecordV1>, end: number, invalid: Set<string>) {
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
  for (const r of source) {
    const state = states.get(r?.producer);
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
      continue;
    }
    if (
      state.drops !== null ||
      state.seq + 1 !== r.seq ||
      state.ms > r.ms ||
      r.ms < -2000 ||
      r.ms > end
    )
      state.complete = false;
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
    rows,
    complete: (p: Producer) => states.get(p)?.complete === true,
  };
}

export function punctuality(errors: (number | null)[]) {
  const samples = errors.filter((e) => e !== null);
  const within = samples.filter((e) => Math.abs(e) <= 50).length;
  const beyond = samples.filter((e) => Math.abs(e) > 250).length;
  return {
    eligible: errors.length,
    omissions: errors.length - samples.length,
    within,
    beyond,
    percent: errors.length ? (100 * within) / errors.length : null,
    valid: !beyond && samples.length === errors.length && 100 * within >= 99 * errors.length,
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
function inspectFrames(rows: RecordV1[], o: Offer) {
  let buffer = "";
  for (const r of rows) {
    if (r.kind === "connection-end") buffer = "";
    if (r.kind !== "stream-bytes") continue;
    buffer += Buffer.from(r.base64, "base64").toString("latin1");
    const frames = buffer.replaceAll("\r\n", "\n").split("\n\n");
    buffer = frames.pop() ?? "";
    valid(buffer.length <= 262144);
    for (const frame of frames) {
      if (!frame || frame === ": heartbeat") continue;
      const parts = /^(?:id: *(\d+)\n)?event: *(\w+)\ndata: *([^\n]+)$/.exec(frame);
      valid(parts?.[2] && parts[3]);
      const data = JSON.parse(parts[3]);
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
        if (data.type === "user_message")
          valid(data.payload.text === `AB-${o.marker.slice(3, 9)}-${r.turn}`);
      } else valid(transient.get(parts[2])?.(data));
    }
  }
}
type Kind<K extends string> = Extract<RecordV1, { kind: K }>;
function same(a: Binding, b: Binding) {
  return (
    a.id === b.id &&
    a.account === b.account &&
    a.org === b.org &&
    a.conversation === b.conversation &&
    a.userSeq === b.userSeq &&
    a.run === b.run &&
    a.job === b.job &&
    a.attempt === b.attempt
  );
}
function indexRows(rows: RecordV1[], offers: Offer[], invalid: Set<string>) {
  const conversations = new Map(offers.map((o) => [o.conversation, [] as RecordV1[]]));
  const sockets = new Map<string, RecordV1[]>();
  const ids = new Map(offers.map((o) => [o.id, o]));
  const used = new Set<string>();
  const runs = new Set<string>(),
    jobs = new Set<string>();
  for (const r of rows) {
    if (r.kind === "footer") continue;
    if (r.producer === "transport") {
      const events = sockets.get(r.socket) ?? [];
      events.push(r);
      sockets.set(r.socket, events);
    }
    if ("conversation" in r) {
      const bucket = conversations.get(r.conversation);
      if (!bucket) invalid.add("conversation");
      else bucket.push(r);
      if ("turn" in r && !ids.has(`${r.conversation}/${r.turn}`)) invalid.add("turn");
      if ("id" in r) {
        const o = ids.get(r.id);
        if (!o || o.account !== r.account || o.org !== r.org || o.conversation !== r.conversation)
          invalid.add("binding");
        if (r.kind === "result") {
          if (runs.has(r.run) || jobs.has(r.job)) invalid.add("identity");
          runs.add(r.run);
          jobs.add(r.job);
        }
      }
    }
  }
  function socket(key: string, o: Offer, pool: string) {
    const events = sockets.get(key);
    const start = events?.[0];
    const close = events?.find((r) => r.kind === "close");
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
    return { start: start.ms, end: close?.ms ?? Infinity };
  }
  return { conversations, socket, used, sockets, runs };
}

// Both checks consume records in order. A later parse failure cannot undo
// an earlier verified admission. Search only on the exceptional path.
function readPrefix(first: Offer, input: RecordV1[]) {
  function read(rows: RecordV1[]) {
    inspectFrames(rows, first);
    return reconcileStream(first, rows);
  }
  try {
    return { state: read(input), damaged: false };
  } catch {
    let good = 0,
      bad = input.length,
      state = read([]);
    while (good + 1 < bad) {
      const n = Math.floor((good + bad) / 2);
      try {
        state = read(input.slice(0, n));
        good = n;
      } catch {
        bad = n;
      }
    }
    return { state, damaged: true };
  }
}

function chat(
  m: Manifest,
  offers: Offer[],
  rows: RecordV1[],
  complete: (p: Producer) => boolean,
  invalid: Set<string>,
  stops: Set<string>,
) {
  const { conversations, socket, used, sockets, runs } = indexRows(rows, offers, invalid);
  const opens: (number | null)[] = [],
    sends: (number | null)[] = [],
    reconnects: number[] = [];
  const pairs = [];
  const items = [];
  const byId = new Map(offers.map((o) => [o.id, o]));
  for (const first of offers) {
    if (first.turn !== 1) continue;
    const group = conversations.get(first.conversation) ?? [];
    const wire = group.filter((r): r is StreamRecord => "connection" in r);
    let previousEnd: number | null = null;
    let lifetime: null | { start: number; end: number } = null;
    let initial: number | null = null;
    for (const r of wire) {
      if (r.kind === "connection-open") {
        lifetime = socket(r.connection, first, "sse");
        if (lifetime) {
          if (lifetime.start > r.ms || r.ms >= first.cutoffMs) invalid.add("open-horizon");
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
        if (
          r.ms > first.cutoffMs ||
          (lifetime && lifetime.end > Math.min(first.cutoffMs, r.ms) + 2000)
        )
          invalid.add("linger");
        lifetime = null;
      } else if (r.ms >= first.cutoffMs) invalid.add("stream-cutoff");
    }
    if (lifetime) invalid.add("missing-end");
    opens.push(initial);
    const input = group.filter(
      (r) => r.producer === "client" && r.kind !== "cancel" && r.kind !== "cancel-ack",
    );
    const { state, damaged } = readPrefix(first, input);
    if (damaged) invalid.add("wire");
    const pair = assessPair(first, state.records, m.limits);
    if (first.secondAnswer) {
      pairs.push({ conversation: first.conversation, ...pair });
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
      if (o.turn === 1) sends.push(a ? a.ms - o.plannedMs : null);
      else if (pair.eligibleMs !== null) sends.push(pair.timingSampleMs);
      const results = group.filter(
        (r): r is Kind<"result"> => r.kind === "result" && r.id === o.id,
      );
      const result = results[0];
      const scripts = group.filter(
        (r): r is Kind<"script"> => r.kind === "script" && r.id === o.id,
      );
      const script = scripts[0];
      const spans = group.filter((r): r is Kind<"span"> => r.kind === "span" && r.id === o.id);
      if (results.length > 1) stops.add("duplicate");
      if (result?.outcome === "refused" && ack) invalid.add("refused-ack");
      if (result?.outcome === "success" && result.answer === null) stops.add("integrity");
      if (
        (!a && (result || script || spans.length)) ||
        (a && !result) ||
        results.length > 1 ||
        (ack && ack.userSeq !== result?.userSeq)
      )
        invalid.add("result");
      if (result && a && result.ms < a.ms) invalid.add("result-time");
      if (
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
            script.ms < (a?.ms ?? 0)))
      )
        invalid.add("script");
      for (const span of spans)
        if (!result || !same(span, result) || span.ms < span.startMs) invalid.add("span");
      const expected = o.turn === 1 ? first.firstAnswer : first.secondAnswer;
      if (results.some((r) => r.answer !== null && r.answer !== expected)) stops.add("integrity");
      const timedOut = !!a && (!ack || ack.ms > a.ms + 15000) && result?.outcome !== "refused";
      const cancels = turn.filter((r) => r.kind === "cancel" || r.kind === "cancel-ack");
      const [cancel, confirmation] = cancels;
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
        const life = socket(a.socket ?? "", o, "post");
        if (!life || life.start !== a.ms || a.ms >= o.cutoffMs || (ack && life.end < ack.ms))
          invalid.add("post-lifetime");
        if (
          life &&
          ((timedOut && life.end > a.ms + 15000 && !cancel) ||
            (confirmation?.ms ?? cancel?.ms ?? life.start) > life.end)
        )
          invalid.add("cancel");
        if (life && timedOut && life.end > a.ms + 17000) {
          invalid.add("release");
          stops.add("release");
        }
      }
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
      if (answers.some((r) => r.text !== expected)) stops.add("integrity");
      const match = o.turn === 1 ? pair.firstCorrelation : pair.completion;
      const receipt =
        match?.terminalReceiptMs ?? facts.find((r) => r.kind === "terminal")?.ms ?? null;
      const success =
        !!match &&
        match.firstVerifiedMs < o.cutoffMs &&
        result?.outcome === "success" &&
        result.answer === expected &&
        !timedOut;
      const witnessed =
        (timedOut && complete("client")) ||
        results.some((r) => r.outcome !== "success") ||
        facts.some((r) => r.kind === "terminal" && !r.success);
      const known =
        (!damaged || !!match) &&
        complete("client") &&
        (!a || (!!result && complete("server") && complete("provider") && complete("transport")));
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
        replays: state.replays,
        superseded: state.superseded,
        gaps: state.pending.size,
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
          ms: s.uncertaintyMs <= 100 ? s.ms - s.startMs : null,
        })),
        useful: witnessed ? false : known ? success : null,
      });
    }
  }
  if (used.size !== sockets.size) invalid.add("unbound-socket");
  const open = punctuality(opens),
    send = punctuality(sends);
  if (!open.valid) invalid.add("open");
  if (!send.valid) invalid.add("send");
  items.sort((a, b) => a.plannedMs - b.plannedMs);
  return { items, pairs, open, send, reconnects, runs };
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
    censored: items.filter((i) => i.receipt === null).length,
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

export function summarize(m: Manifest, records: Iterable<RecordV1>) {
  const p = plan(m);
  const invalid = new Set<string>(),
    stops = new Set<string>();
  const { coverage, rows, complete } = collect(m, records, p.endMs, invalid);
  let observed = null;
  try {
    observed = observedPeak(rows);
    if (observed.post.global > m.limits.postSlots || observed.sse.global > m.limits.sseSlots)
      invalid.add("capacity");
  } catch {
    invalid.add("transport");
  }
  if (p.exit) invalid.add("budget");
  const { runs, ...client } = chat(m, p.offers, rows, complete, invalid, stops);
  const scans = rows.flatMap((r) => (r.kind === "scan" ? [r.scan] : []));
  const effects = rows.flatMap((r) => (r.kind === "effect" ? [r.effect] : []));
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
      if (
        claim &&
        (r.ms < claim.committedMs || (e.fireMs !== null && e.fireMs < claim.committedMs))
      )
        invalid.add("effect-binding");
      if (e.consumer && (!e.messageSeq || e.admissionMs === null || e.fireMs === null))
        invalid.add("effect-binding");
      if (
        (e.fireMs ?? 0) > r.ms ||
        (e.admissionMs ?? 0) > r.ms ||
        (e.fireMs !== null && e.admissionMs !== null && e.admissionMs < e.fireMs) ||
        (e.consumer && runs.has(e.consumer.runId))
      )
        invalid.add("effect-binding");
    }
  }
  const assessment =
    "rate" in m
      ? assessOccurrence(p.scheduled, scans, effects, {
          arm: m.arm,
          originMs: m.tickOriginMs,
          scansComplete: complete("scanner"),
          effectsComplete: complete("tracker"),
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
  const samples = new Map(depth.map((r) => [r.ms, r.outstanding]));
  if (samples.size !== depth.length) invalid.add("depth");
  let growth = 0;
  for (let t = 0; t <= p.last + 120000; t += 30000) {
    const n = samples.get(t),
      prev = samples.get(t - 30000);
    if (n === undefined) invalid.add("depth");
    growth = n !== undefined && prev !== undefined && n - prev >= 5 ? growth + 1 : 0;
    if (growth >= 3) stops.add("growth");
  }
  const drain = samples.get(p.last + 120000);
  if (drain === undefined) invalid.add("drain");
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
      successful: client.pairs.filter((i) => i.successfulPairs).length,
      blocked: client.pairs.filter((i) => i.blockedTurns).length,
      locked: client.pairs.filter((i) => i.lockedTurns).length,
    },
    coverage,
    peak: p.peak,
    observed,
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
export function evaluate(manifest: Manifest, records: Iterable<RecordV1>): Report {
  return summarize(manifest, records);
}
