import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { digest } from "./operation-types.js";
import type { TrustedLaunchIdentity } from "./operation-worker.js";

const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function linuxReceiptPrefix(stateDir: string, deviceId: string): string {
  return join(stateDir, `operation-exit-${digest(deviceId)}-`);
}

/** Only discard evidence after the journal no longer needs this exact launch. */
export function discardLinuxReceipt(prefix: string, identity: TrustedLaunchIdentity): void {
  if (!identity.session?.commitment || !TOKEN.test(identity.token)) return;
  try {
    unlinkSync(prefix + identity.token);
  } catch {}
}

/** The device lock excludes concurrent launches at startup. A crash may have
 * left a receipt between settlement and unlink, or before identity publication. */
export function sweepLinuxReceipts(
  stateDir: string,
  deviceId: string,
  retained: Set<string>,
): void {
  const prefix = linuxReceiptPrefix("", deviceId);
  try {
    for (const name of readdirSync(stateDir)) {
      if (!name.startsWith(prefix)) continue;
      const token = name.slice(prefix.length);
      if (TOKEN.test(token) && !retained.has(token)) {
        try {
          unlinkSync(join(stateDir, name));
        } catch {}
      }
    }
  } catch {}
}

/**
 * Only the guardian knows the preimage of this launch's commitment. It reveals
 * it after the kernel confirms ECHILD. No process snapshot, PID, elapsed time or
 * command-supplied marker proves a tree gone. An interrupted receipt stays pending.
 */
export async function linuxSessionsGone(
  prefix: string,
  identities: readonly TrustedLaunchIdentity[],
): Promise<boolean[]> {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!BOOT_ID.test(boot)) throw Error("Cannot verify Linux boot");
  return identities.map(({ pid, session, token }) => {
    if (
      !session ||
      !BOOT_ID.test(session.boot) ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      session.sid !== pid
    )
      return false;
    if (session.boot !== boot) return true;
    if (!session.commitment || !TOKEN.test(token)) return false;
    try {
      const fd = openSync(
        prefix + token,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size !== 32) return false;
        const receipt = Buffer.alloc(32);
        return (
          readSync(fd, receipt, 0, 32, 0) === 32 &&
          createHash("sha256").update(receipt).digest("hex") === session.commitment
        );
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  });
}

/**
 * A dedicated Linux subreaper adopts orphaned descendants, even across setsid
 * and double forks. Children cannot inherit the private control and receipt
 * channels. Only direct, unreaped children can be signalled by PID here.
 * 3 and 4 are the gate and its confirmation, 5 receives cancellation or EOF
 * from the worker, and 6 reports the commitment and final tree exit.
 */
export const LINUX_GUARDIAN = `
import ctypes, hashlib, os, select, signal, sys

libc = ctypes.CDLL(None, use_errno=True)
# PR_SET_DUMPABLE, PR_SET_CHILD_SUBREAPER
if libc.prctl(4, 0, 0, 0, 0) or libc.prctl(36, 1, 0, 0, 0):
    raise OSError(ctypes.get_errno(), "Cannot establish the command subreaper")
receipt = os.open(sys.argv[1], os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
reader, writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
signal.set_wakeup_fd(writer)
signal.signal(signal.SIGCHLD, lambda *_: None)
leader = os.fork()
if not leader:
    os.close(receipt)
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    os.close(5)
    os.close(6)
    os.setpgid(0, 0)
    os.execv("/bin/bash", sys.argv[2:])
os.close(3)
os.close(4)
secret = os.urandom(32)
try:
    os.write(6, hashlib.sha256(secret).hexdigest().encode())
except BrokenPipeError:
    pass

def send(pid, sig):
    try:
        os.kill(pid, sig)
        return True
    except ProcessLookupError:
        return False

# Keep the leader reserved until the last group signal. Worker loss cancels
# this launch through the private pipe, without rediscovering a PID.
controls = [reader, 5]
deadline_kill = False
while not os.waitid(os.P_PID, leader, os.WEXITED | os.WNOWAIT | os.WNOHANG):
    ready = select.select(controls, [], [])[0]
    if reader in ready:
        os.read(reader, 4096)
    if 5 in ready:
        control = os.read(5, 1)
        if not control:
            controls.remove(5)
        sig = signal.SIGTERM if control == b"T" else signal.SIGKILL
        if os.waitid(os.P_PID, leader, os.WEXITED | os.WNOWAIT | os.WNOHANG):
            break
        group_sent = send(-leader, sig)
        if sig == signal.SIGKILL:
            leader_sent = send(leader, sig)
            if control == b"D" and (leader_sent or group_sent):
                deadline_kill = True
# Stop the command clock now. Only the final marker below proves tree cleanup.
try:
    os.write(6, b"E")
except BrokenPipeError:
    pass
send(-leader, signal.SIGKILL)
_, status = os.waitpid(leader, 0)

# The children list only directs cancellation. A vanished entry or a new fork
# cannot establish completion. Every new orphan becomes ours before its parent
# can be reaped. Only ECHILD ends the loop.
children = "/proc/self/task/%d/children" % os.getpid()
all_children = 0x40000000  # Linux __WALL includes clone children
while True:
    try:
        pid, _ = os.waitpid(-1, all_children | os.WNOHANG)
    except ChildProcessError:
        break
    if pid:
        continue
    with open(children, "rb") as stream:
        for pid in stream.read().split():
            send(int(pid), signal.SIGKILL)
    os.waitpid(-1, all_children)

if os.write(receipt, secret) != len(secret):
    raise OSError("Incomplete command exit receipt")
os.fsync(receipt)
os.close(receipt)
try:
    timed_out = deadline_kill and os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
    os.write(6, b"!" if os.WIFEXITED(status) else b"T" if timed_out else b"S")
except BrokenPipeError:
    pass
os._exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`;
