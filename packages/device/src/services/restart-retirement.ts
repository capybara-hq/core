import { basename, dirname, join } from "node:path";
import { currentBootId } from "../boot-id.js";
import { connectionDir } from "../connections.js";
import { isCurrentCredential, selectPinned, syncDir, withStateLock } from "../state.js";
import { inspectFinishProjection } from "./restart-evidence.js";
import { check, format, hash, read } from "./restart-journal-codec.js";

/** The placement rename can be visible before the terminal journal sync. A
 * separate authorized retirement still has to match that exact terminal file. */
export function retireRestartPlacement(
  dir: string,
  service: string,
  decisionId: string,
  retire: () => void,
) {
  const stateDir = connectionDir(join(dirname(dirname(dir)), "device"), basename(dir));
  withStateLock(
    stateDir,
    () => {
      const selected = selectPinned(stateDir);
      check("pin" in selected && isCurrentCredential(selected.cred) && selected.cred.dir === dir);
      const row = read(join(stateDir, "restart-journal.json"), selected.cred);
      check(row?.phase === "captured" && row.finish?.identity && row.staged && row.exitIdentity);
      check(
        row.enrollment === hash([format, selected.pin]) &&
          row.candidate.service === service &&
          row.delivery?.decisionId === decisionId,
      );
      syncDir(stateDir);
      const projection = inspectFinishProjection(
        { stateDir, deviceDir: dir, currentBootId: currentBootId(), platform: process.platform },
        row.candidate,
        row.observedBootId,
        decisionId,
        row.exitIdentity,
        row.staged,
        row.finish.afterDigest,
      );
      check(projection.side === "after" && projection.identity === row.finish.identity);
      retire();
    },
    { waitMs: 0 },
  );
}
