import { rootPids } from "../exec/mac-orphans.js";
import { withStateLock } from "../state.js";
import { exitHidden, hostSessions, readProcesses, remains } from "./host-launcher/process-scan.js";
import { pinRestartLaunch } from "./restart-evidence.js";

const scans = { processes: readProcesses, sessions: hostSessions };

/** An occupant vetoes preparation. Its absence is never proof of a stopped tree.
 * Leave ordinary sweep, launch and stop operations free to supersede this read. */
export async function inspectRestartOccupancy(
  input: Parameters<typeof pinRestartLaunch>[0],
  signal: AbortSignal,
  scan = scans,
) {
  try {
    signal.throwIfAborted();
    const { record, verify } = withStateLock(input.stateDir, () => pinRestartLaunch(input), {
      waitMs: 0,
    });
    const roots = rootPids([record]);
    const processes = await scan.processes({ roots, signal }, true);
    if (
      !processes.length ||
      processes.some(
        (p) => roots.includes(p.pid) || p.environmentDenied || p.text.includes(record.token),
      )
    )
      return;
    signal.throwIfAborted();
    const rows = await scan.sessions({ roots, signal });
    if (
      !rows.length ||
      rows.some(
        (row) => (!row.exiting && !row.sid) || roots.includes(row.pid) || roots.includes(row.ppid),
      ) ||
      remains(record, rows) ||
      exitHidden(record, rows)
    )
      return;
    const current = () => {
      try {
        signal.throwIfAborted();
        verify();
        return true;
      } catch {
        return false;
      }
    };
    return current() ? current : undefined;
  } catch {
    return undefined;
  }
}
