/**
 * Linux: a sandboxed command writes its own overlay, and the device merges into the machine only
 * what it has vetted (device model simplification design, §6.1 "Linux"). Nothing a command writes
 * reaches the machine before that, so a planted `.git`, hook or startup file is never visible to
 * the person's own tools, whatever the command does with modes, names or timing.
 *
 * - **Mounts.** For each write root, one upper, one work and one merged directory of the device's
 *   (under the connection's overlay directory, mode 0700, outside every write root). The device
 *   mounts the overlays itself ({@link OVERLAY_MOUNTER}): in a user and mount namespace of the
 *   command's own, created after the command joined the connection's network namespace and before
 *   bubblewrap runs; bubblewrap only binds each merged directory over its root. So bubblewrap
 *   needs no overlay support (0.9 works; `--overlay` came in 0.11). The mounts live only in that
 *   namespace: never on the host or another command, and gone when the command's last process
 *   ends. The command sees its own writes at once.
 * - **Merge.** When the command ends; for a background command also every
 *   {@link OVERLAY_MERGE_INTERVAL_MS} while it runs (never two merges at once) and once more when
 *   it stops. Only the upper directory is walked: files and links are copied, a whiteout (char
 *   0/0) is a removal, an opaque directory replaces the machine's, a new directory is made. An
 *   entry already merged and unchanged in the upper directory is skipped, so a merge costs what
 *   changed. A new directory gets the command's mode with the owner's rights kept (a later merge
 *   writes beneath it); an existing directory keeps the machine's mode.
 * - **Vetting.** Each operation is decided by the macOS rules ({@link WritePolicy}); a refused one
 *   is dropped (with what lies beneath it) and reported. A link into a `.git` or into the
 *   command's temporary directory or sandbox home is dropped too. A removal of a directory goes
 *   bottom up, entry by entry, as `rm -r` does under Seatbelt; a directory the rules keep stays
 *   (an empty one silently, as on macOS).
 * - **On the machine.** Every write runs in a block pinned to the checked parent directory
 *   (`pinned`, the file operations' primitive): temporary file, `O_NOFOLLOW`, rename. A parent
 *   that is no longer the real directory at its path (a link swapped in) refuses the entry.
 * - **Conflicts.** A path that changed on the machine after the command started (ctime after the
 *   start, or no longer what the last merge wrote) keeps the machine's version; the command's goes
 *   beside it as `<name>.capybara-conflict-<random>` (dropped when that name is protected), and a
 *   removal is not applied.
 * - **Limits.** An upper directory over {@link OVERLAY_MAX_BYTES} or {@link OVERLAY_MAX_ENTRIES}
 *   fails the merge closed: nothing is merged, the overlay is kept, the result says where.
 *
 * Reading the upper directory needs its extended attributes (an opaque directory is marked
 * `user.overlay.opaque`), which Node cannot read: a fixed Python lister walks it by descriptor
 * ({@link OVERLAY_LISTER}). The copies read each file through a pinned upper directory with
 * `O_NOFOLLOW`, so a link the command swaps in meanwhile is never followed.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { SandboxScopeDeniedError, validateSandboxPathShape } from "@capybara-hq/plugin-sdk";
import { pinned } from "../files/ops.js";
import { coveredBy, type FixedRules } from "../rules/fixed.js";
import { linkReachesUnvetted, type WriteKind, type WriteOp, WritePolicy } from "./write-vetting.js";

/** How often a background command's overlay is merged while it runs. */
export const OVERLAY_MERGE_INTERVAL_MS = 2000;
/** The largest upper directory merged: bytes of regular files. */
export const OVERLAY_MAX_BYTES = 2 * 1024 ** 3;
/** The largest upper directory merged: entries. */
export const OVERLAY_MAX_ENTRIES = 200_000;
/** The interpreter of {@link OVERLAY_LISTER} (the device's host helpers use the same). */
export const OVERLAY_PYTHON = "/usr/bin/python3";
/** The mark of a command's version kept beside a path the person changed meanwhile. */
export const CONFLICT_MARK = ".capybara-conflict-";
/** How many dropped paths and conflicts a result lists (the counts are complete). */
export const OVERLAY_REPORT_MAX = 20;

/**
 * Lists an upper directory (argv: the directory, the entry and byte limits), parents before
 * children, one JSON object per line: `p` relative path, `t` type (`d` directory with `o` opaque,
 * `f` file, `l` link with target `l`, `w` whiteout, `o` other, `u` a directory it cannot read,
 * `x` a name that is not UTF-8), `m` mode, `i` inode, `mt` / `ct` modification and change time
 * (ns), `s` size. The last line is `{"end":…}`, `{"limit":…}` or `{"unsupported":…}` (an overlay
 * attribute other than opaque: a redirect or metacopy the merge cannot read). Every name is opened
 * relative to its parent's descriptor without following links. A file or directory the command
 * made unreadable to its owner gets owner read (and search) back first; its reported mode is the
 * one it had. The walk is iterative (any depth, one descriptor per level on the current path).
 *
 * Load-bearing kernel behaviour: an overlay mounted in a user namespace uses `userxattr`, and the
 * kernel stores a `user.overlay.*` attribute that a caller sets through the overlay as
 * `user.overlay.overlay.*` in the upper directory. So the opaque, redirect and metacopy markers
 * the lister reads are only ever the kernel's own; a command cannot forge one (checked by
 * runtime-backend-linux.test.ts).
 */
export const OVERLAY_LISTER = `
import json, os, resource, stat, sys
root, max_entries, max_bytes = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
# one open descriptor per level of the walk: as many as the hard limit allows
try:
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
except (ValueError, OSError):
    pass
out = sys.stdout
count = 0
total = 0
class Stop(Exception):
    pass
def emit(o):
    out.write(json.dumps(o, separators=(",", ":")) + "\\n")
def overlay_attrs(target):
    try:
        names = os.listxattr(target)
    except OSError:
        return []
    return [n for n in names if n.startswith("user.overlay.") or n.startswith("trusted.overlay.")]
def check(attrs, target, rel):
    # Only the kernel's own markers reach here. Under userxattr (an overlay mounted in a user
    # namespace) the kernel escapes a user.overlay.* attribute a caller sets through the overlay
    # and stores it in the upper directory as user.overlay.overlay.*, whose key here is
    # "overlay.<name>" and is ignored: a command cannot forge an opaque, redirect or metacopy mark.
    opaque = False
    for name in attrs:
        key = name.split(".", 2)[2]
        if key == "opaque":
            value = os.getxattr(target, name)
            if value != b"y":
                emit({"unsupported": rel, "what": "opaque=" + value.decode("ascii", "replace")})
                raise Stop()
            opaque = True
        elif key in ("redirect", "metacopy"):
            emit({"unsupported": rel, "what": key})
            raise Stop()
    return opaque
def give_back(parent, name, bits):
    fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
    try:
        st = os.stat(fd)
        if stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode):
            os.chmod("/proc/self/fd/%d" % fd, stat.S_IMODE(st.st_mode) | bits)
    finally:
        os.close(fd)
def visit(fd, rel, name):
    """Emits one entry; returns the open descriptor of a directory to walk next, else None."""
    global count, total
    p = name if not rel else rel + "/" + name
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        emit({"p": p.encode("utf-8", "replace").decode("utf-8"), "t": "x"})
        return None
    try:
        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    count += 1
    if count > max_entries:
        emit({"limit": "entries", "count": count, "bytes": total})
        raise Stop()
    m = st.st_mode
    e = {"p": p, "m": stat.S_IMODE(m), "i": st.st_ino, "mt": st.st_mtime_ns, "ct": st.st_ctime_ns, "s": st.st_size}
    if stat.S_ISDIR(m):
        if m & 0o500 != 0o500:
            try:
                give_back(fd, name, 0o700)
            except OSError:
                pass
        try:
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError:
            e["t"] = "u"
            emit(e)
            return None
        try:
            e["t"] = "d"
            e["o"] = 1 if check(overlay_attrs(child), child, p) else 0
        except BaseException:
            os.close(child)
            raise
        emit(e)
        return child
    if stat.S_ISREG(m):
        total += st.st_size
        if total > max_bytes:
            emit({"limit": "bytes", "count": count, "bytes": total})
            raise Stop()
        check(overlay_attrs("/proc/self/fd/%d/%s" % (fd, name)), "/proc/self/fd/%d/%s" % (fd, name), p)
        if m & 0o400 == 0:
            try:
                give_back(fd, name, 0o600)
            except OSError:
                pass
        e["t"] = "f"
    elif stat.S_ISLNK(m):
        target = os.readlink(name, dir_fd=fd)
        try:
            target.encode("utf-8")
        except UnicodeEncodeError:
            e["t"] = "x"
            emit(e)
            return None
        e["t"] = "l"
        e["l"] = target
    elif stat.S_ISCHR(m) and st.st_rdev == 0:
        e["t"] = "w"
    else:
        e["t"] = "o"
    emit(e)
    return None
def walk(top):
    # parents before children, depth first, with an explicit stack (no recursion limit): one
    # entry per directory on the current path, holding its descriptor and its remaining names
    stack = [(top, "", iter(sorted(os.listdir(top))))]
    while stack:
        fd, rel, names = stack[-1]
        name = next(names, None)
        if name is None:
            stack.pop()
            os.close(fd)
            continue
        child = visit(fd, rel, name)
        if child is not None:
            p = name if not rel else rel + "/" + name
            stack.append((child, p, iter(sorted(os.listdir(child)))))
try:
    walk(os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))
    emit({"end": True, "count": count, "bytes": total})
except Stop:
    pass
out.flush()
`;

interface Listed {
  p: string;
  t: "d" | "f" | "l" | "w" | "o" | "u" | "x";
  o?: number;
  m?: number;
  i?: number;
  mt?: number;
  ct?: number;
  s?: number;
  l?: string;
}

type Listing =
  | { ok: true; entries: Listed[] }
  | { ok: false; limit?: string; unsupported?: string; error?: string; count?: number };

/** Where a link the command swapped in, or a path removed meanwhile, made a pinned step fail. */
class MergeRace extends Error {}

const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const isMissing = (e: unknown) => errnoOf(e) === "ENOENT" || errnoOf(e) === "ENOTDIR";

function lstatOrUndefined(name: string): BigIntStats | undefined {
  try {
    return lstatSync(name, { bigint: true });
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

const kindOf = (s: BigIntStats): WriteKind =>
  s.isDirectory() ? "directory" : s.isSymbolicLink() ? "symlink" : "file";

/** What the last merge left at a path on the machine. */
type HostRecord = { absent: true } | { ino: bigint; mtimeNs: bigint; size: bigint };

const recordOf = (s: BigIntStats | undefined): HostRecord =>
  s ? { ino: s.ino, mtimeNs: s.mtimeNs, size: s.size } : { absent: true };

const sameAs = (s: BigIntStats | undefined, r: HostRecord) =>
  "absent" in r ? s === undefined : s !== undefined && s.ino === r.ino && s.mtimeNs === r.mtimeNs;

/**
 * Whether a root ignores case: a probe file with letters in its name, made in the root, is found
 * again under the name in upper case (the same inode), then removed. A root where no probe can be
 * made counts as ignoring case (the git names are then matched in any case, the stricter reading).
 */
export function ignoresCase(root: string): boolean {
  const name = `.capybara-case-probe-${randomBytes(6).toString("hex")}`;
  const probe = join(root, name);
  let fd: number;
  try {
    fd = openSync(
      probe,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    return true;
  }
  try {
    const ours = fstatSync(fd, { bigint: true });
    const twin = lstatOrUndefined(join(root, name.toUpperCase()));
    return twin !== undefined && twin.ino === ours.ino && twin.dev === ours.dev;
  } finally {
    closeSync(fd);
    try {
      unlinkSync(probe);
    } catch {}
  }
}

/**
 * Mounts a command's overlays, then runs the rest of its command line (bubblewrap) with them
 * (argv: per write root its lower, upper, work and merged directories, then `--`, then the
 * command). It runs after the command joined the connection's network namespace (nsenter):
 *
 * - a new user namespace (the caller's uid and gid mapped to themselves) and mount namespace,
 *   whose mounts are made private first, so nothing mounted here reaches the host or another
 *   command, and nothing is left to unmount: the namespace ends with the command's last process;
 * - each overlay is mounted on its merged directory with `userxattr` (the only form a user
 *   namespace may mount, Linux 5.11 and later; it is also what makes the markers the lister reads
 *   unforgeable, see {@link OVERLAY_LISTER}). Every directory is named by a descriptor opened in
 *   this namespace without following a final link (`/proc/self/fd/N`), so no path needs escaping
 *   for the mount options and a link swapped in is never mounted through;
 * - a merged directory whose device did not change (nothing mounted there) fails the launch;
 * - then exec. For a device run by an ordinary user the capabilities of the new namespace end
 *   there (the uid is not 0 in it), so bubblewrap starts unprivileged, as it requires. A device
 *   run as root keeps them across the exec (uid 0 in the namespace maps to root); what keeps its
 *   command from undoing a mount then is bubblewrap's `--cap-drop ALL` (the runtime's
 *   `capabilityArgs`) and the locked mounts of bubblewrap's own namespace, not the uid.
 *
 * Any failure exits 125 before the command runs, with one line on stderr: a write root is never
 * bound without its overlay. The device runs it from a private staged file
 * (`python3 -I <file>`, {@link overlayLauncher}), never as an inline argument, so its size never
 * counts against the command line.
 */
export const OVERLAY_MOUNTER = `
import ctypes, os, sys
CLONE_NEWNS = 0x00020000
CLONE_NEWUSER = 0x10000000
MS_REC = 0x4000
MS_PRIVATE = 1 << 18
def die(what, err):
    sys.stderr.write("capybara-device could not mount the command overlay (%s): %s\\n" % (what, os.strerror(err)))
    sys.exit(125)
args = sys.argv[1:]
try:
    sep = args.index("--")
except ValueError:
    die("no command", 22)
spec, cmd = args[:sep], args[sep + 1:]
if not cmd or len(spec) % 4:
    die("bad arguments", 22)
libc = ctypes.CDLL(None, use_errno=True)
libc.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p]
uid, gid = os.getuid(), os.getgid()
if libc.unshare(CLONE_NEWUSER | CLONE_NEWNS) != 0:
    die("user namespace", ctypes.get_errno())
try:
    for name, text in (("setgroups", "deny"), ("uid_map", "%d %d 1" % (uid, uid)), ("gid_map", "%d %d 1" % (gid, gid))):
        with open("/proc/self/" + name, "w") as f:
            f.write(text)
except OSError as e:
    die("user namespace map", e.errno)
if libc.mount(None, b"/", None, MS_REC | MS_PRIVATE, None) != 0:
    die("private mounts", ctypes.get_errno())
for i in range(0, len(spec), 4):
    lower, upper, work, merged = spec[i:i + 4]
    try:
        fds = [os.open(p, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW) for p in (lower, upper, work, merged)]
        before = os.fstat(fds[3]).st_dev
    except OSError as e:
        die(merged, e.errno)
    data = "lowerdir=/proc/self/fd/%d,upperdir=/proc/self/fd/%d,workdir=/proc/self/fd/%d,userxattr" % tuple(fds[:3])
    if libc.mount(b"overlay", ("/proc/self/fd/%d" % fds[3]).encode(), b"overlay", 0, data.encode()) != 0:
        die(lower, ctypes.get_errno())
    try:
        if os.stat(merged).st_dev == before:
            die(merged, 2)
    except OSError as e:
        die(merged, e.errno)
    for fd in fds:
        os.close(fd)
try:
    os.execvp(cmd[0], cmd)
except OSError as e:
    die(cmd[0], e.errno)
`;

/**
 * The most bytes the launcher's words may take: one argument may hold 128 KiB (MAX_ARG_STRLEN) and
 * the whole command line shares the kernel's limit with the environment, so the launcher keeps
 * far below both.
 */
export const OVERLAY_LAUNCHER_MAX_BYTES = 64 * 1024;

/**
 * The words that run the staged {@link OVERLAY_MOUNTER} (`script`, a private file of the device)
 * for `mounts` before the rest of a command line. Refused, naming the cause, when they would not
 * fit a command line.
 */
export function overlayLauncher(
  mounts: readonly { lower: string; upper: string; work: string; merged: string }[],
  script: string,
  pythonPath: string = OVERLAY_PYTHON,
): string[] {
  const words = [
    pythonPath,
    "-I",
    script,
    ...mounts.flatMap((m) => [m.lower, m.upper, m.work, m.merged]),
    "--",
  ];
  const bytes = words.reduce((n, w) => n + Buffer.byteLength(w) + 1, 0);
  if (bytes > OVERLAY_LAUNCHER_MAX_BYTES)
    throw new SandboxScopeDeniedError(
      `The command's overlay launcher needs ${bytes} bytes of command line for ${mounts.length} write roots, more than the ${OVERLAY_LAUNCHER_MAX_BYTES} it may take (MAX_ARG_STRLEN and the kernel's command line limit); run the command with fewer or shorter write roots`,
    );
  return words;
}

/**
 * Removes a device-owned tree (argv: its path) of any depth: iteratively, by descriptor, giving
 * each directory owner rights back first (the command may have taken them), never following a
 * link. The overlay's own `work/work` directory is mode 0 too.
 */
export const OVERLAY_REMOVER = `
import os, resource, stat, sys
try:
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
except (ValueError, OSError):
    pass
def opendir(name, parent):
    fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
    try:
        os.chmod("/proc/self/fd/%d" % fd, 0o700)
    finally:
        os.close(fd)
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
path = sys.argv[1]
try:
    top = opendir(path, None)
except FileNotFoundError:
    sys.exit(0)
stack = [(top, iter(os.listdir(top)), None, None)]
while stack:
    fd, names, parent, name = stack[-1]
    entry = next(names, None)
    if entry is None:
        stack.pop()
        os.close(fd)
        if parent is not None:
            os.rmdir(name, dir_fd=parent)
        continue
    st = os.stat(entry, dir_fd=fd, follow_symlinks=False)
    if stat.S_ISDIR(st.st_mode):
        child = opendir(entry, fd)
        stack.append((child, iter(os.listdir(child)), fd, entry))
    else:
        os.unlink(entry, dir_fd=fd)
os.rmdir(path)
`;

/** One write root of a command's overlay. */
interface RootState {
  root: string;
  upper: string;
  work: string;
  /** Where the overlay is mounted (its merged directory), in the command's namespace only. */
  mountPoint: string;
  policy: WritePolicy;
  anyCase: boolean;
  /** The upper entries handled, by signature: unchanged ones are skipped. */
  seen: Map<string, string>;
  /** What the last merge left on the machine, by relative path. */
  records: Map<string, HostRecord>;
  /** Paths the merges put on the machine (for removals the command made later). */
  merged: Set<string>;
  /** The conflict copy of a path, once made. */
  conflictCopies: Map<string, string>;
  /** New directories made by the merge, with the mode the command gave them. */
  newDirModes: Map<string, number>;
  /** Directories dropped with what lies beneath them, until the command changes them. */
  droppedDirs: Set<string>;
}

/**
 * The paths a report lists: only the well-formed ones the protocol carries (a directory name with
 * a backslash is left out, never failing the command's result), at most {@link OVERLAY_REPORT_MAX};
 * the counts stay complete.
 */
export function reportablePaths(paths: Iterable<string>): string[] {
  return [...paths]
    .filter((p) => validateSandboxPathShape(p).length === 0)
    .slice(0, OVERLAY_REPORT_MAX);
}

/** What the merges of one command report. */
export interface OverlayReport {
  dropped: string[];
  droppedCount: number;
  conflicts: string[];
  conflictCount: number;
  mergeError?: string;
}

/** Test seams of {@link CommandOverlay}. Never set in production. */
export interface OverlaySeams {
  /** Runs right before a merged file or link is renamed into place (host path). */
  beforeRename?: (path: string) => void;
}

/** Trusted construction of a {@link CommandOverlay}. */
export interface CommandOverlayOptions {
  /** The connection's overlay directory (device-owned, outside every write root). */
  overlayDir: string;
  /** The command's effective write roots (resolved), each mounted as an overlay. */
  roots: readonly string[];
  fixed: FixedRules;
  /** Every place the command writes (as `runtimeConfig` lists them), for the rules. */
  writable: readonly string[];
  /** Places the command writes directly (its temporary directory, sandbox home). */
  unvetted: readonly string[];
  /** The staged {@link OVERLAY_MOUNTER} (a private file of the device): what mounts the overlays. */
  mounterPath?: string;
  pythonPath?: string;
  onDiagnostic?: (text: string) => void;
  seams?: OverlaySeams;
  /**
   * The connection's answers of {@link ignoresCase} per root: probed once per root and kept, so a
   * command does not create a probe file in the project on every run. Absent: probed each time.
   */
  caseFolding?: Map<string, boolean>;
}

/**
 * The connection's overlay directory, ready: created private (0700) when missing; an existing
 * one must be a directory of this user, never a link, outside every write root.
 */
async function overlayParent(dir: string, roots: readonly string[]): Promise<void> {
  if (coveredBy(dir, roots) || roots.some((r) => coveredBy(r, [dir])))
    throw new SandboxScopeDeniedError(
      `The device's overlay directory ${dir} overlaps the write root it would hold; open a project outside this program's state directory`,
    );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new SandboxScopeDeniedError(`The device's overlay directory ${dir} is not a directory`);
  if (process.getuid && info.uid !== process.getuid())
    throw new SandboxScopeDeniedError(`The device's overlay directory ${dir} is not this user's`);
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

/** The overlays of one sandboxed command, and their merges into the machine. */
export class CommandOverlay {
  private readonly states: RootState[];
  private readonly dir: string;
  private startedMs = Number.POSITIVE_INFINITY;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private periodic = false;
  private finished = false;
  private readonly dropped = new Set<string>();
  private readonly conflicts = new Set<string>();
  private mergeError: string | undefined;
  /** How many upper entries the last merge listed. */
  private lastEntries = 0;

  private constructor(
    dir: string,
    states: RootState[],
    private readonly options: CommandOverlayOptions,
  ) {
    this.dir = dir;
    this.states = states;
  }

  /** Makes the upper and work directories of every root (nothing is mounted yet). */
  static async create(options: CommandOverlayOptions): Promise<CommandOverlay> {
    await overlayParent(options.overlayDir, options.roots);
    const dir = join(options.overlayDir, randomBytes(8).toString("hex"));
    await mkdir(dir, { mode: 0o700 });
    const states: RootState[] = [];
    try {
      for (const [i, root] of options.roots.entries()) {
        const base = join(dir, String(i));
        const upper = join(base, "upper");
        const work = join(base, "work");
        const mountPoint = join(base, "merged");
        for (const d of [base, upper, work, mountPoint]) await mkdir(d, { mode: 0o700 });
        const cached = options.caseFolding?.get(root);
        const anyCase = cached ?? ignoresCase(root);
        if (cached === undefined) options.caseFolding?.set(root, anyCase);
        states.push({
          root,
          upper,
          work,
          mountPoint,
          policy: new WritePolicy(options.writable, options.fixed, anyCase),
          anyCase,
          seen: new Map(),
          records: new Map(),
          merged: new Set(),
          conflictCopies: new Map(),
          newDirModes: new Map(),
          droppedDirs: new Set(),
        });
      }
    } catch (e) {
      // fresh, shallow and the device's own
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return new CommandOverlay(dir, states, options);
  }

  /** The runtime's `filesystem.linuxOverlays`: each root, bound from its mounted overlay. */
  get mounts(): { path: string; merged: string }[] {
    return this.states.map((s) => ({ path: s.root, merged: s.mountPoint }));
  }

  /** The runtime's `filesystem.linuxOverlayLauncher`: mounts every overlay, then runs bwrap. */
  get launcher(): string[] {
    if (!this.options.mounterPath)
      throw new SandboxScopeDeniedError("The command's overlay needs the device's staged mounter");
    return overlayLauncher(
      this.states.map((s) => ({
        lower: s.root,
        upper: s.upper,
        work: s.work,
        merged: s.mountPoint,
      })),
      this.options.mounterPath,
      this.options.pythonPath,
    );
  }

  /** The command is about to start: what changes on the machine from now on is the person's. */
  start(): void {
    this.startedMs = Date.now();
  }

  /** A background command: merge every {@link OVERLAY_MERGE_INTERVAL_MS} until {@link finish}. */
  startPeriodic(intervalMs = OVERLAY_MERGE_INTERVAL_MS): void {
    if (this.periodic || this.finished) return;
    this.periodic = true;
    const tick = () => {
      this.timer = setTimeout(() => {
        void this.merge().finally(() => {
          if (this.periodic) tick();
        });
      }, intervalMs);
    };
    tick();
  }

  /** One merge, after any merge already running. */
  merge(): Promise<void> {
    const next = this.chain.then(() => this.pass());
    this.chain = next.catch(() => {});
    return next.catch((e) => {
      this.mergeError ??= `The device could not merge the command's writes: ${e instanceof Error ? e.message : String(e)}`;
      this.options.onDiagnostic?.(this.mergeError);
    });
  }

  /** The command ended (or was stopped): the last merge, then the report. */
  async finish(): Promise<OverlayReport> {
    if (!this.finished) {
      this.finished = true;
      this.periodic = false;
      clearTimeout(this.timer);
      const t0 = Date.now();
      await this.merge();
      if (!this.mergeError && this.lastEntries > 0)
        this.options.onDiagnostic?.(
          `Merged ${this.lastEntries} entries of the command's writes in ${Date.now() - t0} ms`,
        );
    }
    return this.report();
  }

  report(): OverlayReport {
    return {
      dropped: reportablePaths(this.dropped),
      droppedCount: this.dropped.size,
      conflicts: reportablePaths(this.conflicts),
      conflictCount: this.conflicts.size,
      ...(this.mergeError ? { mergeError: this.mergeError } : {}),
    };
  }

  /** Removes the overlay's directories, unless a merge failed closed (they are kept for the person). */
  async dispose(): Promise<void> {
    this.periodic = false;
    clearTimeout(this.timer);
    if (this.mergeError) return;
    const failure = await new Promise<string | undefined>((resolve) => {
      const child = spawn(
        this.options.pythonPath ?? OVERLAY_PYTHON,
        ["-I", "-c", OVERLAY_REMOVER, this.dir],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString();
      });
      child.on("error", (e) => resolve(e.message));
      child.on("close", (code) =>
        resolve(code === 0 ? undefined : stderr.trim().split("\n").pop() || `exit ${code}`),
      );
    });
    if (failure) this.options.onDiagnostic?.(`Removing the overlay ${this.dir} failed: ${failure}`);
  }

  private drop(path: string, why: string): void {
    if (this.dropped.has(path)) return;
    this.dropped.add(path);
    this.options.onDiagnostic?.(`Not copied to the machine: ${path} (${why})`);
  }

  private conflict(path: string, copy: string | undefined): void {
    if (!this.conflicts.has(path))
      this.options.onDiagnostic?.(
        copy
          ? `Changed on the machine while the command ran: ${path} was kept, the command's version is ${copy}`
          : `Changed on the machine while the command ran: ${path} was kept, the command's removal was not applied`,
      );
    this.conflicts.add(path);
  }

  private async pass(): Promise<void> {
    if (this.mergeError) return;
    const listings: Listed[][] = [];
    for (const s of this.states) {
      const listing = await this.list(s.upper);
      if (!listing.ok) {
        this.mergeError = listing.limit
          ? `The command wrote more than ${OVERLAY_MAX_ENTRIES.toLocaleString("en")} entries or ${OVERLAY_MAX_BYTES / 1024 ** 3} GiB under ${s.root}, so none of its writes were copied to the machine; they are kept in ${s.upper}. Copy what you need from there and delete it, or do the work in smaller steps.`
          : listing.unsupported
            ? `The command's writes under ${s.root} hold an overlay entry the device cannot merge (${listing.unsupported}), so none were copied to the machine; they are kept in ${s.upper}.`
            : `The device could not read the command's writes under ${s.root} (${listing.error}), so none were copied to the machine; they are kept in ${s.upper}.`;
        this.options.onDiagnostic?.(this.mergeError);
        return;
      }
      listings.push(listing.entries);
    }
    this.lastEntries = listings.reduce((n, l) => n + l.length, 0);
    for (const [i, s] of this.states.entries()) await this.apply(s, listings[i] as Listed[]);
  }

  private list(upper: string): Promise<Listing> {
    return new Promise((resolve) => {
      const child = spawn(
        this.options.pythonPath ?? OVERLAY_PYTHON,
        ["-I", "-c", OVERLAY_LISTER, upper, String(OVERLAY_MAX_ENTRIES), String(OVERLAY_MAX_BYTES)],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const chunks: Buffer[] = [];
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.stderr.on("data", (c: Buffer) => {
        if (stderr.length < 4096) stderr += c.toString();
      });
      child.on("error", (e) => resolve({ ok: false, error: e.message }));
      child.on("close", (code) => {
        const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
        const last = lines.length
          ? (JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>)
          : {};
        if (last.limit) return resolve({ ok: false, limit: String(last.limit) });
        if (last.unsupported)
          return resolve({ ok: false, unsupported: `${last.unsupported}: ${last.what}` });
        if (code !== 0 || !last.end)
          return resolve({ ok: false, error: stderr.trim().split("\n").pop() || `exit ${code}` });
        resolve({ ok: true, entries: lines.slice(0, -1).map((l) => JSON.parse(l) as Listed) });
      });
    });
  }

  /** Runs `fn` pinned to the directory `abs`; a swapped link or a vanished path is a race. */
  private at<T>(abs: string, fn: () => T): T {
    return pinned(abs, () => new MergeRace(abs), fn);
  }

  private isConflict(s: RootState, rel: string, host: BigIntStats | undefined): boolean {
    const record = s.records.get(rel);
    if (record) return !sameAs(host, record);
    return host !== undefined && Number(host.ctimeNs / 1_000_000n) > this.startedMs;
  }

  private async apply(s: RootState, entries: Listed[]): Promise<void> {
    const present = new Set(entries.map((e) => e.p));
    const children = new Map<string, Set<string>>();
    for (const e of entries) {
      const parent = e.p.includes("/") ? e.p.slice(0, e.p.lastIndexOf("/")) : "";
      let set = children.get(parent);
      if (!set) {
        set = new Set();
        children.set(parent, set);
      }
      set.add(e.p.slice(e.p.lastIndexOf("/") + 1));
    }
    const skipped = s.droppedDirs;
    const under = (rel: string) => {
      for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1))
        if (skipped.has(rel.slice(0, i))) return true;
      return false;
    };
    const madeDirs: string[] = [];
    for (const [n, e] of entries.entries()) {
      if (n % 256 === 255) await new Promise((r) => setImmediate(r));
      if (under(e.p)) continue;
      const sig = `${e.t}:${e.o ?? ""}:${e.i}:${e.mt}:${e.ct}:${e.s}:${e.l ?? ""}`;
      if (s.seen.get(e.p) === sig) continue;
      skipped.delete(e.p);
      const host = join(s.root, e.p);
      let done = true;
      try {
        switch (e.t) {
          case "d":
            done = await this.directory(s, e, host, children.get(e.p) ?? new Set(), madeDirs);
            if (!done) skipped.add(e.p);
            break;
          case "f":
          case "l":
            await this.leaf(s, e, host);
            break;
          case "w":
            this.removal(s, e.p, host);
            break;
          case "u":
            this.drop(host, "the command made it unreadable");
            skipped.add(e.p);
            break;
          case "x":
            this.drop(host, "its name is not UTF-8");
            skipped.add(e.p);
            break;
          default:
            // sockets, pipes, devices: nothing to copy
            break;
        }
      } catch (err) {
        if (errnoOf(err) === "ENAMETOOLONG") this.drop(host, "its path is too long to merge");
        else if (err instanceof MergeRace || isMissing(err))
          this.drop(host, "the path changed on the machine during the merge");
        else throw err;
        if (e.t === "d") skipped.add(e.p);
      }
      s.seen.set(e.p, sig);
    }
    // what an earlier merge put on the machine and the command has removed since (no whiteout:
    // a path made during the command leaves none), deepest first
    for (const rel of [...s.merged].sort((a, b) => b.length - a.length)) {
      if (present.has(rel)) continue;
      s.merged.delete(rel);
      s.seen.delete(rel);
      try {
        this.removal(s, rel, join(s.root, rel));
      } catch (err) {
        if (!(err instanceof MergeRace) && !isMissing(err) && errnoOf(err) !== "ENAMETOOLONG")
          throw err;
      }
    }
    // the modes of the new directories, deepest first; the owner keeps every right on them, so a
    // later merge can still write beneath
    for (const rel of madeDirs.sort((a, b) => b.length - a.length)) {
      const mode = s.newDirModes.get(rel);
      if (mode === undefined) continue;
      const host = join(s.root, rel);
      try {
        this.at(dirname(host), () => {
          const fd = openSync(
            basename(host),
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
          try {
            fchmodSync(fd, (mode & 0o777) | 0o700);
          } finally {
            closeSync(fd);
          }
        });
      } catch {
        // gone or swapped meanwhile: nothing to set
      }
    }
  }

  /** A directory of the upper layer. False when it and what lies beneath it are dropped. */
  private async directory(
    s: RootState,
    e: Listed,
    host: string,
    kept: Set<string>,
    madeDirs: string[],
  ): Promise<boolean> {
    const existing = this.at(dirname(host), () => lstatOrUndefined(basename(host)));
    if (existing?.isDirectory()) {
      // an opaque directory replaces the machine's: what the command does not have goes
      if (e.o) {
        const names = this.at(host, () => readdirSync("."));
        for (const name of names)
          if (!kept.has(name)) this.removal(s, `${e.p}/${name}`, join(host, name));
      }
      return true;
    }
    if (existing && !this.removeTree(s, e.p, host, existing)) {
      this.drop(host, "the machine holds something else there that may not be removed");
      return false;
    }
    if (!s.policy.allows(host, "create", "directory")) {
      this.drop(host, "the device's write rules refuse it");
      return false;
    }
    this.at(dirname(host), () => {
      try {
        mkdirSync(basename(host), 0o700);
      } catch (err) {
        if (errnoOf(err) !== "EEXIST") throw err;
        if (!lstatSync(basename(host)).isDirectory()) throw new MergeRace(host);
      }
    });
    s.merged.add(e.p);
    s.newDirModes.set(e.p, e.m ?? 0o755);
    madeDirs.push(e.p);
    return true;
  }

  /** A file or link of the upper layer. */
  private async leaf(s: RootState, e: Listed, host: string): Promise<void> {
    const kind: WriteKind = e.t === "l" ? "symlink" : "file";
    if (
      kind === "symlink" &&
      linkReachesUnvetted(host, e.l as string, this.options.unvetted, s.anyCase)
    ) {
      this.drop(host, "a link into a .git or into the command's own temporary places");
      return;
    }
    const existing = this.at(dirname(host), () => lstatOrUndefined(basename(host)));
    const op: WriteOp = existing?.isFile() && kind === "file" ? "write" : "create";
    const refused =
      !s.policy.allows(host, op, kind) ||
      (existing !== undefined &&
        op === "create" &&
        !s.policy.allows(host, "unlink", kindOf(existing)));
    if (refused) {
      this.drop(host, "the device's write rules refuse it");
      return;
    }
    if (s.conflictCopies.has(e.p) || this.isConflict(s, e.p, existing)) {
      const copy =
        s.conflictCopies.get(e.p) ?? `${host}${CONFLICT_MARK}${randomBytes(4).toString("hex")}`;
      if (!s.policy.allows(copy, "create", kind)) {
        this.drop(
          host,
          "changed on the machine meanwhile, and its conflict copy's name is protected",
        );
        return;
      }
      s.conflictCopies.set(e.p, copy);
      await this.place(s, e, copy);
      this.conflict(host, copy);
      return;
    }
    if (existing?.isDirectory() && !this.removeTree(s, e.p, host, existing)) {
      this.drop(host, "the machine holds a directory there that may not be removed");
      return;
    }
    const placed = await this.place(s, e, host);
    s.records.set(e.p, recordOf(placed));
    s.merged.add(e.p);
  }

  /**
   * Writes the upper entry `e` of `s` at `target`: a temporary name in the pinned parent, then a
   * rename there in a second pinned block. The parent's descriptor, taken in the first block, takes
   * the temporary name back if the parent moved meanwhile (Linux: `/proc/self/fd`).
   */
  private async place(s: RootState, e: Listed, target: string): Promise<BigIntStats | undefined> {
    const parent = dirname(target);
    const name = basename(target);
    const temp = `.capybara-merge-${randomBytes(8).toString("hex")}`;
    let src: number | undefined;
    let dst: number | undefined;
    let dirFd: number | undefined;
    let made = false;
    try {
      if (e.t !== "l") {
        const upperPath = join(s.upper, e.p);
        src = this.at(dirname(upperPath), () =>
          openSync(
            basename(upperPath),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          ),
        );
        if (!fstatSync(src).isFile()) throw new MergeRace(target);
      }
      this.at(parent, () => {
        dirFd = openSync(".", constants.O_RDONLY | constants.O_DIRECTORY);
        if (e.t === "l") symlinkSync(e.l as string, temp);
        else
          dst = openSync(
            temp,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
        made = true;
      });
      if (src !== undefined && dst !== undefined) {
        await copyFd(src, dst, fstatSync(src).size);
        fchmodSync(dst, (e.m ?? 0o644) & 0o777);
      }
      const ours = lstatSync(`/proc/self/fd/${dirFd}/${temp}`, { bigint: true }).ino;
      this.options.seams?.beforeRename?.(target);
      return this.at(parent, () => {
        if (lstatOrUndefined(temp)?.ino !== ours) throw new MergeRace(target);
        if (lstatOrUndefined(name)?.isDirectory()) throw new MergeRace(target);
        renameSync(temp, name);
        made = false;
        return lstatOrUndefined(name);
      });
    } finally {
      if (made && dirFd !== undefined)
        try {
          unlinkSync(`/proc/self/fd/${dirFd}/${temp}`);
        } catch {}
      for (const fd of [src, dst, dirFd]) if (fd !== undefined) closeSync(fd);
    }
  }

  /** A removal by the command (a whiteout, or a merged path gone from the upper layer). */
  private removal(s: RootState, rel: string, host: string): void {
    const existing = this.at(dirname(host), () => lstatOrUndefined(basename(host)));
    if (!existing) {
      s.records.set(rel, { absent: true });
      return;
    }
    this.removeTree(s, rel, host, existing);
  }

  /**
   * Removes `host` bottom up as the rules allow, each entry by itself; a path changed on the
   * machine meanwhile stays (a conflict). True when it is gone.
   */
  private removeTree(s: RootState, rel: string, host: string, info: BigIntStats): boolean {
    const kind = kindOf(info);
    if (this.isConflict(s, rel, info) && kind !== "directory") {
      this.conflict(host, undefined);
      return false;
    }
    let empty = true;
    if (kind === "directory") {
      const names = this.at(host, () => readdirSync("."));
      for (const name of names) {
        const childRel = `${rel}/${name}`;
        const child = join(host, name);
        const childInfo = this.at(host, () => lstatOrUndefined(name));
        if (childInfo && !this.removeTree(s, childRel, child, childInfo)) empty = false;
      }
    }
    if (!s.policy.allows(host, "unlink", kind)) {
      // a directory the rules keep stays, empty or not (on macOS git's rmdir fails silently too)
      if (kind !== "directory") this.drop(host, "the device's write rules refuse its removal");
      return false;
    }
    if (!empty) return false;
    this.at(dirname(host), () => {
      const now = lstatOrUndefined(basename(host));
      if (!now) return;
      if (now.ino !== info.ino) throw new MergeRace(host);
      if (now.isDirectory()) rmdirSync(basename(host));
      else unlinkSync(basename(host));
    });
    s.records.set(rel, { absent: true });
    s.merged.delete(rel);
    return true;
  }

  /** Where the overlay keeps its directories (for messages). */
  get path(): string {
    return this.dir;
  }
}

const readAsync = promisify(read);

/** Copies `size` bytes; small files in one synchronous loop, large ones without blocking. */
async function copyFd(src: number, dst: number, size: number): Promise<void> {
  const buf = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 1 << 20));
  const big = size > 4 << 20;
  for (;;) {
    const n = big
      ? (await readAsync(src, buf, 0, buf.length, null)).bytesRead
      : readSync(src, buf, 0, buf.length, null);
    if (n === 0) return;
    let off = 0;
    while (off < n) off += writeSync(dst, buf, off, n - off);
  }
}
