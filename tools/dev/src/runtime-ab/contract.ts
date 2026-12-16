import type { Effect, Scan } from "./occurrence.ts";
import type { summarize } from "./report.ts";

export interface Limits {
  sseSlots: number;
  postSlots: number;
  maxLateMs: number;
  postCancelMs?: number;
  postReleaseGraceMs?: number;
  streamLingerMs?: number;
}

export interface Session {
  window: string;
  conversation: string;
  firstPlanMs: number;
  cutoffMs: number;
  firstAnswer: string;
  secondAnswer: string | null;
}

export interface FirstMatch {
  terminalReceiptMs: number;
  firstVerifiedMs: number;
  verifiedSeq: number;
}

// All client evidence, including usable POST admission, shares one observation sequence.
export interface ClientObservation {
  version: 1;
  producer: "client";
  window: string;
  conversation: string;
  turn: 1 | 2;
  ms: number;
  seq: number;
}

export type ClientRecord = ClientObservation &
  (
    | { kind: "admission"; socket?: string }
    | { kind: "cancel" | "cancel-ack"; socket: string }
    | { kind: "ack202"; userSeq: number }
    | { kind: "consumption"; run: string; userSeq: number }
    | { kind: "answer"; run: string; text: string }
    | { kind: "terminal"; run: string; success: boolean }
  );

// Server observations have their own sequence and cannot establish client eligibility.
export interface DurableTerminal {
  version: 1;
  producer: "server";
  window: string;
  conversation: string;
  seq: number;
  ms: number;
  kind: "durable-terminal";
  run: string;
  success: boolean;
}

// One socket identifier per physical lifetime, including idle retention.
export interface TransportRecord {
  version: 1;
  producer: "transport";
  window: string;
  seq: number;
  ms: number;
  socket: string;
  account: string;
  replica: string;
  pool: "sse" | "post";
  kind: "acquire" | "idle" | "close";
}

export type RecordV1 = ClientRecord | DurableTerminal | TransportRecord | StreamRecord | Evidence;

export type StreamRecord = ClientObservation & {
  connection: string;
  attempt: 1 | 2;
} & (
    | { kind: "connection-open"; after: number; lastEventId?: number }
    | { kind: "stream-bytes"; base64: string }
    | { kind: "connection-end" }
  );

export type Producer =
  | "client"
  | "transport"
  | "server"
  | "provider"
  | "scanner"
  | "tracker"
  | "queue";
export interface Binding {
  id: string;
  account: string;
  org: "A" | "B";
  conversation: string;
  userSeq: number;
  run: string;
  job: string;
  attempt: number;
}
// ms is event time on the mapped synthetic clock. A script records provider
// completion, a result records backend reconciliation and a span records its end.
type Evidence = { version: 1; window: string; ms: number; seq: number } & (
  | { producer: Producer; kind: "footer"; fromMs: number; drops: number; conversation?: never }
  | { producer: "queue"; kind: "depth"; outstanding: number }
  | { producer: "scanner"; kind: "scan"; scan: Scan }
  | { producer: "tracker"; kind: "effect"; effect: Effect }
  | ({
      producer: "server";
      kind: "result";
      outcome: "success" | "failed" | "aborted" | "pending" | "refused";
      answer: string | null;
    } & Binding)
  | ({
      producer: "provider";
      kind: "script";
      marker: string;
      digest: string;
      gapMs: number;
      chunks: number;
      initialMs: number;
      actualMs: number | null;
    } & Binding)
  | ({
      producer: "server";
      kind: "span";
      name: "pickup" | "providerWait" | "processor" | "lock" | "lease" | "maintenance";
      startMs: number;
      uncertaintyMs: number;
    } & Binding)
);
export type Report = ReturnType<typeof summarize>;
