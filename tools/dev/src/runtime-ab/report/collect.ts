import type { Producer, RecordV1 } from "../contract.ts";
import type { Manifest } from "../trace.ts";
import { count, row, rules, time, valid } from "./schema.ts";

export interface ProducerState {
  producer: Producer;
  seq: number;
  ms: number;
  complete: boolean;
  fromMs: number | null;
  drops: number | null;
}

function initProducerStates(m: Manifest): Map<Producer, ProducerState> {
  const producers: Producer[] = ["client", "transport", "server", "provider", "queue"];
  if ("rate" in m) producers.push("scanner", "tracker");
  return new Map(
    producers.map((p) => [
      p,
      {
        producer: p,
        seq: 0,
        ms: -Infinity,
        complete: true,
        fromMs: null,
        drops: null,
      },
    ]),
  );
}

function markAllIncomplete(states: Map<Producer, ProducerState>) {
  for (const s of states.values()) s.complete = false;
}

function isValidRow(r: RecordV1, window: string): boolean {
  if (r.window !== window) return false;
  if (r.kind === "footer") {
    return row(r.producer, "footer", { fromMs: time, drops: count })(r);
  }
  return Boolean(rules.get(r.kind)?.(r));
}

function isSequenceDefect(state: ProducerState, r: RecordV1, end: number): boolean {
  return (
    state.drops !== null || state.seq + 1 !== r.seq || state.ms > r.ms || r.ms < -2000 || r.ms > end
  );
}

function applyValidRow(
  state: ProducerState,
  r: RecordV1,
  end: number,
  rows: RecordV1[],
  clientPrefix: number,
): number {
  let nextPrefix = clientPrefix;
  // The previous client row was only provisionally trusted. A tie at
  // the first defect excludes both rows, even across interleaved producers.
  if (state.complete && r.producer === "client" && r.seq === state.seq && r.ms === state.ms) {
    nextPrefix = Math.max(0, nextPrefix - 1);
  }
  if (isSequenceDefect(state, r, end)) state.complete = false;
  if (r.producer === "client" && r.kind !== "footer" && state.complete) {
    nextPrefix = rows.length + 1;
  }
  state.seq = r.seq;
  state.ms = r.ms;
  if (r.kind === "footer") {
    state.drops = r.drops;
    state.fromMs = r.fromMs;
    if (r.drops || r.fromMs > -2000 || r.ms !== end) state.complete = false;
  } else {
    rows.push(r);
  }
  return nextPrefix;
}

// Validate raw order before conversation filtering or derived client sequence numbering.
export function collect(
  m: Manifest,
  source: Iterable<RecordV1 | null>,
  end: number,
  invalid: Set<string>,
) {
  const states = initProducerStates(m);
  const rows: RecordV1[] = [];
  let clientPrefix = 0;

  for (const r of source) {
    if (!r) {
      invalid.add("input");
      markAllIncomplete(states);
      continue;
    }
    const state = states.get(r.producer);
    // Quarantine malformed input without erasing independent failures.
    if (!state || !isValidRow(r, m.window)) {
      invalid.add("input");
      if (state) state.complete = false;
      else markAllIncomplete(states);
      continue;
    }
    clientPrefix = applyValidRow(state, r, end, rows, clientPrefix);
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
