"""Run inside the private E2B template only. Without --build, verify without changes."""

import os
import re
import stat
import subprocess
import sys
from contextlib import ExitStack

# capybara-hq/plugins 870d2b97, image/cap/supervisor SETUID_ALLOWLIST.
ALLOWED = {
    "/usr/bin/chage",
    "/usr/bin/chfn",
    "/usr/bin/chsh",
    "/usr/bin/expiry",
    "/usr/bin/gpasswd",
    "/usr/bin/mount",
    "/usr/bin/newgrp",
    "/usr/bin/passwd",
    "/usr/bin/ssh-agent",
    "/usr/bin/su",
    "/usr/bin/sudo",
    "/usr/bin/umount",
    "/usr/lib/openssh/ssh-keysign",
    "/usr/sbin/unix_chkpwd",
}
HELPERS = {"/usr/sbin/mount.nfs": "nfs-common", "/usr/bin/fusermount3": "fuse3"}


def mounts_from(lines):
    mounts = {}
    for line in lines:
        fields = line.split()
        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
        mounts[path] = "nosuid" in fields[5].split(",")
    return mounts


def inventory(root="/", mounts=None):
    # Mirror the supervisor's mount rules. Include the workspace here as well,
    # since the supervisor checks it separately during settle and harden.
    if mounts is None:
        with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as stream:
            mounts = mounts_from(stream)
    pending = [(root, mounts[root])]
    files = set()
    while pending:
        directory, nosuid = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                path = entry.path
                if path in ("/proc", "/sys", "/dev"):
                    continue
                mode = entry.stat(follow_symlinks=False).st_mode
                if stat.S_ISDIR(mode):
                    # A nested mount can re-enable setid even below a nosuid mount.
                    pending.append((path, mounts.get(path, nosuid)))
                elif not nosuid and stat.S_ISREG(mode):
                    if "security.capability" in os.listxattr(path, follow_symlinks=False):
                        raise RuntimeError(f"Unexpected file capability on {path}")
                    if mode & (stat.S_ISUID | stat.S_ISGID):
                        files.add(path)
    return files


def verify(expected=ALLOWED):
    actual = inventory()
    if actual != expected:
        raise RuntimeError(f"Unexpected {sorted(actual - expected)}, missing {sorted(expected - actual)}")


def build():
    if os.geteuid() != 0:
        raise RuntimeError("The template step requires root")
    verify(ALLOWED | set(HELPERS))
    with ExitStack() as stack:
        checked = {}
        for path, package in HELPERS.items():
            if os.path.realpath(path) != path:
                raise RuntimeError(f"Unexpected link at {path}")
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            stack.callback(os.close, fd)
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                    info.st_uid != 0 or info.st_gid != 0 or stat.S_IMODE(info.st_mode) != 0o4755):
                raise RuntimeError(f"Expected a root-owned 4755 regular file at {path}")
            owner = subprocess.check_output(["dpkg", "-S", path])
            if owner != f"{package}: {path}\n".encode():
                raise RuntimeError(f"Expected {package} to own {path}")
            checked[fd] = stat.S_IMODE(info.st_mode)
        # Change the same files we inspected, only after both checks pass.
        for fd, mode in checked.items():
            os.fchmod(fd, mode & ~stat.S_ISUID)
    verify()


if __name__ == "__main__":
    if sys.argv[1:] == ["--build"]:
        build()
    else:
        verify()
