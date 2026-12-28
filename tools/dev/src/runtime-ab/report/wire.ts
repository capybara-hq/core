import type { RecordV1, StreamRecord } from "../contract.ts";
import { reconcileStream } from "../stream.ts";
import type { Offer } from "../trace.ts";
import { id, nullable, one, payloads, positive, shape, transient, valid } from "./schema.ts";

export interface FrameStart {
  startSeq: number;
  startPosition: number;
}

export interface FrameOrigin {
  turn: number;
  seq: number;
  position: number;
  startSeq: number;
  startPosition: number;
  run: string | null;
  ms: number;
  type: string;
  userSeq: number | null;
}

interface InspectState {
  admitted: Map<number, number>;
  seen: Set<number>;
  origins: FrameOrigin[];
  interrupted: (FrameStart & { text: string }) | null;
  buffer: string;
  pendingStart: FrameStart | null;
}

// A truncated synthetic header is allowed on disconnect. Never discard arbitrary data.
function truncatedHeader(buffer: string) {
  if (!buffer) return true;
  if ("id: ".startsWith(buffer) || /^id: [1-9]\d*$/.test(buffer)) return true;
  const head = /^id: [1-9]\d*\n/.exec(buffer);
  if (head) return "event: event\ndata: ".startsWith(buffer.slice(head[0].length));
  return [...transient.keys()].some((k) => `event: ${k}\ndata: `.startsWith(buffer));
}

function computePendingStart(
  bufferLength: number,
  frameCount: number,
  carried: FrameStart | null,
  seq: number,
): FrameStart | null {
  if (!bufferLength) return null;
  if (frameCount === 0 && carried) return carried;
  return { startSeq: seq, startPosition: frameCount };
}

function handleConnectionEnd(
  state: InspectState,
  r: Extract<StreamRecord, { kind: "connection-end" }>,
) {
  valid(state.interrupted === null);
  if (!truncatedHeader(state.buffer)) {
    // Only an exact prefix of a validated resumed event can justify a
    // partial data line. Never feed that prefix into the next decoder.
    valid(r.attempt === 1 && state.buffer.startsWith("id: "));
    valid(state.pendingStart);
    state.interrupted = { ...state.pendingStart, text: state.buffer };
  }
  state.pendingStart = null;
  state.buffer = "";
}

function processEventFrame(
  state: InspectState,
  r: Extract<StreamRecord, { kind: "stream-bytes" }>,
  o: Offer,
  frame: string,
  data: Record<string, unknown>,
  start: FrameStart,
): FrameStart | null {
  valid(
    shape({
      seq: positive,
      conversationId: one(o.conversation),
      type: id,
      runId: nullable(id),
      payload: () => true,
    })(data) && payloads.get(data.type as string)?.(data.payload),
  );
  let resolvedStart = start;
  if (state.interrupted !== null && r.attempt === 2 && frame.startsWith(state.interrupted.text)) {
    // Retain the original start without exposing or reusing partial bytes.
    resolvedStart = {
      startSeq: state.interrupted.startSeq,
      startPosition: state.interrupted.startPosition,
    };
    state.interrupted = null;
  }
  const seq = data.seq as number;
  // Task 3 verifies structural equality before applying any duplicate.
  if (state.seen.has(seq)) return null;
  state.seen.add(seq);
  if (data.type === "user_message") {
    const payload = data.payload as { text: unknown };
    valid(data.runId === null && payload.text === `AB-${o.marker.slice(3, 9)}-${r.turn}`);
  } else {
    valid(data.runId !== null);
  }
  return resolvedStart;
}

function processStreamFrame(
  state: InspectState,
  r: Extract<StreamRecord, { kind: "stream-bytes" }>,
  o: Offer,
  position: number,
  frame: string,
  carried: FrameStart | null,
) {
  if (!frame || frame === ": heartbeat") return;
  const parts = /^(?:id: *(\d+)\n)?event: *(\w+)\ndata: *([^\n]+)$/.exec(frame);
  valid(parts?.[2] && parts[3]);
  const data = JSON.parse(parts[3]);
  let start: FrameStart =
    position === 0 && carried ? carried : { startSeq: r.seq, startPosition: position };
  if (parts[2] === "event") {
    const resolved = processEventFrame(state, r, o, frame, data, start);
    if (resolved === null) return;
    start = resolved;
  } else {
    valid(transient.get(parts[2])?.(data));
  }
  if (parts[2] === "event" || data.runId) {
    const send = state.admitted.get(r.turn);
    valid(send !== undefined && send < start.startSeq);
    state.origins.push({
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

export function inspectFrames(rows: RecordV1[], o: Offer, final: boolean): FrameOrigin[] {
  const state: InspectState = {
    admitted: new Map<number, number>(),
    seen: new Set<number>(),
    origins: [],
    interrupted: null,
    buffer: "",
    pendingStart: null,
  };
  for (const r of rows) {
    if (r.kind === "admission") state.admitted.set(r.turn, r.seq);
    if (r.kind === "connection-end") handleConnectionEnd(state, r);
    if (r.kind !== "stream-bytes") continue;
    state.buffer += Buffer.from(r.base64, "base64").toString("latin1");
    const frames = state.buffer.replaceAll("\r\n", "\n").split("\n\n");
    state.buffer = frames.pop() ?? "";
    valid(state.buffer.length <= 262144);
    const carried = state.pendingStart;
    state.pendingStart = computePendingStart(state.buffer.length, frames.length, carried, r.seq);
    for (const [position, frame] of frames.entries()) {
      processStreamFrame(state, r, o, position, frame, carried);
    }
  }
  if (final) valid(state.interrupted === null);
  return state.origins;
}

function recoverMaxGood<T>(
  count: number,
  tryCandidate: (n: number) => T,
): { good: number; last: T | undefined } {
  let good = 0;
  let bad = count + 1;
  let last: T | undefined;
  while (good + 1 < bad) {
    const n = Math.floor((good + bad) / 2);
    try {
      last = tryCandidate(n);
      good = n;
    } catch {
      bad = n;
    }
  }
  return { good, last };
}

function findFrameEndOffsets(bytes: Buffer): number[] {
  // Include a delimiter completed by a leading LF or CRLF when the
  // preceding fragment already contains the first line ending.
  const ends: number[] = [];
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] !== 10) continue;
    const prev = bytes[i - 1] === 13 ? i - 2 : i - 1;
    if (prev < 0 || bytes[prev] === 10) ends.push(i + 1);
  }
  return ends;
}

// Recover the longest validated prefix only on the exceptional path.
// A complete SSE frame is a unit of proof even inside a larger byte row.
export function readPrefix(first: Offer, input: RecordV1[]) {
  function read(rows: RecordV1[]) {
    const origins = inspectFrames(rows, first, rows === input);
    return { state: reconcileStream(first, rows), origins };
  }
  try {
    return { ...read(input), damaged: false };
  } catch {
    const fallback = read([]);
    const prefixRecovery = recoverMaxGood(input.length - 1, (n) => read(input.slice(0, n)));
    let state = prefixRecovery.last ?? fallback;
    const index = prefixRecovery.good;
    const row = input[index];
    if (row?.kind === "stream-bytes") {
      const bytes = Buffer.from(row.base64, "base64");
      if (bytes.toString("base64") === row.base64) {
        const ends = findFrameEndOffsets(bytes);
        const partialRecovery = recoverMaxGood(ends.length, (n) =>
          read([
            ...input.slice(0, index),
            { ...row, base64: bytes.subarray(0, ends[n - 1]).toString("base64") },
          ]),
        );
        if (partialRecovery.last) state = partialRecovery.last;
      }
    }
    return { ...state, damaged: true };
  }
}

function lifecycleStage(type: unknown): number {
  if (type === "model_call") return 1;
  if (type === "assistant_message") return 2;
  return 3;
}

// Missing IDs may hide prerequisites, but can never reverse two observed
// stages. Only the stream reducer applies events and grants consumption.
export function invalidLifecycles(state: ReturnType<typeof reconcileStream>) {
  const stages = new Map<string, { stage: number; holes: number }>();
  const invalid = new Set<string>();
  let previous = 0;
  let holes = 0;
  for (const [seq, event] of [...state.seen].sort(([a], [b]) => a - b)) {
    holes += seq - previous - 1;
    previous = seq;
    if (typeof event.runId !== "string") continue;
    const run = event.runId;
    const prior = stages.get(run) ?? { stage: 0, holes: 0 };
    const stage = lifecycleStage(event.type);
    const failure = event.type === "run_failed" || event.type === "run_aborted";
    // A successful step needs a call and an answer. An abort may skip either.
    const missingStages = stage - prior.stage - 1;
    if (stage <= prior.stage || (!failure && missingStages > holes - prior.holes)) invalid.add(run);
    stages.set(run, { stage, holes });
  }
  return invalid;
}
