import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";

/** The interpreter of {@link OVERLAY_LISTER} (the device's host helpers use the same). */
export const OVERLAY_PYTHON = "/usr/bin/python3";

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
