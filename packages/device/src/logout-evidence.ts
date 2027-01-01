import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE, deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { currentBootId } from "./boot-id.js";
import { connectionDir } from "./connections.js";
import { digest } from "./exec/operation-types.js";
import type { OperationRecord } from "./operations.js";
import { type CredentialPin, deviceDir } from "./state.js";

/**
 * One item a stop or settlement still owes; `settleable` when a settle-only session clears it.
 * `reportOnly`: it only waits to be reported to the deployment with this credential (a debt
 * report, the /8 settlement); no local work depends on it, so once the deployment revoked the
 * credential for good nothing can or needs to report it.
 */
export interface Outstanding {
  item: string;
  settleable: boolean;
  reportOnly?: true;
  /** Verified launcher exit with no remaining launcher record. Only local recovery can help. */
  receiptService?: string;
}

/** What the cold reader found: either list non-empty blocks logout. */
export interface Inspection {
  outstanding: Outstanding[];
  indeterminate: string[];
}

/** Where a run records the host services it launched (`<connection>/host-services-run`). */
export const HOST_RECORD_DIR_NAME = "host-services-run";

type Read = { text: string } | "absent" | { error: string };

/** Reads a regular file without following a link; never writes. */
function readFile(path: string): Read {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "absent" : { error: `${path}: ${(e as Error).message}` };
  }
  try {
    if (!fstatSync(fd).isFile()) return { error: `${path} is not a file` };
    return { text: readFileSync(fd, "utf8") };
  } catch (e) {
    return { error: `${path}: ${(e as Error).message}` };
  } finally {
    closeSync(fd);
  }
}

/** The names in a real directory (never a symlinked one); absent: []. */
function list(dir: string, found: Inspection): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) {
      found.indeterminate.push(`${dir} is not a directory`);
      return [];
    }
    return readdirSync(dir).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      found.indeterminate.push(`${dir}: ${(e as Error).message}`);
    return [];
  }
}

function parse(path: string, found: Inspection): unknown {
  const r = readFile(path);
  if (r === "absent") return undefined;
  if ("error" in r) {
    found.indeterminate.push(r.error);
    return undefined;
  }
  try {
    return JSON.parse(r.text);
  } catch {
    found.indeterminate.push(`${path} cannot be parsed`);
    return undefined;
  }
}

/** Whether the connection holds any store a run leaves (journal, placements, host records, debt). */
export function hasStores(machineDir: string, deviceId: string): boolean {
  const found: Inspection = { outstanding: [], indeterminate: [] };
  const conn = connectionDir(machineDir, deviceId);
  return (
    list(conn, found).some(
      (n) =>
        n.startsWith("operation-journal-") || n.startsWith("debt-") || n === HOST_RECORD_DIR_NAME,
    ) ||
    list(join(deviceDir(machineDir, deviceId), "placements"), found).length > 0 ||
    found.indeterminate.length > 0
  );
}

/**
 * Whether a journal entry was admitted in an earlier boot of this host than `boot` (the current
 * one): its processes cannot have survived the restart. An entry without a boot id, or an unknown
 * current boot, proves nothing.
 */
function earlierBoot(entry: { bootId?: unknown }, boot: string | undefined): boolean {
  return (
    typeof entry.bootId === "string" &&
    entry.bootId !== "" &&
    boot !== undefined &&
    boot !== "" &&
    entry.bootId.toLowerCase() !== boot.toLowerCase()
  );
}

/** Whether the journal retired `tag`: spent in its history or issued at or below its watermark. */
function retired(tag: string, spent: ReadonlySet<string>, watermark: number): boolean {
  if (spent.has(tag)) return true;
  const issued = deviceExecTagTime(tag);
  return issued !== null && issued <= watermark;
}

type OweFn = (item: string, settleable: boolean, reportOnly?: boolean) => void;

type JournalEntry = {
  tag?: string;
  bootId?: string;
  state?: string;
  stop?: { outcome?: string };
};

interface JournalSummary {
  entries: Map<string, JournalEntry>;
  spent: Set<string>;
  watermark: number;
}

function inspectRunRecord(
  machineDir: string,
  deviceId: string,
  record: OperationRecord | "absent" | "unreadable",
  found: Inspection,
  owe: OweFn,
): void {
  if (record === "unreadable") {
    found.indeterminate.push("the operation record cannot be read");
    return;
  }
  const run = record === "absent" ? undefined : record.run;
  if (run === undefined) {
    if (hasStores(machineDir, deviceId)) {
      owe("an earlier run of this connection was never reconciled", true);
    }
    return;
  }
  if (run.state === "running" || run.state === "crashed") {
    owe(`run ${run.id} has not stopped or been reconciled`, true);
  }
}

function inspectJournalFile(
  path: string,
  entries: Map<string, JournalEntry>,
  spent: Set<string>,
  boot: string | undefined,
  found: Inspection,
  owe: OweFn,
): number | undefined {
  const journal = parse(path, found) as
    | { entries?: JournalEntry[]; history?: unknown; watermark?: unknown }
    | undefined;
  if (journal === undefined) return undefined;
  if (!Array.isArray(journal.entries)) {
    found.indeterminate.push(`${path} has no entries`);
    return undefined;
  }
  if (Array.isArray(journal.history)) {
    for (const h of journal.history) {
      if (Array.isArray(h) && typeof h[0] === "string") spent.add(h[0]);
    }
  }
  for (const e of journal.entries) {
    if (typeof e.tag === "string") entries.set(e.tag, e);
    // work launched in an earlier boot of this host is gone: no process survives a reboot
    if (earlierBoot(e, boot)) continue;
    if (e.state === "running") owe(`command ${e.tag} may still run`, true);
    if (e.stop?.outcome === "cancel-pending") {
      owe(`the stop of command ${e.tag} is unconfirmed`, false);
    }
  }
  return typeof journal.watermark === "number" ? journal.watermark : undefined;
}

function inspectJournals(
  conn: string,
  names: readonly string[],
  boot: string | undefined,
  found: Inspection,
  owe: OweFn,
): JournalSummary {
  // the journal entries first: a stop control is judged together with its entry
  const entries = new Map<string, JournalEntry>();
  // tags the journal retired (pruned settled entries, kept spent in its history or below its
  // watermark)
  const spent = new Set<string>();
  let watermark = -1;
  for (const name of names) {
    if (!/^operation-journal-v9-[0-9a-f]+\.json$/.test(name)) continue;
    const nextWatermark = inspectJournalFile(join(conn, name), entries, spent, boot, found, owe);
    if (nextWatermark !== undefined) watermark = Math.max(watermark, nextWatermark);
  }
  return { entries, spent, watermark };
}

function inspectControlFile(
  path: string,
  name: string,
  journals: JournalSummary,
  boot: string | undefined,
  found: Inspection,
  owe: OweFn,
): void {
  const control = parse(path, found) as { tag?: string; stop?: string } | undefined;
  if (control?.stop !== "cancel-pending") return;
  // only a control under its own tag's name speaks for that tag (as the recovery checks)
  const tag =
    typeof control.tag === "string" && name === `operation-control-${digest(control.tag)}.json`
      ? control.tag
      : undefined;
  const entry = tag === undefined ? undefined : journals.entries.get(tag);
  // as the journal's recovery folds them: a stop the journal confirmed later wins over the
  // control's pending one (a reaped orphan settles in the journal only)
  if (entry !== undefined && (entry.stop?.outcome === "stopped" || earlierBoot(entry, boot))) {
    return;
  }
  // a retired tag: the journal pruned its settled entry before the control was removed
  if (
    entry === undefined &&
    tag !== undefined &&
    retired(tag, journals.spent, journals.watermark)
  ) {
    return;
  }
  owe(`the stop of command ${control.tag} is unconfirmed`, false);
}

function inspectConnectionEntries(
  conn: string,
  names: readonly string[],
  journals: JournalSummary,
  boot: string | undefined,
  found: Inspection,
  owe: OweFn,
): void {
  for (const name of names) {
    const path = join(conn, name);
    if (/^operation-control-[0-9a-f]+\.json$/.test(name)) {
      inspectControlFile(path, name, journals, boot, found, owe);
    } else if (/^debt-[0-9a-f]{64}$/.test(name)) {
      for (const file of list(path, found)) {
        if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
        const key = parse(join(path, file), found) as { pending?: unknown } | undefined;
        if (key?.pending) owe(`debt ${file.slice(0, 12)} is not reported`, true, true);
      }
    } else if (name === HOST_RECORD_DIR_NAME) {
      for (const file of list(path, found)) {
        if (file.endsWith(".json")) owe(`host launch ${file} may still run`, true);
      }
    }
  }
}

function inspectPlacements(
  machineDir: string,
  deviceId: string,
  found: Inspection,
  owe: OweFn,
): void {
  const placements = join(deviceDir(machineDir, deviceId), "placements");
  const errorsBeforeRecords = found.indeterminate.length;
  const records = new Set(
    list(join(connectionDir(machineDir, deviceId), HOST_RECORD_DIR_NAME), found),
  );
  const recordsReadable = found.indeterminate.length === errorsBeforeRecords;
  for (const file of list(placements, found)) {
    if (!file.endsWith(".json")) continue;
    const b = parse(join(placements, file), found) as
      | { pending?: string[]; stopping?: string[]; launch?: unknown }
      | undefined;
    if (b === undefined) continue;
    const service = file.slice(0, -5);
    const exited =
      (b.launch === "exited" || b.launch === "never") &&
      !records.has(file) &&
      DEVICE_SERVICE_ID_RE.test(service) &&
      recordsReadable;
    for (const id of new Set([...(b.pending ?? []), ...(b.stopping ?? [])])) {
      if (exited) {
        found.outstanding.push({
          item: `missing local stop receipt for service ${service}, tree ${JSON.stringify(id)}`,
          settleable: false,
          receiptService: service,
        });
      } else owe(`the stop of host tree ${id} (${file}) is owed`, true);
    }
    if (typeof b.launch === "object" && b.launch !== null) {
      owe(`the host launch of ${file} has no confirmed exit`, true);
    }
  }
}

/**
 * The cold reader: reads the connection's stores read-only without following links (command
 * journal and stop controls, pending stop tags and launches of host placements, host launch
 * records, debt keys, the legacy /8 settlement) and lists what is still owed. No repair, recovery
 * or write.
 */
export function inspectStores(
  machineDir: string,
  deviceId: string,
  record: OperationRecord | "absent" | "unreadable",
  boot: string | undefined = currentBootId(),
): Inspection {
  const found: Inspection = { outstanding: [], indeterminate: [] };
  const owe: OweFn = (item, settleable, reportOnly = false) =>
    found.outstanding.push({ item, settleable, ...(reportOnly && { reportOnly: true as const }) });
  const conn = connectionDir(machineDir, deviceId);
  inspectRunRecord(machineDir, deviceId, record, found, owe);
  const names = list(conn, found);
  const journals = inspectJournals(conn, names, boot, found, owe);
  inspectConnectionEntries(conn, names, journals, boot, found, owe);
  const legacy = legacyDependency(machineDir, deviceId);
  // a known dependency only waits for its report; a possible one is a store that cannot be read
  if (legacy === "known") {
    owe(
      "the original /8 credential still owes its settlement (it settles only after a restart: " +
        "restart this computer, then retry)",
      true,
      true,
    );
  } else if (legacy === "possible") {
    owe("the original /8 credential may still owe its settlement", true);
  }
  inspectPlacements(machineDir, deviceId, found, owe);
  return found;
}

/** {@link inspectStores} for the connection a logout pinned. */
export function inspectLogout(
  machineDir: string,
  pin: CredentialPin,
  record: OperationRecord | "absent" | "unreadable",
): Inspection {
  return inspectStores(machineDir, pin.deviceId, record);
}

/**
 * Whether the original /8 credential may still be needed: its operation journal exists without a
 * settlement record ("known"), or cannot be examined ("possible").
 */
export function legacyDependency(
  machineDir: string,
  deviceId: string,
): "none" | "known" | "possible" {
  const journal = join(
    connectionDir(machineDir, deviceId),
    `operation-journal-${digest(deviceId)}.json`,
  );
  const at = (path: string): "absent" | "present" | "unknown" => {
    try {
      lstatSync(path);
      return "present";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
    }
  };
  const owed = at(journal);
  if (owed === "absent") return "none";
  const settled = at(`${journal}.settled`);
  if (owed === "unknown" || settled === "unknown") return "possible";
  return settled === "present" ? "none" : "known";
}
