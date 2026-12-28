import type { Binding, Producer, RecordV1 } from "../contract.ts";

export type Rule = (v: unknown) => boolean;
export type Shape = Record<string, Rule>;
export type Kind<K extends string> = Extract<RecordV1, { kind: K }>;

export const one =
  (...allowed: unknown[]): Rule =>
  (v) =>
    allowed.includes(v);

export const number =
  (min = 0, max = 86400000): Rule =>
  (v) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

export const time = number(-86400000);
export const count = number();
export const positive = number(1);

export const id: Rule = (v) =>
  typeof v === "string" &&
  /^[a-zA-Z0-9_-]{1,64}$/.test(v) &&
  !/cookie|auth|session|credential|secret|bearer|token|password|^sk-|^cap_/i.test(v);

export const digest: Rule = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const marker: Rule = (v) => typeof v === "string" && /^AB-(?:S\d{2}|\d{6}-[12])$/.test(v);
export const answer: Rule = (v) =>
  typeof v === "string" && v.length === 160 && marker(v.replace(/x+$/, ""));

export const nullable =
  (rule: Rule): Rule =>
  (v) =>
    v === null || rule(v);

export const list =
  (rule: Rule, max = 64): Rule =>
  (v) =>
    Array.isArray(v) && v.length <= max && v.every(rule);

export function shape(fields: Shape, optional: Shape = {}): Rule {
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

export function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid synthetic evidence");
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

export const row = (producer: Producer, kind: string, fields: Shape, optional?: Shape) =>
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

export const rules = new Map<string, Rule>([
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

for (const kind of ["acquire", "idle", "close"]) {
  rules.set(
    kind,
    row("transport", kind, { pool: one("post", "sse"), socket: id, account: id, replica: id }),
  );
}

// Restrict the reducer's general SSE dialect to the synthetic, single-step fixture.
export const payloads = new Map<string, Rule>([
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

export const transient = new Map<string, Rule>([
  ["delta", shape({ ...partial, offset: count, delta: one("text") })],
  ["draft", shape(partial, { thinking: one(""), tools: list(id, 0) })],
  ["closed", shape({ reason: id })],
  ["error", shape({ reason: id })],
  ["heartbeat", shape({})],
]);

export function same(a: Binding, b: Binding, allowRetry = false) {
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

export function isStreamInput(record: RecordV1) {
  return (
    record.producer === "client" &&
    record.kind !== "footer" &&
    record.kind !== "cancel" &&
    record.kind !== "cancel-ack"
  );
}
