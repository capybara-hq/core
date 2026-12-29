import { isDeepStrictEqual } from "node:util";
import type { ClientRecord, RecordV1, Session, StreamRecord } from "./contract.ts";

type Source = "live" | "draft" | "replay" | "final" | "late";
interface Step {
  text: string;
  first: { ms: number; source: Source } | null;
  lastMs: number | null;
  largestGapMs: number;
  missingThrough: number;
  tails: { offset: number; text: string }[];
  finalReceipt?: { ms: number; source: Source };
  appliedStopReason?: string;
  input?: number;
}
type Fields = Record<string, unknown>;
interface Event {
  type: string;
  run: string | null;
  payload: Fields;
}

function requireWire(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid synthetic stream evidence");
}
function fields(value: unknown): Fields {
  requireWire(value && typeof value === "object" && !Array.isArray(value));
  return value as Fields;
}
function index(value: unknown): number {
  requireWire(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function name(value: unknown): string {
  requireWire(typeof value === "string" && value.length);
  return value;
}

// One instance per fresh conversation, shared by both turns and both responses.
export class StreamState {
  conversation: string;
  connection: StreamRecord | null = null;

  decoder = new TextDecoder("utf-8", { fatal: true });
  buffer = "";
  cursor = 0;
  pending = new Map<number, Event>();
  seen = new Map<number, Fields>();
  replays = 0;
  superseded = 0;
  ended = false;
  users = new Set<number>();
  runs = new Map<string, Map<number, Step>>();
  answeredRuns = new Set<string>();
  // Application may lag receipt while an earlier durable event is missing.
  appliedTerminals = new Map<string, { ms: number; seq: number }>();
  terminals = new Map<string, { ms: number; success: boolean }>();
  records: ClientRecord[] = [];
  // Server-only terminal evidence never enters the client timeline.
  durableOnlyTerminals = new Set<string>();
  readyAtAdmission = new Map<number, string>();
  constructor(conversation: string) {
    this.conversation = conversation;
  }
  step(run: string, n: number): Step {
    let steps = this.runs.get(run);
    if (!steps) {
      steps = new Map();
      this.runs.set(run, steps);
    }
    let step = steps.get(n);
    if (!step) {
      step = {
        text: "",
        first: null,
        lastMs: null,
        largestGapMs: 0,
        missingThrough: 0,
        tails: [],
      };
      steps.set(n, step);
    }
    return step;
  }
}

function extend(
  step: Step,
  offset: number,
  text: string,
  ms: number,
  source: Source,
  final = false,
) {
  if (step.finalReceipt) {
    requireWire(step.text.startsWith(text, offset) && offset + text.length <= step.text.length);
    return;
  }
  if (offset > step.text.length) {
    step.tails.push({ offset, text });
    step.missingThrough = Math.max(step.missingThrough, offset + text.length);
    return;
  }
  const overlap = step.text.slice(offset, offset + text.length);
  requireWire(text.startsWith(overlap));
  if (final) {
    requireWire(text.startsWith(step.text));
    for (const tail of step.tails) {
      requireWire(
        tail.offset + tail.text.length <= text.length && text.startsWith(tail.text, tail.offset),
      );
    }
  }
  if (text.length > overlap.length) {
    step.first ??= { ms, source };
    if (step.lastMs !== null) step.largestGapMs = Math.max(step.largestGapMs, ms - step.lastMs);
    step.lastMs = ms;
    step.text += text.slice(overlap.length);
  }
  if (final) step.tails = [];
  if (step.tails.length) {
    step.tails.sort((a, b) => b.offset - a.offset);
    let tail = step.tails.at(-1);
    while (tail && tail.offset <= step.text.length) {
      const shared = step.text.slice(tail.offset, tail.offset + tail.text.length);
      requireWire(tail.text.startsWith(shared));
      step.text += tail.text.slice(shared.length);
      step.tails.pop();
      tail = step.tails.at(-1);
    }
  }
  if (!step.tails.length) step.missingThrough = 0;
  if (final) step.finalReceipt = { ms, source };
}

type Fact =
  | { kind: "consumption"; userSeq: number }
  | { kind: "answer"; text: string }
  | { kind: "terminal"; success: boolean };
function emit(s: StreamState, row: StreamRecord, run: string, fact: Fact) {
  const { version, producer, window, conversation, turn, ms, seq } = row;
  s.records.push({ version, producer, window, conversation, turn, ms, seq, run, ...fact });
}

// Record observed text in wire order. Only contiguous application can prove consumption.
function receiveAnswer(s: StreamState, row: StreamRecord, run: string, p: Fields) {
  requireWire(Array.isArray(p.content));
  const text = p.content
    .map((block) => {
      const b = fields(block);
      if (b.type !== "text") return "";
      requireWire(typeof b.text === "string");
      return b.text;
    })
    .join("");
  const step = s.step(run, index(p.step));
  requireWire(!step.finalReceipt);
  extend(
    step,
    0,
    text,
    row.ms,
    row.attempt === 2 && s.readyAtAdmission.get(row.turn) !== row.connection ? "replay" : "final",
    true,
  );
  if (p.stopReason === "end_turn") {
    // Task 1 joins by run. Two candidate answers would make that join ambiguous.
    requireWire(!s.answeredRuns.has(run));
    s.answeredRuns.add(run);
    emit(s, row, run, { kind: "answer", text });
  }
}

function apply(s: StreamState, event: Event, now: StreamRecord) {
  const { type, run, payload: p } = event;
  if (type === "user_message") s.users.add(s.cursor);
  if (!run) return;
  if (type === "run_finished" || type === "run_failed" || type === "run_aborted")
    s.appliedTerminals.set(run, { ms: now.ms, seq: now.seq });
  if (type === "model_call") {
    const request = fields(p.request);
    const user = index(request.absorbedUpToSeq);
    const step = s.step(run, index(p.step));
    if (step.appliedStopReason) return;
    delete step.input;
    if (s.users.has(user) && index(request.fromSeq) <= user && user <= index(request.toSeq)) {
      step.input = user;
    }
  }
  if (type === "assistant_message") {
    s.step(run, index(p.step)).appliedStopReason = name(p.stopReason);
  }
  if (type === "run_finished" && p.reason === "completed") {
    const user = index(p.consumedUpToSeq);
    const steps = Array.from(s.runs.get(run)?.values() ?? []).filter(
      (step) => step.appliedStopReason,
    );
    if (steps.length === 1 && steps[0]?.appliedStopReason === "end_turn" && steps[0].input === user)
      emit(s, now, run, { kind: "consumption", userSeq: user });
  }
}

function durable(s: StreamState, row: StreamRecord, id: string | undefined, data: Fields) {
  const seq = index(data.seq);
  requireWire(seq > 0 && id === String(seq) && data.conversationId === s.conversation);
  if (s.seen.has(seq)) {
    requireWire(isDeepStrictEqual(s.seen.get(seq), data));
    s.replays++;
    return;
  }
  const type = name(data.type);
  const run = data.runId === null ? null : name(data.runId);
  const payload = fields(data.payload);
  s.seen.set(seq, data);
  s.pending.set(seq, { type, run, payload });
  if (type === "assistant_message") {
    requireWire(run);
    receiveAnswer(s, row, run, payload);
  }
  // Receipt is observable immediately. Proof of consumption waits for the contiguous log.
  if (type === "run_finished" || type === "run_failed" || type === "run_aborted") {
    requireWire(run && !s.terminals.has(run));
    const success = type === "run_finished" && payload.reason === "completed";
    s.terminals.set(run, { ms: row.ms, success });
    emit(s, row, run, { kind: "terminal", success });
  }
  for (let next = s.pending.get(s.cursor + 1); next; next = s.pending.get(s.cursor + 1)) {
    s.cursor++;
    s.pending.delete(s.cursor);
    apply(s, next, row);
  }
}

function parse(s: StreamState, raw: string, row: StreamRecord) {
  const lines = raw.split("\n");
  const event = lines
    .find((l) => l.startsWith("event:"))
    ?.slice(6)
    .trim();
  if (!event) return;
  const body = lines
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trimStart())
    .join("\n");
  let data: Fields;
  try {
    data = fields(JSON.parse(body));
  } catch {
    throw new Error("Invalid synthetic stream data");
  }
  if (event === "event") {
    durable(
      s,
      row,
      lines
        .find((l) => l.startsWith("id:"))
        ?.slice(3)
        .trim(),
      data,
    );
  } else if (event === "closed" || event === "error") {
    if (event === "closed" && data.reason === "superseded") s.superseded++;
    s.ended = true;
  } else if (event === "draft" || (event === "delta" && data.delta === "text")) {
    requireWire(typeof data.text === "string");
    // Only durable events replay. Drafts and live deltas have distinct frame types.
    let source: Source;
    if (event === "draft") source = "draft";
    else if (s.readyAtAdmission.has(row.turn)) source = "live";
    else source = "late";
    extend(
      s.step(name(data.runId), index(data.step)),
      event === "draft" ? 0 : index(data.offset),
      data.text,
      row.ms,
      source,
    );
  }
}

export function reduceFrame(
  state: StreamState,
  bytes: Uint8Array,
  receivedMs: number,
): StreamState {
  requireWire(state.connection && !state.ended);
  const row = { ...state.connection, ms: receivedMs };
  state.buffer += state.decoder.decode(bytes, { stream: true });
  const frames = state.buffer.split(/\r?\n\r?\n/);
  state.buffer = frames.pop() ?? "";
  for (const raw of frames) {
    requireWire(!state.ended);
    parse(state, raw.replaceAll("\r\n", "\n"), row);
  }
  return state;
}

// Input is the client ledger for this session plus optional server/transport records.
// Expand a single fragment into consecutive facts without ties in Task 1's client order.
export function reconcileStream(session: Session, rows: Iterable<RecordV1>): StreamState {
  const s = new StreamState(session.conversation);
  let previous = -Infinity;
  let ms = -Infinity;
  let attempts = 0;
  const ids = new Set<string>();
  for (const row of rows) {
    if (
      row.kind === "durable-terminal" &&
      row.window === session.window &&
      row.conversation === session.conversation &&
      row.success
    )
      s.durableOnlyTerminals.add(row.run);
    if (row.producer !== "client") continue;
    requireWire(
      row.conversation === session.conversation &&
        row.window === session.window &&
        Number.isSafeInteger(row.seq) &&
        row.seq > previous &&
        row.ms >= ms,
    );
    previous = row.seq;
    ms = row.ms;
    if (row.kind === "ack202" || row.kind === "admission") {
      if (row.kind === "admission" && s.connection && !s.ended)
        s.readyAtAdmission.set(row.turn, s.connection.connection);
      s.records.push({ ...row });
      continue;
    }
    requireWire("connection" in row);
    if (row.kind === "connection-open") {
      attempts++;
      requireWire(
        !s.connection &&
          !ids.has(row.connection) &&
          row.attempt === attempts &&
          attempts <= 2 &&
          (row.lastEventId ?? row.after) === s.cursor,
      );
      ids.add(row.connection);
      s.connection = row;
      s.ended = false;
      continue;
    }
    requireWire(
      s.connection &&
        s.connection.connection === row.connection &&
        s.connection.attempt === row.attempt,
    );
    if (row.kind === "connection-end") {
      s.connection = null;
      s.decoder = new TextDecoder("utf-8", { fatal: true });
      s.buffer = "";
      continue;
    }
    const bytes = Buffer.from(row.base64, "base64");
    requireWire(bytes.toString("base64") === row.base64);
    s.connection = row;
    reduceFrame(s, bytes, row.ms);
  }
  for (const run of s.terminals.keys()) s.durableOnlyTerminals.delete(run);
  s.records.forEach((row, i) => {
    row.seq = i + 1;
  });
  return s;
}
