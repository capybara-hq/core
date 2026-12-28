import { createHmac } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Scale400Row } from "./capture.js";
import { digest, offers, requireEvidence } from "./common.js";

export type ControllerEvent = {
  source: "controller";
  phase: "admission" | "bootstrap" | "initialization" | "measurement" | "cleanup" | "publication";
  slot?: number;
  stage?: string;
  reason: string;
};

export type Failure =
  | ControllerEvent
  | { source: "worker"; slot: number; stage: string; reason: string };

export interface Scale400Snapshot {
  rows: Scale400Row[];
  stages: { slot: number; stage: string; barriers: string[] }[];
  failure?: Failure;
  controllerEvents: ControllerEvent[];
}

export function cleanupState(slot: number) {
  return { slot, acknowledged: false, released: false, errors: [] as string[] };
}

export type CleanupState = ReturnType<typeof cleanupState>;

export function syncDirectory(path: string) {
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export const checkpointFile = "scale400-diagnostic.json";
export const candidateFile = "scale400-candidate.json";

// Neither file alone certifies success. Only the controller can return the independent
// confirmation after both replacements and their directory syncs have succeeded.
export function publish(dir: string, record: unknown, file = checkpointFile) {
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
  const temp = join(dir, ".scale400.tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, join(dir, file));
    renamed = true;
    syncDirectory(dir);
    return bytes;
  } finally {
    if (!renamed) fs.rmSync(temp, { force: true });
  }
}

export function commitment(bytes: Buffer, confirmation: string) {
  return createHmac("sha256", confirmation).update(bytes).digest("hex");
}

export function classifyRows(rows: Scale400Row[]) {
  if (rows.some((r) => r.invalid.length)) return "invalid";
  if (rows.some((r) => r.shortages.length)) return "insufficient evidence";
  return rows.some((r) => r.misses.length) ? "observed miss" : "observed within budgets";
}

export function publishable(
  state: Scale400Snapshot & {
    size: number;
    cancelled: boolean;
    outputFailed: boolean;
    cleanup: CleanupState[];
  },
) {
  return (
    !state.failure &&
    !state.cancelled &&
    !state.outputFailed &&
    (state.size === 2 || state.size === 3) &&
    state.rows.length === state.size &&
    state.rows.every((r, i) => r.slot === i) &&
    state.cleanup.length === state.size &&
    state.cleanup.every((c, i) => c.slot === i && c.acknowledged && c.released && !c.errors.length)
  );
}

export function buildScale400Record(
  input: {
    size: number;
    revision: string;
    manifestSha256: string;
    baselineSha256: string;
    controlSha256: string;
    cancelled: boolean;
    outputFailed: boolean;
    state: Scale400Snapshot;
    cleanup: CleanupState[];
  },
  final = false,
) {
  const {
    size,
    revision,
    manifestSha256,
    baselineSha256,
    controlSha256,
    cancelled,
    outputFailed,
    state,
    cleanup,
  } = input;
  const uncertain = !final || !publishable({ ...state, size, cancelled, outputFailed, cleanup });
  const classification = uncertain ? "incomplete" : classifyRows(state.rows);
  return {
    kind: "scale400-diagnostic",
    size,
    revision,
    manifestSha256,
    baselineSha256,
    controlSha256,
    status: uncertain ? "incomplete" : "complete",
    classification,
    reconciliationRequired: uncertain,
    cancelled,
    outputFailed,
    streams: {
      steady: size * offers.steady.modelStreams,
      burst: size * offers.burst.modelStreams,
    },
    unmeasured: ["soak", "transition", "authority", "fairness"],
    ...state,
    cleanup: structuredClone(cleanup),
  };
}

export type Scale400Record = ReturnType<typeof buildScale400Record>;

/** Supply only the confirmation retained independently by the reservation owner. */
export async function readScale400(dir: string, confirmation?: string) {
  const bytes = await readFile(join(dir, checkpointFile));
  const record = JSON.parse(bytes.toString("utf8")) as Scale400Record;
  requireEvidence(
    record.kind === "scale400-diagnostic" &&
      record.status === "incomplete" &&
      record.reconciliationRequired === true &&
      record.classification === "incomplete",
    "checkpoint",
  );
  if (!confirmation || !digest(confirmation) || !publishable(record)) return record;
  try {
    const candidate = JSON.parse(await readFile(join(dir, candidateFile), "utf8"));
    if (
      candidate.kind !== "scale400-candidate" ||
      candidate.commitment !== commitment(bytes, confirmation)
    )
      return record;
  } catch {
    return record;
  }
  return {
    ...record,
    status: "complete",
    reconciliationRequired: false,
    classification: classifyRows(record.rows),
  };
}
