import { readdir, readFile, readlink } from "node:fs/promises";
import type { TrustedLaunchIdentity } from "./operation-worker.js";

const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAMESPACE = /^pid:\[\d+\]$/;

/** Read the whole session table, including members that changed process group. */
async function liveSessions(): Promise<Set<number>> {
  const sessions = new Set<number>();
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = await readFile(`/proc/${name}/stat`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // comm (field 2) can contain spaces, right parentheses and even newlines.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const sid = Number(fields[3]);
    if (!stat.startsWith(`${name} (`) || !Number.isSafeInteger(sid))
      throw Error("Cannot verify the Linux session table");
    if (fields[0] !== "Z" && fields[0] !== "X") sessions.add(sid);
  }
  return sessions;
}

/**
 * Only prove absence. The disconnected worker owns cancellation. PID reuse, a live
 * session member or incomplete visibility must never license signalling a process.
 */
export async function linuxSessionsGone(
  identities: readonly TrustedLaunchIdentity[],
): Promise<boolean[]> {
  const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  const namespace = await readlink("/proc/self/ns/pid");
  if (!BOOT_ID.test(boot) || !NAMESPACE.test(namespace)) throw Error("Cannot verify Linux boot");
  const sessions = identities.some(({ session }) => session?.boot === boot)
    ? await liveSessions()
    : new Set<number>();
  return identities.map(({ pid, session }) => {
    if (
      !session ||
      !BOOT_ID.test(session.boot) ||
      !NAMESPACE.test(session.namespace) ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      session.sid !== pid
    )
      return false;
    if (session.boot !== boot) return true;
    if (session.namespace !== namespace || sessions.has(pid)) return false;
    // Also require the kernel's group lookup to report absence. Signal zero
    // delivers no signal and protects against a group hidden from procfs.
    try {
      process.kill(-pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  });
}
