import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { currentBootId } from "./boot-id.js";
import { macOrphanProcesses, type OrphanProcesses, reapOrphans } from "./exec/mac-orphans.js";
import { digest } from "./exec/operation-types.js";
import type { TrustedLaunchIdentity } from "./exec/operation-worker.js";
import { writePrivate } from "./state.js";
export interface SettlementProof {
  fence: string;
  evidence: { bootId: string; operationIds: string[] };
}
interface Member {
  pid: number;
  sid: number;
  pgid: number;
  state: string;
}
function member(pid: number): Member | undefined {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const sid = Number(fields[3]),
      pgid = Number(fields[2]);
    if (!Number.isSafeInteger(sid) || !Number.isSafeInteger(pgid) || !fields[0])
      throw Error("Incomplete process table");
    return { pid, sid, pgid, state: fields[0] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
// Legacy Linux identities have no start ticks. Check one whole process table, including
// detached sessions and groups whose leaders exited. Never signal an ambiguous PID.
function sessionsGone(ids: Set<number>) {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const m = member(Number(name));
    if (
      m &&
      m.state !== "Z" &&
      m.state !== "X" &&
      (ids.has(m.sid) || ids.has(m.pgid) || ids.has(m.pid))
    )
      return false;
  }
  return true;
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
  stop?: { outcome: string };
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
/** Read cleanup identity only. Never restore requests, results or authority. */
export async function settleLegacyOperations(
  dir: string,
  deviceId: string,
  platform: NodeJS.Platform,
  proof: SettlementProof,
  credential: string,
  processes: OrphanProcesses = macOrphanProcesses,
) {
  const { fence, evidence: owed } = proof;
  if (
    !fence ||
    !credential ||
    !owed?.bootId ||
    owed.bootId !== currentBootId() ||
    !owed.operationIds?.length ||
    new Set(owed.operationIds).size !== owed.operationIds.length
  )
    return false;
  const path = join(dir, "operation-journal-" + digest(deviceId) + ".json");
  const text = evidence(path),
    floor = evidence(path + ".rollback");
  const current = inventory(text, deviceId),
    previous = inventory(floor, deviceId);
  const decisionBytes = evidence(path + ".decision");
  const decision = JSON.parse(decisionBytes);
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
  )
    return false;
  const byId = new Map(current.entries.map((e) => [e.ref.operationId, e]));
  const prior = new Map(previous.entries.map((e) => [e.ref.operationId, e]));
  // The original writer commits consumption before identity or exit. A one-sided
  // record cannot establish the history of an operation selected by the server.
  if (owed.operationIds.some((id) => !byId.has(id) || !prior.has(id))) return false;
  for (const e of current.entries) {
    const old = prior.get(e.ref.operationId);
    if (
      old
        ? old.hash !== e.hash ||
          JSON.stringify(old.ref) !== JSON.stringify(e.ref) ||
          (old.identity &&
            e.identity &&
            JSON.stringify(old.identity) !== JSON.stringify(e.identity))
        : e.ref.instanceGeneration !== tx.generation
    )
      return false;
  }
  const mac = new Map<string, { identity: TrustedLaunchIdentity; admitBeforeMs: number }>();
  const linux = new Set<number>();
  let verified = true;
  for (const journal of [current, previous]) {
    for (const entry of journal.entries) {
      if (
        !entry.identity &&
        (entry.state === "completed" ||
          entry.stop?.outcome === "stopped" ||
          entry.stop?.outcome === "already-exited")
      )
        continue;
      if (
        journal === previous &&
        !entry.identity &&
        entry.state === "consumed" &&
        entry.ref.operationId &&
        (byId.get(entry.ref.operationId)?.identity ||
          byId.get(entry.ref.operationId)?.state === "completed")
      )
        continue;
      const identity = entry.identity;
      if (
        !["running", "unknown", "consumed", "completed"].includes(entry.state) ||
        !identity?.token ||
        !Number.isSafeInteger(identity.pid) ||
        identity.pid <= 1 ||
        identity.pid === process.pid ||
        !Number.isSafeInteger(entry.admitBeforeMs)
      ) {
        verified = false;
        continue;
      }
      if (platform === "darwin") {
        if (!Number.isSafeInteger(identity.launchedAtMs) || (identity.launchedAtMs ?? 0) <= 0) {
          verified = false;
          continue;
        }
        mac.set(identity.pid + "-" + identity.launchedAtMs, {
          identity,
          admitBeforeMs: entry.admitBeforeMs,
        });
      } else if (platform === "linux") {
        if (!Number.isSafeInteger(identity.launchedAtMs) || (identity.launchedAtMs ?? 0) <= 0)
          verified = false;
        linux.add(identity.pid);
      } else return false;
    }
  }
  if (linux.size && !sessionsGone(linux)) return false;
  if (mac.size && !(await reapOrphans(processes, [...mac.values()])).every(Boolean)) return false;
  if (
    !verified ||
    evidence(path + ".decision") !== decisionBytes ||
    evidence(path) !== text ||
    evidence(path + ".rollback") !== floor
  )
    return false;
  // A retry revalidates the inventory, boot and live exits before renewing this exact receipt.
  writePrivate(
    path + ".settled",
    JSON.stringify({
      deviceId,
      enrollment: digest(credential),
      fence,
      bootId: owed.bootId,
      operationIds: [...owed.operationIds].sort(),
      candidate: decision.candidate,
    }),
  );
  return true;
}
