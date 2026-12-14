import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { macOrphanProcesses, type OrphanProcesses, reapOrphans } from "./exec/mac-orphans.js";
import { digest } from "./exec/operation-types.js";
import type { TrustedLaunchIdentity } from "./exec/operation-worker.js";

interface LegacySession {
  sid: number;
  start: number;
}
interface Member {
  pid: number;
  sid: number;
  start: number;
  state: string;
}
function member(pid: number): Member | undefined {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const sid = Number(fields[3]),
      start = Number(fields[19]);
    if (!Number.isSafeInteger(sid) || !Number.isSafeInteger(start))
      throw Error("Incomplete process table");
    return { pid, sid, start, state: fields[0] ?? "" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
function sessionMembers(sid: number) {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map((name) => member(Number(name)))
    .filter((m): m is Member => !!m && m.sid === sid && m.state !== "Z" && m.state !== "X");
}
/** No session leadership evidence means no signal. Never infer success from delivery. */
function stopSession(session: LegacySession) {
  const { sid, start } = session;
  if (!Number.isSafeInteger(sid) || sid <= 1 || !Number.isSafeInteger(start) || start <= 0)
    return false;
  const live = sessionMembers(sid);
  if (!live.length) return true;
  if (live.some((m) => m.pid === process.pid)) return false;
  const leader = member(sid);
  if (leader?.sid !== sid || leader.start !== start) return false;
  for (const m of live.sort((a, b) => Number(a.pid === sid) - Number(b.pid === sid))) {
    const current = member(m.pid);
    if (
      current?.sid !== sid ||
      current.start !== m.start ||
      current.start < start ||
      member(sid)?.start !== start
    )
      continue;
    try {
      process.kill(m.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return sessionMembers(sid).length === 0;
}

function evidence(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.nlink !== 1)
    throw Error("Untrusted legacy evidence");
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Extract cleanup identities only. Never interpret old grants, requests or results.
 * Both sides of a torn commit must be safe, including a possibly dispatched start. */
export async function settleLegacyOperations(
  dir: string,
  deviceId: string,
  platform: NodeJS.Platform,
  processes: OrphanProcesses = macOrphanProcesses,
) {
  const path = join(dir, "operation-journal-" + digest(deviceId) + ".json");
  const mac = new Map<string, { identity: TrustedLaunchIdentity; admitBeforeMs: number }>();
  let verified = true;
  const current = evidence(path);
  const previous = evidence(path + ".rollback");
  // A consumed predecessor is covered only by the very same operation's later identity or exit.
  for (const journal of [current, previous]) {
    if (
      journal.version !== 1 ||
      !Array.isArray(journal.entries) ||
      (journal.transaction?.deviceId !== undefined && journal.transaction.deviceId !== deviceId)
    )
      return false;
    for (const entry of journal.entries) {
      if (
        entry.ref?.instanceId !== deviceId ||
        typeof entry.ref.operationId !== "string" ||
        !entry.ref.operationId
      )
        return false;
      if (
        !entry.identity &&
        (entry.state === "completed" ||
          entry.stop?.outcome === "stopped" ||
          entry.stop?.outcome === "already-exited")
      )
        continue;
      if (
        journal === previous &&
        entry.state === "consumed" &&
        entry.ref.operationId &&
        current.entries.some(
          (next: typeof entry) =>
            JSON.stringify(next.ref) === JSON.stringify(entry.ref) &&
            next.hash === entry.hash &&
            (next.identity || next.state === "completed"),
        )
      )
        continue;
      const identity = entry.identity;
      if (
        !["running", "unknown", "consumed", "completed"].includes(entry.state) ||
        !Number.isSafeInteger(identity?.pid) ||
        identity.pid <= 1 ||
        identity.pid === process.pid ||
        !Number.isSafeInteger(entry.admitBeforeMs)
      ) {
        verified = false;
        continue;
      }
      if (platform === "darwin") {
        if (!Number.isSafeInteger(identity.launchedAtMs) || identity.launchedAtMs <= 0) {
          verified = false;
          continue;
        }
        mac.set(identity.pid + "-" + identity.launchedAtMs, {
          identity,
          admitBeforeMs: entry.admitBeforeMs,
        });
      } else if (platform === "linux") {
        if (!identity.session || !stopSession(identity.session) || member(identity.pid))
          verified = false;
      } else return false;
    }
  }
  if (mac.size && !(await reapOrphans(processes, [...mac.values()])).every(Boolean)) return false;
  return verified;
}
