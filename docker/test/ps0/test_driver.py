"""Controller checks without Docker or a provider."""

import unittest
from unittest.mock import patch

import driver


class Admission(unittest.TestCase):
    def test_no_emulation(self):
        driver.require_native("Linux", "x86_64", "linux/amd64")
        for host in [
            ("Darwin", "arm64", "linux/amd64"),
            ("Linux", "aarch64", "linux/amd64"),
            ("Linux", "x86_64", "linux/arm64"),
        ]:
            with self.assertRaises(RuntimeError):
                driver.require_native(*host)

    def test_retirement(self):
        slot = driver.Slot.__new__(driver.Slot)
        slot.pid = "7"
        slot.lost = False
        slot.debt = ["boot", "2", "session", "lane"]
        ack = ["retired", *slot.debt, slot.pid, "5", "10", "cancel"]
        for i in range(6):
            stale = ack.copy()
            stale[i] = "stale"
            self.assertFalse(slot.accept(stale))
            self.assertTrue(slot.debt)
        self.assertFalse(slot.accept(ack, reason="eof"))
        self.assertTrue(slot.accept(ack))
        self.assertFalse(slot.accept(ack))

    @patch("driver.d")
    def test_removal(self, docker):
        slot = driver.Slot.__new__(driver.Slot)
        slot.lost = True
        slot.debt = ["boot", "2", "session", "lane"]
        slot.stop_verified = False
        slot.slot = "container"
        self.assertFalse(slot.replacement_allowed())
        slot.stop_verified = True
        docker.return_value = slot.slot
        self.assertFalse(slot.replacement_allowed())
        docker.return_value = ""
        self.assertTrue(slot.replacement_allowed())

    def test_diagnostics(self):
        self.assertIsNone(driver.check_failure("private data"))
        self.assertIsNone(
            driver.check_failure("slot check failed line 9 errno 2 private")
        )
        self.assertEqual(
            driver.check_failure("guard check failed line 33 errno 1"),
            "guard.c:33 errno=1",
        )
        self.assertEqual(
            driver.check_failure("slot check failed line 9 errno 2"),
            "slot.c:9 errno=2",
        )

    @patch("driver.d")
    def test_role_loss(self, docker):
        slot = driver.Slot.__new__(driver.Slot)
        slot.role = "peer"
        slot.proc = unittest.mock.Mock()
        slot.peer = unittest.mock.Mock()
        slot.send = unittest.mock.Mock()
        slot.pid = "7"
        slot.lost = False
        slot.debt = ["boot", "2", "session", "lane"]
        slot.recv = lambda: ["retired", *slot.debt, slot.pid, "5", "10", "eof"]
        self.assertEqual(slot.finish("disconnect"), 5)
        docker.assert_called_once_with("kill", "peer")
        slot.send.assert_not_called()
        self.assertIsNone(slot.debt)
