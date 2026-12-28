import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { currentBootId } from "./boot-id.js";
import {
  liveRows,
  macOrphanProcesses,
  type OrphanProcesses,
  orphanVerdict,
  reapOrphans,
} from "./exec/mac-orphans.js";
import { digest } from "./exec/operation-types.js";
import type { TrustedLaunchIdentity } from "./exec/operation-worker.js";
import { type HostProcessRecord, readSweepProcesses } from "./services/host-launcher.js";
import { writePrivate } from "./state.js";
export interface SettlementProof {
  fence: string;
  evidence: { bootId: string; operationIds: string[] };
}
/** Only a later boot settles /8 work; on the same boot the answer is false. */
export type SettlementResult = false | { proof: "reboot"; bootId: string };
const bootUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Unlike the current guardian, the old worker only recorded the wall clock
// immediately after spawn. Recover comparable start times from boot-relative ticks.
function linuxProcesses(): OrphanProcesses {
  const hz = Number(
    execFileSync("/usr/bin/getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 2000 }),
  );
  // /proc/uptime truncates to centiseconds. Use the lower bound of the boot
  // epoch so rounding cannot make a just-spawned leader look newer than its launch.
  const wall = Date.now();
  const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
  const elapsed = Date.now() - wall;
  const origin = wall - 1000 * uptime - 10;
  if (!(elapsed >= 0 && elapsed <= 50 && uptime > 0 && Number.isSafeInteger(hz) && hz > 0))
    throw Error("Missing process clock");
  return {
    ...macOrphanProcesses,
    async list() {
      // An enumerated PID can disappear before stat. Only a fresh, complete
      // snapshot can establish absence, including children born during the race.
      for (let attempt = 1; ; attempt++) {
        try {
          return linuxSnapshot(origin, hz);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 4 || (code !== "ESRCH" && code !== "ENOENT")) throw error;
        }
      }
    },
  };
}
function linuxSnapshot(origin: number, hz: number) {
  const rows = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readFileSync(`/proc/${name}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") continue;
    const ppid = Number(fields[1]),
      pgid = Number(fields[2]),
      sid = Number(fields[3]),
      ticks = Number(fields[19]);
    if (!fields[0] || ![ppid, pgid, sid, ticks].every(Number.isSafeInteger))
      throw Error("Incomplete process table");
    // A member may move to another group within the detached launch session.
    rows.push({
      pid: Number(name),
      ppid,
      pgid: sid,
      startMs: Math.floor(origin + (ticks * 1000) / hz),
    });
  }
  return rows;
}

// A legacy host record can identify a process but cannot certify its durable queue.
// Even a verified exit here never produces an operation or placement acknowledgement.
export async function reapLegacyHosts(
  dir: string,
  processes: OrphanProcesses = macOrphanProcesses,
  inspect = readSweepProcesses,
) {
  let files: string[];
  try {
    files = readdirSync(dir).filter(
      (file) => file.endsWith(".json") && DEVICE_SERVICE_ID_RE.test(file.slice(0, -5)),
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!files.length) return true;
  const rows = liveRows(await processes.list()),
    commands = inspect();
  const matches = [];
  for (const file of files) {
    const record = JSON.parse(evidence(join(dir, file))) as HostProcessRecord;
    const { pid, pgid, token, startMs } = record;
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      pid === process.pid ||
      pgid !== pid ||
      !Number.isSafeInteger(startMs) ||
      !/^[0-9a-f]{32}$/.test(token)
    )
      continue;
    if (
      !rows.some((r) => r.pid === pid && r.pgid === pid && r.startMs === startMs) ||
      !commands.some((r) => r.pid === pid && r.text.includes(token))
    )
      continue;
    matches.push({ identity: { pid, token, launchedAtMs: startMs }, admitBeforeMs: startMs });
  }
  const exits = await reapOrphans(processes, matches);
  return matches.length === files.length && exits.every(Boolean);
}
function evidence(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.nlink !== 1)
    throw Error("Untrusted legacy evidence");
  return readFileSync(path, "utf8");
}

interface OldEntry {
  ref: { instanceId: string; operationId: string; instanceGeneration: string };
  hash: string;
  state: string;
  admitBeforeMs: number;
  identity?: TrustedLaunchIdentity;
  output?: { locator: unknown; state: string };
}
interface Inventory {
  version: number;
  entries: OldEntry[];
  transaction?: {
    revision: number;
    deviceId: string;
    generation: string;
    predecessor: string;
    id: string;
  };
}
function inventory(text: string, device: string) {
  const journal = JSON.parse(text) as Inventory;
  const ids = new Set<string>();
  if (journal.version !== 1 || !Array.isArray(journal.entries))
    throw Error("Invalid cleanup inventory");
  const tx = journal.transaction;
  if (!tx && text !== JSON.stringify({ version: 1, entries: [] })) throw Error("Unbound inventory");
  if (
    tx &&
    (tx.deviceId !== device ||
      !tx.generation ||
      !tx.id ||
      !Number.isSafeInteger(tx.revision) ||
      tx.revision < 1)
  )
    throw Error("Invalid cleanup transaction");
  for (const e of journal.entries) {
    const ref = e.ref;
    if (
      ref?.instanceId !== device ||
      !ref.instanceGeneration ||
      typeof ref.operationId !== "string" ||
      !ref.operationId ||
      ids.has(ref.operationId) ||
      !e.hash ||
      !Number.isSafeInteger(e.admitBeforeMs)
    )
      throw Error("Invalid cleanup identity");
    ids.add(ref.operationId);
  }
  return journal;
}
/** The process table the /8 recovery reads on `platform`. */
export function legacyProcessTable(platform: NodeJS.Platform): OrphanProcesses {
  return platform === "linux" ? linuxProcesses() : macOrphanProcesses;
}

/**
 * What the original /8 journal launched that may still run here, read-only: each entry a settlement
 * would reap must have a launch identity whose process (leader and group) is provably gone. A
 * journal that cannot be read as trusted evidence, or a process table that cannot be read, is
 * reported too. Never signals and never writes; an absent journal leaves nothing.
 *
 * Known gap, accepted (2026-12-19): a /8 descendant that left the leader's session (setsid,
 * daemonizing) is not seen here, on Linux or macOS, so "gone" can be wrong on the same boot.
 * Unlike {@link settleLegacyOperations} (a later boot only), this gate runs only after the
 * deployment revoked the credential: a surviving process cannot use it, and only local cleanup is
 * affected. The /8 journal records no boot id, so failing closed would block the logout forever;
 * no boot witness is added.
 */
export async function legacyWorkLeft(
  dir: string,
  deviceId: string,
  platform: NodeJS.Platform,
  processes?: OrphanProcesses,
): Promise<string[]> {
  const path = join(dir, `operation-journal-${digest(deviceId)}.json`);
  let journal: { version?: unknown; entries?: unknown };
  try {
    journal = JSON.parse(evidence(path)) as typeof journal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [`the /8 journal ${path} cannot be verified (${(error as Error).message})`];
  }
  if (journal?.version !== 1 || !Array.isArray(journal.entries))
    return [`the /8 journal ${path} cannot be verified`];
  const live = (journal.entries as Partial<OldEntry>[]).filter((e) =>
    ["running", "completed", "unknown"].includes(String(e?.state)),
  );
  if (live.length === 0) return [];
  let rows: Awaited<ReturnType<OrphanProcesses["list"]>>;
  try {
    rows = await (processes ?? legacyProcessTable(platform)).list();
  } catch (error) {
    return [`the processes of the /8 journal cannot be checked (${(error as Error).message})`];
  }
  const left: string[] = [];
  for (const e of live) {
    const id = String(e.ref?.operationId ?? "?");
    const identity = e.identity;
    const known =
      identity !== undefined &&
      Number.isSafeInteger(identity.pid) &&
      identity.pid > 1 &&
      Number.isSafeInteger(e.admitBeforeMs);
    if (!known || orphanVerdict(identity, e.admitBeforeMs as number, rows) !== "gone")
      left.push(`/8 operation ${id} may still run`);
  }
  return left;
}

/**
 * Why /8 work settles only after a restart, on Linux and macOS alike. The /8 worker spawned
 * `bash -c` detached and recorded only pid, token and launch time: no cgroup, no pid namespace it
 * could be bound to (bubblewrap's is unrecorded, and an outside-sandbox command had none), no
 * guardian exit receipt, and on macOS no descendant record from while the leader lived. A
 * descendant that left the session (setsid, daemonizing) and was reparented keeps no link to the
 * leader, and the upgraded device usually looks long after the leader died, so no same-boot
 * process table proves the whole tree gone.
 */
export const LEGACY_RESTART_PENDING =
  "Commands the earlier device program (protocol 8) started on this computer ran without " +
  "process containment, so their exit cannot be confirmed while this boot lasts. Restart this " +
  "computer to finish settling them with the deployment.";

function isValidSettlementInput(
  credential: string,
  fence: string,
  bootId: string | undefined,
  owed: SettlementProof["evidence"] | undefined,
): bootId is string {
  return (
    Boolean(credential) &&
    Boolean(fence) &&
    Boolean(bootId) &&
    bootUuid.test(bootId as string) &&
    Boolean(owed) &&
    bootUuid.test((owed as SettlementProof["evidence"]).bootId) &&
    Array.isArray((owed as SettlementProof["evidence"]).operationIds) &&
    new Set((owed as SettlementProof["evidence"]).operationIds).size ===
      (owed as SettlementProof["evidence"]).operationIds.length
  );
}

function entryMatchesPrior(e: OldEntry, old: OldEntry | undefined, generation: string): boolean {
  if (!old) return e.ref.instanceGeneration === generation;
  if (old.hash !== e.hash || JSON.stringify(old.ref) !== JSON.stringify(e.ref)) return false;
  if (old.identity && e.identity && JSON.stringify(old.identity) !== JSON.stringify(e.identity)) {
    return false;
  }
  return true;
}

function verifyLegacyJournalChain(
  path: string,
  deviceId: string,
): { byId: Map<string, OldEntry>; prior: Map<string, OldEntry> } | undefined {
  const text = evidence(path);
  const floor = evidence(`${path}.rollback`);
  const current = inventory(text, deviceId);
  const previous = inventory(floor, deviceId);
  const decision = JSON.parse(evidence(`${path}.decision`));
  const tx = current.transaction;
  const outputs = current.entries.flatMap((e) =>
    e.output ? [{ ref: e.ref, locator: e.output.locator, state: e.output.state }] : [],
  );
  if (
    !tx ||
    tx.predecessor !== digest(floor) ||
    tx.revision !== (previous.transaction?.revision ?? 0) + 1 ||
    decision.version !== 1 ||
    decision.candidate !== digest(text) ||
    decision.predecessor !== tx.predecessor ||
    JSON.stringify(decision.transaction) !== JSON.stringify(tx) ||
    JSON.stringify(decision.outputs) !== JSON.stringify(outputs)
  ) {
    return undefined;
  }
  const byId = new Map(current.entries.map((e) => [e.ref.operationId, e]));
  const prior = new Map(previous.entries.map((e) => [e.ref.operationId, e]));
  for (const e of current.entries) {
    if (!entryMatchesPrior(e, prior.get(e.ref.operationId), tx.generation)) return undefined;
  }
  return { byId, prior };
}

function isReapableLegacyIdentity(
  identity: TrustedLaunchIdentity | undefined,
): identity is TrustedLaunchIdentity & { launchedAtMs: number } {
  return Boolean(
    identity?.token &&
      Number.isSafeInteger(identity.pid) &&
      identity.pid > 1 &&
      identity.pid !== process.pid &&
      identity.launchedAtMs &&
      Number.isSafeInteger(identity.launchedAtMs) &&
      identity.launchedAtMs > 0,
  );
}

function collectLegacyCandidates(
  operationIds: readonly string[],
  byId: Map<string, OldEntry>,
  prior: Map<string, OldEntry>,
  before: Awaited<ReturnType<OrphanProcesses["list"]>>,
  platform: "linux" | "darwin",
) {
  const candidates = [];
  const seen = new Set<number>();
  const ambiguous = new Set<number>();
  const maxElapsedMs = platform === "linux" ? 1000 : 2000;
  for (const id of operationIds) {
    const e = byId.get(id);
    const old = prior.get(id);
    if (!e || !old || !["running", "completed", "unknown"].includes(e.state)) continue;
    const identity = e.identity ?? old.identity;
    if (!isReapableLegacyIdentity(identity)) continue;
    if (seen.has(identity.pid)) ambiguous.add(identity.pid);
    seen.add(identity.pid);
    const leader = before.find((row) => row.pid === identity.pid && !row.exiting);
    if (leader) {
      const elapsed = identity.launchedAtMs - leader.startMs;
      // ps truncates to whole seconds. Linux boot and start ticks each lose a fraction of a second.
      if (
        leader.pgid !== identity.pid ||
        (platform === "darwin" && leader.sid !== identity.pid) ||
        elapsed < 0 ||
        elapsed >= maxElapsedMs
      ) {
        continue;
      }
    }
    candidates.push({ id, identity, admitBeforeMs: e.admitBeforeMs });
  }
  return { items: candidates.filter((c) => !ambiguous.has(c.identity.pid)), seen };
}

/**
 * Read cleanup identity only. Never restore requests, results or authority. Only a later boot
 * proves /8 work gone (`reboot`). On the same boot this returns false: with operations owed, once
 * the journal validates, it stops what it can prove ours and reports {@link LEGACY_RESTART_PENDING}
 * through `onPending`; with only host debt owed (no operations), it reports the same at once.
 */
export async function settleLegacyOperations(
  dir: string,
  deviceId: string,
  platform: NodeJS.Platform,
  proof: SettlementProof,
  credential: string,
  processes?: OrphanProcesses,
  onPending?: (message: string) => void,
): Promise<SettlementResult> {
  const { fence, evidence: owed } = proof;
  const bootId = currentBootId();
  if (!isValidSettlementInput(credential, fence, bootId, owed)) return false;
  const path = join(dir, `operation-journal-${digest(deviceId)}.json`);
  // Only the authenticated server chooses the original enrollment and snapshots
  // all its debt. A reboot requires no journal access and cannot replay a queue.
  if (bootId.toLowerCase() !== owed.bootId.toLowerCase()) {
    const result = { proof: "reboot", bootId } as const;
    writePrivate(
      `${path}.settled`,
      JSON.stringify({
        deviceId,
        enrollment: digest(credential),
        fence,
        originalBoot: owed.bootId,
        ...result,
      }),
    );
    return result;
  }
  if (!owed.operationIds.length) {
    // only host debt: the legacy host records settle only after a reboot as well
    onPending?.(LEGACY_RESTART_PENDING);
    return false;
  }
  const verified = verifyLegacyJournalChain(path, deviceId);
  if (!verified || (platform !== "linux" && platform !== "darwin")) return false;
  // The journal is the original one: its owed work stays pending until a later boot.
  onPending?.(LEGACY_RESTART_PENDING);
  const table = processes ?? (platform === "linux" ? linuxProcesses() : macOrphanProcesses);
  const snapshot = async () => {
    const rows = await table.list();
    if (
      platform === "darwin" &&
      liveRows(rows).some((row) => !Number.isSafeInteger(row.sid) || !row.sid)
    ) {
      throw Error("Missing Darwin session evidence");
    }
    return rows;
  };
  const before = await snapshot();
  const { items, seen } = collectLegacyCandidates(
    owed.operationIds,
    verified.byId,
    verified.prior,
    before,
    platform,
  );
  if (!items.length) return false;
  // Stop what is still provably ours. Revalidate the exact leader on every freeze snapshot and
  // never acquire a new leader after the first inspection, even when the PID has been recycled.
  // A stop proves nothing: a descendant may have left the session unobserved.
  const starts = new Map(before.map((r) => [r.pid, r.startMs]));
  await reapOrphans(
    {
      ...table,
      async list() {
        const rows = await snapshot();
        for (const row of rows) {
          if (seen.has(row.pid) && row.startMs !== starts.get(row.pid)) {
            throw Error("Legacy leader changed");
          }
        }
        return rows;
      },
    },
    items,
  );
  return false;
}
