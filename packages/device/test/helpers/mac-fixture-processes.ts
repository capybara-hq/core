import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { onTestFinished, vi } from "vitest";
import * as orphans from "../../src/exec/mac-orphans.js";

// These fixture commands do not daemonize or change groups. Keep the runner, real launch
// leader, group and tracked children visible. Unrelated PIDs exiting between ps and getsid
// must not decide a journal or filesystem assertion. A missing fixture SID still fails.
const fixtureSnapshot = `
import os, subprocess, sys
runner = int(sys.argv[1])
visible = set(map(int, sys.argv[2:]))
table = subprocess.check_output(['/bin/ps','-axo','pid=,ppid=,pgid=,stat=,lstart='], text=True)
for line in table.splitlines():
    pid, parent, group, state = line.split()[:4]
    if state.startswith('Z') or 'E' in state:
        continue
    if int(pid) == runner or int(pid) in visible or int(parent) in visible or int(group) in visible:
        print(os.getsid(int(pid)), line)
`;

/** Use the real completion verifier with the fixture's process table for this test only. */
export function scopeMacFixtureProcesses() {
  const verify = orphans.verifyMacCompletion;
  const scoped = vi.spyOn(orphans, "verifyMacCompletion").mockImplementation((identity, forced) =>
    verify(identity, forced, {
      ...orphans.macOrphanProcesses,
      async list() {
        const pids = [process.pid, identity.pid, ...(identity.tracked ?? [])];
        const { stdout, stderr } = await promisify(execFile)(
          "/usr/bin/python3",
          ["-I", "-S", "-c", fixtureSnapshot, ...pids.map(String)],
          { env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 10000 },
        );
        if (stderr) throw Error("Incomplete process snapshot");
        return orphans.parseProcessTable(stdout, true);
      },
    }),
  );
  onTestFinished(() => {
    scoped.mockRestore();
  });
}
