import { join } from "node:path";
import { withStateLock } from "../state.js";
import { hostSessions, readProcesses } from "./host-launcher/process-scan.js";
import { HOST_SERVICE_TOKEN_ENV } from "./host-launcher/records.js";
import { inspectRestartEvidence } from "./restart-evidence.js";
import { serviceCodeRoot } from "./supervisor/types.js";

const scans = { processes: readProcesses, sessions: hostSessions };

/** With no launcher left, never guess a PID or manufacture a token. Any visible
 * host occupant or incomplete scan vetoes the read. Absence proves no stop. */
export async function inspectRestartOccupancy(
  input: Parameters<typeof inspectRestartEvidence>[0] & { hintedIdentity?: string },
  signal: AbortSignal,
  scan = scans,
) {
  try {
    signal.throwIfAborted();
    const read = () => inspectRestartEvidence(input);
    const candidate = withStateLock(input.stateDir, read, { waitMs: 0 });
    if (!candidate || candidate.bootId === input.currentBootId?.toLowerCase()) return;
    if (input.hintedIdentity && input.hintedIdentity !== candidate.exitIdentity) return;
    const entry = join(serviceCodeRoot(input.deviceDir), candidate.service);
    const processes = await scan.processes({ signal }, true);
    if (
      !processes.length ||
      processes.some(
        (p) =>
          p.environmentDenied || p.text.includes(HOST_SERVICE_TOKEN_ENV) || p.text.includes(entry),
      )
    )
      return;
    signal.throwIfAborted();
    const rows = await scan.sessions({ signal });
    if (!rows.length || rows.some((row) => !row.exiting && !row.sid)) return;
    // The caller invokes this again inside the state lock.
    return () => !signal.aborted && JSON.stringify(read()) === JSON.stringify(candidate);
  } catch {
    return;
  }
}
