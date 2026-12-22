"""Offline checks. Never chmod files on the test host."""

import stat
import tempfile
from pathlib import Path
import unittest
from types import SimpleNamespace
from unittest.mock import call, patch

import step


class InventoryTests(unittest.TestCase):
    def test_mounts_and_capabilities(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nested = root / "other" / "child"
            nested.mkdir(parents=True)
            for path in [root / "a", root / "other/b", nested / "c"]:
                path.touch()
                path.chmod(0o4755)
            mounts = {tmp: False, str(root / "other"): True, str(nested): False}
            with patch("step.os.listxattr", create=True, return_value=[]):
                self.assertEqual(step.inventory(tmp, mounts), {str(root / "a"), str(nested / "c")})
            (root / "a").chmod(0o755)
            with patch("step.os.listxattr", create=True, return_value=["security.capability"]):
                with self.assertRaisesRegex(RuntimeError, "capability"):
                    step.inventory(tmp, mounts)

    def test_escaped_mount(self):
        self.assertEqual(step.mounts_from([r"1 2 3:4 / /a\040b rw,nosuid - tmpfs tmpfs rw"]), {"/a b": True})


class TemplateStepTests(unittest.TestCase):
    def setUp(self):
        self.mode = 0o4755
        self.uid = self.gid = 0
        self.package = "fuse3"
        self.kind = stat.S_IFREG
        self.files = set(step.ALLOWED)
        self.files_before = self.files | set(step.HELPERS)
        self.calls = []

        def metadata(fd):
            return SimpleNamespace(st_mode=self.kind | self.mode, st_uid=self.uid,
                                   st_gid=self.gid, st_nlink=1)

        def output(args):
            path = args[-1]
            package = self.package if path.endswith("fusermount3") else "nfs-common"
            return f"{package}: {path}\n".encode()

        files = patch("step.inventory", side_effect=lambda: self.files if self.calls else self.files_before)
        files.start()
        self.addCleanup(files.stop)
        for name, action in [
            ("os.geteuid", lambda: 0), ("os.path.realpath", lambda p: p),
            ("os.open", lambda path, flags: path), ("os.close", lambda fd: None),
            ("os.fstat", metadata), ("subprocess.check_output", output),
            ("os.fchmod", lambda fd, mode: self.calls.append(call(fd, mode))),
        ]:
            mock = patch("step." + name, side_effect=action)
            mock.start()
            self.addCleanup(mock.stop)

    def test_only_setuid_is_cleared(self):
        step.build()
        self.assertCountEqual(self.calls, [call(p, 0o755) for p in step.HELPERS])

    def test_drift_refuses_before_either_change(self):
        for field, value in [("package", "other"), ("uid", 1), ("gid", 1),
                             ("kind", stat.S_IFLNK), ("mode", 0o4777),
                             ("files_before", self.files)]:
            with self.subTest(field=field), patch.object(self, field, value):
                with self.assertRaises(RuntimeError):
                    step.build()
                self.assertEqual(self.calls, [])

    def test_unexpected_or_missing_file_after_build_refuses(self):
        for files in [self.files | {"/unexpected"}, self.files - {"/usr/bin/sudo"}]:
            with self.subTest(files=files), patch.object(self, "files", files):
                self.calls.clear()
                with self.assertRaises(RuntimeError):
                    step.build()


if __name__ == "__main__":
    unittest.main()
