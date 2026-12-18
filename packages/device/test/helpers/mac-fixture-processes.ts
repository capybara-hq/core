import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { onTestFinished, vi } from "vitest";
import * as orphans from "../../src/exec/mac-orphans.js";

// Keep the runner, real launch leader, group and known children visible. Include any
// session-changing helper explicitly. Unrelated PIDs exiting between ps and getsid
// must not decide a journal or filesystem assertion. A missing fixture SID still fails.
// Only fixture rows get a getsid lookup. One that vanished after ps may have
// forked since, so the whole snapshot is retaken, as the product snapshot does.
export const fixtureSnapshot = `
import os, subprocess, sys
runner = int(sys.argv[1])
visible = set(map(int, sys.argv[2:]))
for attempt in range(32):
    table = subprocess.check_output(['/bin/ps','-axo','pid=,ppid=,pgid=,stat=,lstart='], text=True)
    rows = []
    complete = True
    for line in table.splitlines():
        pid, parent, group, state = line.split()[:4]
        if state.startswith('Z') or 'E' in state:
            continue
        if int(pid) == runner or int(pid) in visible or int(parent) in visible or int(group) in visible:
            try:
                rows.append(str(os.getsid(int(pid))) + ' ' + line)
            except ProcessLookupError:
                complete = False
                break
    if complete:
        print(*rows, sep='\\n')
        break
else:
    raise RuntimeError('Unstable fixture process table')
`;

const snapshotArgs = (pids: number[]) => [
  "-I",
  "-S",
  "-c",
  fixtureSnapshot,
  String(process.pid),
  ...pids.map(String),
];
const options = { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 10000 } as const;

/** A synchronous fixture snapshot; the launcher awaits whatever its seam returns. */
export function macFixtureProcesses(...pids: number[]) {
  const { stdout, stderr, status } = spawnSync("/usr/bin/python3", snapshotArgs(pids), options);
  if (status !== 0 || stderr) throw Error("Incomplete fixture process snapshot");
  return orphans.parseProcessTable(stdout, true);
}

/** Use the real completion verifier with the fixture's process table for this test only. */
export function scopeMacFixtureProcesses() {
  const verify = orphans.verifyMacCompletion;
  const scoped = vi.spyOn(orphans, "verifyMacCompletion").mockImplementation((identity, forced) =>
    verify(identity, forced, {
      ...orphans.macOrphanProcesses,
      async list() {
        const { stdout, stderr } = await promisify(execFile)(
          "/usr/bin/python3",
          snapshotArgs([identity.pid, ...(identity.tracked ?? [])]),
          options,
        );
        if (stderr) throw Error("Incomplete fixture process snapshot");
        return orphans.parseProcessTable(stdout, true);
      },
    }),
  );
  onTestFinished(() => {
    scoped.mockRestore();
  });
}
