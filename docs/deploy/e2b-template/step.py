"""Run inside the private E2B template only. Without --build, verify without changes."""

import os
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


def verify(expected=ALLOWED):
    paths = subprocess.check_output(["find", "/", "-xdev", "-perm", "/6000", "-type", "f", "-print0"])
    actual = {os.fsdecode(p) for p in paths.split(b"\0") if p}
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
