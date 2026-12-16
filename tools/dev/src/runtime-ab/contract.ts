export interface Limits {
  sseSlots: number;
  postSlots: number;
  maxLateMs: number;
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
    | { kind: "admission" }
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

export type RecordV1 = ClientRecord | DurableTerminal;
