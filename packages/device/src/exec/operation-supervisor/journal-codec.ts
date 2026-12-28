import { SANDBOX_TAG_RE } from "@capybara-hq/plugin-sdk";
import { durableFs } from "../../state.js";
import { digest } from "../operation-types.js";
import {
  covered,
  type Decision,
  type Entry,
  type EntryOutput,
  HISTORY_LIMIT,
  type Journal,
  outputEvidence,
  prunable,
  type Spent,
  spent,
} from "./types.js";

export function syncPath(path: string): void {
  const fs = durableFs();
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeSynced(path: string, text: string): void {
  const fs = durableFs();
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function isValidTailBytes(tailBytes: number | undefined): boolean {
  if (tailBytes === undefined) return true;
  return Number.isSafeInteger(tailBytes) && tailBytes >= 0 && tailBytes <= 16 * 1024 * 1024;
}

function validateJournalEntries(entries: Entry[], ids: Set<string>): void {
  for (const entry of entries) {
    if (
      typeof entry.tag !== "string" ||
      !SANDBOX_TAG_RE.test(entry.tag) ||
      (entry.state === "running" && !entry.identity) ||
      !isValidTailBytes(entry.tailBytes) ||
      (entry.output && entry.output.locator.tag !== entry.tag)
    )
      throw Error("Invalid command tag or output length in journal");
    if (ids.has(entry.tag)) throw Error("Conflicting operation journal");
    ids.add(entry.tag);
  }
}

function validateJournalHistory(raw: Journal, ids: Set<string>): void {
  if (
    (raw.history?.length ?? 0) > HISTORY_LIMIT ||
    (raw.watermark !== undefined &&
      (!Number.isSafeInteger(raw.watermark) || raw.watermark < -1 || raw.watermark >= 2 ** 48))
  )
    throw Error("Invalid command history watermark");
  for (const [tag, record] of raw.history ?? []) {
    if (
      typeof tag !== "string" ||
      !SANDBOX_TAG_RE.test(tag) ||
      ids.has(tag) ||
      typeof record?.hash !== "string" ||
      (record.startedAt !== null && typeof record.startedAt !== "string")
    )
      throw Error("Invalid command history");
    ids.add(tag);
  }
}

export function parseJournal(text: string): Journal {
  const raw = JSON.parse(text) as Journal;
  if (raw.version !== 1 || !Array.isArray(raw.entries))
    throw Error("Unsupported operation journal");
  const ids = new Set<string>();
  validateJournalEntries(raw.entries, ids);
  validateJournalHistory(raw, ids);
  return raw;
}

export function validateCommitDecision(
  decision: Decision,
  next: Journal,
  prior: Journal,
  candidate: string,
  predecessor: string,
  deviceId: string,
): void {
  const tx = next.transaction;
  if (
    !tx ||
    tx.deviceId !== deviceId ||
    decision.version !== 1 ||
    JSON.stringify(decision.transaction) !== JSON.stringify(tx) ||
    decision.candidate !== digest(candidate) ||
    decision.predecessor !== digest(predecessor) ||
    tx.predecessor !== decision.predecessor ||
    tx.revision !== (prior.transaction?.revision ?? 0) + 1 ||
    JSON.stringify(decision.outputs) !== JSON.stringify(outputEvidence(next))
  )
    throw Error("Invalid operation commit evidence");
}

function validateOutputTransition(oldOutput: EntryOutput, nextOutput?: EntryOutput): void {
  if (
    !nextOutput ||
    nextOutput.locator.committed < oldOutput.locator.committed ||
    JSON.stringify({ ...nextOutput.locator, committed: 0 }) !==
      JSON.stringify({ ...oldOutput.locator, committed: 0 }) ||
    (oldOutput.state === "fault" && nextOutput.state !== "fault") ||
    (oldOutput.state === "complete" &&
      nextOutput.state !== "complete" &&
      nextOutput.state !== "fault") ||
    (oldOutput.expired && !nextOutput.expired) ||
    (oldOutput.cleaned && !nextOutput.cleaned)
  )
    throw Error("Commit would regress retained output");
}

function validateEntryTransition(
  old: Entry,
  entry: Entry | undefined,
  at: number | undefined,
  retained: (tag: string, record: Spent) => boolean,
): void {
  // a settled entry the successor pruned (judged at the successor's own commit time)
  if (!entry && at !== undefined && prunable(old, at) && retained(old.tag, spent(old))) return;
  if (
    !entry ||
    entry.tag !== old.tag ||
    entry.hash !== old.hash ||
    entry.machineId !== old.machineId ||
    entry.bootId !== old.bootId ||
    ((entry.tailBytes ?? 0) < (old.tailBytes ?? 0) &&
      (at === undefined || old.retainUntilMs > at)) ||
    (old.revoked && !entry.revoked) ||
    (old.tailFailed && !entry.tailFailed) ||
    (old.stop?.outcome === "stopped" && entry.stop?.outcome !== "stopped")
  )
    throw Error("Commit would regress an operation tombstone");
  if (old.output) validateOutputTransition(old.output, entry.output);
}

export function validateSuccessor(prior: Journal, next: Journal): void {
  const watermark = next.watermark ?? -1;
  if (watermark < (prior.watermark ?? -1)) throw Error("Commit would regress the tag watermark");
  const history = new Map(next.history);
  const retained = (tag: string, old: Spent) => {
    const current = history.get(tag);
    return current
      ? current.hash === old.hash && current.startedAt === old.startedAt
      : covered(tag, watermark);
  };
  const spentBefore = new Map(prior.history);
  for (const [tag, old] of spentBefore)
    if (!retained(tag, old)) throw Error("Commit would lose a command tag");
  const previous = new Set(prior.entries.map((e) => e.tag));
  for (const e of next.entries)
    if (!previous.has(e.tag) && (spentBefore.has(e.tag) || covered(e.tag, prior.watermark ?? -1)))
      throw Error("Commit would reuse a spent command tag");
  const entries = new Map(next.entries.map((e) => [e.tag, e]));
  const at = next.transaction?.at;
  for (const old of prior.entries) {
    validateEntryTransition(old, entries.get(old.tag), at, retained);
  }
}
