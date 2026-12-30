import type { LocalRestartChallenge } from "@capybara-hq/plugin-sdk";
import { type RestartCandidate, validateWork } from "./restart-evidence.js";

export type DeliveryChallenge = Extract<LocalRestartChallenge, { decisionId: string }> & {
  phase: "deliver";
};

export interface Delivery {
  decisionId: string;
  recordedAt: number;
  /** Indexed by the immutable candidate's sorted tree IDs. All rows advance atomically. */
  rows: boolean[];
}

export function decodeDelivery(d: Delivery, exitedAt: number, length: number): Delivery {
  const { decisionId, recordedAt, rows } = d;
  if (
    typeof decisionId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(decisionId) ||
    !Number.isSafeInteger(recordedAt) ||
    recordedAt < exitedAt ||
    !Array.isArray(rows) ||
    rows.length !== length ||
    !rows.every((value) => typeof value === "boolean" && value === rows[0])
  )
    throw Error("Invalid restart decision");
  return { decisionId, recordedAt, rows };
}

export function matchesDelivery(
  c: Extract<LocalRestartChallenge, { decisionId: string }>,
  candidate: RestartCandidate,
) {
  const work = validateWork({ ...c.work, machineId: c.machineId, bootId: c.bootId });
  return JSON.stringify(work) === JSON.stringify(validateWork(candidate));
}
