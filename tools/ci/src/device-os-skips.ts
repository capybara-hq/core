import { relative } from "node:path";

// The failure-only prerequisite checks stay dormant on healthy runners. Neither hosted
// runner uses overlayfs for its root. Keep exact Vitest names including parent suites.
const shared = [
  "runtime-backend-linux.test.ts > Linux sandbox is required has its dependencies",
  "runtime-backend-linux.test.ts > Linux login probe refuses a state directory on overlayfs (a container's root)",
  "runtime-backend-mac.test.ts > has a private non-loopback address",
];

const cgroupShutdown =
  "host-exit.test.ts > lets a cgroup leader clean up on SIGTERM before confirming exit";

export const expectedSkips = {
  linux: [
    ...shared,
    "background-output.test.ts > actual macOS worker merges stdout/stderr before capture and retains output past maxOutputBytes",
    "background-output.test.ts > actual macOS credit-starved control and terminal delivery bypass the paused sink (fault: false)",
    "background-output.test.ts > actual macOS credit-starved control and terminal delivery bypass the paused sink (fault: true)",
    "background-output.test.ts > actual macOS stop terminates quiet B while A's final journal commit is uncertain",
    "background-output.test.ts > actual macOS kill terminates quiet B while A's final journal commit is uncertain",
    // Linux skips only when the actual launch could not attach to a cgroup.
    cgroupShutdown,
    "host-exit.test.ts > unrelated Z/E churn in every snapshot never leaves the frozen-leader observation owed",
    "mac-exit-evidence.test.ts > the Darwin snapshot reports fresh Z/E rows and drops rows already exiting before",
    "mac-exit-evidence.test.ts > the Darwin snapshot takes a second listing only for rows related to the roots",
    "mac-exit-evidence.test.ts > an asynchronous Darwin session scan keeps concurrent device work running while the scan is held",
    "mac-exit-evidence.test.ts > an asynchronous Darwin session scan kills the scan on abort and on timeout",
    "mac-abort-escape.test.ts > abort kills linked descendants but keeps a reparented session member pending",
    "mac-abort-escape.test.ts > an aborted restricted command never kills a sibling operation's or an unrelated process",
    "mac-abort-escape.test.ts > a zombie-only group ends but its live parent in the same session still blocks proof",
    "mac-abort-escape.test.ts > forced stdout closure after normal exit proves neither a timeout nor a clean session",
    "mac-open-network.test.ts > the proxy refuses private and metadata destinations in any spelling; only private ones are asks",
    "mac-open-network.test.ts > CONNECT tunnels and SOCKS5 refuse the same destinations",
    "mac-open-network.test.ts > loopback is open, directly and through the proxy",
    "mac-open-network.test.ts > the open network reaches a public address literal",
    "mac-open-network.test.ts > the open network reaches a public name, behind a fake-IP resolver too",
    "mac-open-network.test.ts > a sandboxed HTTPS fetch trusts what the system trusts",
    "mac-open-network.test.ts > a protected home location linked into a write root is not writable at its target",
    "mac-orphans.test.ts > reaps a real detached process tree it can prove ours and spares one it cannot",
    "mac-self-check.test.ts > a real sandboxed worker on the sealed runtime passes, and leaves nothing behind",
    "mac-self-check.test.ts > a runtime hash that was never verified fails the check with the reason",
    "mac-self-check.test.ts > a real worker without the deny list fails the check",
    "mac-self-check.test.ts > a real worker writing beyond its root fails the check",
    "mac-self-check.test.ts > a worker whose reads fail for every file fails the check (positive control)",
    "mac-service-install.test.ts > a sealed install directory is read only for the service under real Seatbelt",
    "mac-service-install.test.ts > under real Seatbelt the cache's staging is writable and its published entry read only",
    "mac-service-mach.test.ts > real Seatbelt: Chromium's Mach services a device service registers only Chromium's rendezvous server",
    "mac-service-mach.test.ts > real Seatbelt: Chromium's Mach services a device service looks up a rendezvous server but never a profile listener outside the device",
    "mac-service-mach.test.ts > real Seatbelt: Chromium's Mach services an agent command registers none of them",
    "mac-service-mach.test.ts > real Seatbelt: Chromium's Mach services a device service's files and network stay confined like a command's",
    "mac-tool-homes.test.ts > a restricted macOS command reads the version manager files of the home, read only",
    "mac-tool-homes.test.ts > a restricted macOS command writes its home state to the device's sandbox home",
    "operation-supervisor.test.ts > real registered cancellation preserves a live Full sibling in both start orders",
    "operation-supervisor.test.ts > registered workers end acknowledged execution when their owned controller disconnects",
    "operation-supervisor.test.ts > background stop honors a bounded graceful shutdown before force",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime loopback listener reached from a second exec",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime sets HOST=127.0.0.1",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime approved private host goes through the proxy: NO_PROXY has no private range",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime proxy refuses the local LAN address without requesting access",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime proxy refuses the local LAN address even when listed",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime direct local connections bypass private-host reporting",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime metadata refused and not reported, even when listed",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime writes refused outside roots and in protected paths",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a second command starts on the spare worker and runs under its own rules",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime the root's .git cannot be moved away to plant a hook",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime unix socket connect refused",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime git keeps working beneath an existing .git: add, commit, branch, checkout",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a .git node is never planted, rewritten or moved (four hook routes)",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime no bare-repository lookalike: HEAD outside .git is refused in any case",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime no directory holding a HEAD leaves .git, and no new HEAD is made inside it",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime git's HEAD files outside the write roots stay unwritable",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a cherry-pick range applies and a rebase completes; no sequencer is left behind",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime no prepared gitdir enters .git/modules, .git/worktrees or .git/info; the next submodule update runs nothing",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime no prepared tree becomes .git/modules where none exists; the next submodule update runs nothing",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a rebase inside a submodule completes and leaves no rebase state",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime an existing bare repository's config, hooks and attributes stay unwritable, and no new one is made",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a write root's separate gitdir gets the bare-repository protections",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime the home itself is no write root; in the roots beneath it the persistence locations stay refused",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime deny list unreadable",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a hard link to a deny-listed file cannot be made inside a write root",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a hard link to a protected file cannot be made, so no write reaches it",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime a hard link to a file outside the write roots cannot be made, so no write reaches it",
    "runtime-backend-mac.test.ts > macOS commands through sandbox-runtime reports what a hard link made outside the sandbox exposes",
    "runtime-manifest.test.ts > verified runtime closure: verify-to-launch pinning (B-7) a restricted worker loads the staged runtime and is refused before fork after a change",
    "runtime-manifest.test.ts > verified runtime closure: verify-to-launch pinning (B-7) a runtime that would drop the git write rules is refused before it starts",
  ],
  darwin: [
    ...shared,
    // macOS has no Linux cgroups.
    cgroupShutdown,
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (converges)",
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (drift)",
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (unreadable)",
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (busy)",
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (late)",
    "host-exit.test.ts > requires a complete stopped Linux thread group before recording a host observation (expired)",
    "host-exit.test.ts > requires the selected scope to be readable and recursively empty on restart",
    "host-exit.test.ts > requires the selected subtree to be readable and recursively empty on restart",
    "host-exit.test.ts > reports the process fallback on a read-only Docker cgroup mount",
    "host-exit.test.ts > uses independent session evidence for a protected unrelated environment only",
    "host-exit.test.ts > filters only flagged kernel threads and retains live user helpers",
    "host-exit.test.ts > awaits the real scope keeper on failed disposal without clearing debt",
    "operation-supervisor.test.ts > recovers Linux process-group handoff only after the last descendant exits (new session false)",
    "operation-supervisor.test.ts > recovers Linux process-group handoff only after the last descendant exits (new session true)",
    "runtime-backend-linux.test.ts > Linux login probe runs a real sandboxed command: its write reaches the machine; nothing is left",
    "runtime-backend-linux.test.ts > Linux login probe fails when the staged seccomp helper is broken",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace next-dev style listener shared",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace host loopback reachable",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace sets HOST=127.0.0.1 and a loopback-only NO_PROXY",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace metadata and direct private connects refused",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace namespace has no route but loopback",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace two concurrent execs keep their own proxy relays",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace agent listener reachable from the host on 127.0.0.1 only",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace holder exits when the device is killed",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace UDP between two execs",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace writes outside the roots are refused; protected ones inside never reach the machine",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace running a command leaves nothing new in the project while it runs",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace git works: add, commit, branch, checkout, stash, rebase, and the machine's repository follows",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace an existing .git node is never rewritten, moved or given a hook (routes a and b)",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a .git made at a write root never reaches the machine (route c at the root)",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a bare repository lookalike gets no new HEAD, config or hooks",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace no directory holding a HEAD leaves .git; git's own HEAD files are written",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace new git metadata anywhere never reaches the machine, and the person's git runs no plant",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace the plant used here runs its fsmonitor when it reaches the machine (control)",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace new and existing protected names never reach the machine",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a plant under a read-only or unreadable parent never reaches the machine (R6)",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a flood of new files does not hide a plant",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace nothing a command started reaches the machine after it ended",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a link to a repository planted in the command's temporary directory is dropped",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace git's HEAD files outside the write roots stay unwritable",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a cherry-pick range applies and a rebase completes",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace free mode: the home's persistence locations stay unwritable, the device workspace is written",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a service listens on its own socket; no host socket is reached",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a background command's writes reach the machine and other commands within 2 s",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a medium dependency tree merges; the merge time is reported",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a host edit during a command is kept, and the command's version is beside it",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a removal and a directory replace reach the machine",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a link swapped into the target's parent during a merge does not redirect the write",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a 2,000-level tree merges what fits a path; a plant inside it never reaches the machine",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a command cannot unmount or remount its bound write root",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace a command reaches none of its overlay's upper, work or merged directories",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace the overlay mounter refuses a merged directory that is a link (exit 125)",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace overlay markers a command sets itself are ignored",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace an upper directory over the limit merges nothing and is kept",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace deny list unreadable",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace refuses to run when the namespace gains a way out, or pasta ends",
    "runtime-backend-linux.test.ts > Linux commands through bubblewrap in one network namespace reported no forwarder or namespace failure, and forwards no host port back",
  ],
};

type VitestReport = {
  success: boolean;
  testResults: {
    name: string;
    assertionResults: { fullName: string; status: string; meta?: { containment?: string } }[];
  }[];
};

type AssertionResult = VitestReport["testResults"][number]["assertionResults"][number];

function checkAssertionResult(
  os: "darwin" | "linux",
  id: string,
  test: AssertionResult,
  requireCgroup: boolean,
  missing: Set<string>,
  errors: string[],
): number {
  const linuxCgroup = os === "linux" && id === cgroupShutdown;
  if (linuxCgroup && requireCgroup) {
    const evidence = JSON.stringify({ status: test.status, meta: test.meta });
    if (!missing.delete(id)) errors.push(`Duplicate result: ${id}`);
    if (test.status !== "passed" || test.meta?.containment !== "cgroup") {
      errors.push(`Expected passed with meta.containment=cgroup for ${id}, got ${evidence}`);
    } else {
      console.log(`${id} ${evidence}`);
    }
    return 0;
  }
  if (test.status === "passed") {
    if (linuxCgroup && !missing.delete(id)) errors.push(`Duplicate result: ${id}`);
    return 0;
  }
  const allowed = !linuxCgroup || test.meta?.containment === "process-group";
  if (test.status === "skipped" && allowed && missing.delete(id)) return 1;
  errors.push(`Unexpected ${test.status}: ${id}`);
  return 0;
}

export function checkDeviceOsSkips(
  os: string,
  report: VitestReport,
  requireCgroup = false,
): number {
  if (os !== "darwin" && os !== "linux") throw Error(`Unsupported device OS: ${os}`);
  if (report.success !== true) throw Error("Device OS tests failed");
  const missing = new Set(expectedSkips[os]);
  let skipped = 0;
  const errors: string[] = [];
  for (const file of report.testResults) {
    const path = relative("packages/device/test", file.name);
    for (const test of file.assertionResults) {
      skipped += checkAssertionResult(
        os,
        `${path} > ${test.fullName}`,
        test,
        requireCgroup,
        missing,
        errors,
      );
    }
  }
  for (const id of missing) errors.push(`Missing expected result: ${id}`);
  if (errors.length) throw Error(errors.join("\n"));
  return skipped;
}
