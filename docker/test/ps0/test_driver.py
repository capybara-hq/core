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
        ack = ["retired", *slot.debt, slot.pid, "5", "10"]
        for i in range(6):
            stale = ack.copy()
            stale[i] = "stale"
            self.assertFalse(slot.accept(stale))
            self.assertTrue(slot.debt)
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
