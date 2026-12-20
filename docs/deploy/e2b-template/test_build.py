"""Check the hosted build request without credentials or network access."""

import io
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import build


class BuildTests(unittest.TestCase):
    def test_occupied_alias_never_requests_a_build(self):
        with patch("build.request", return_value={"code": 200}) as request:
            with self.assertRaises(SystemExit):
                build.build("occupied")
            request.assert_called_once_with("/templates/aliases/occupied", 404)

    def test_public_template_never_triggers_a_build(self):
        with patch("build.request", side_effect=[{"code": 404}, {
                "templateID": "template", "buildID": "a" * 36, "public": True}]) as request:
            with self.assertRaises(SystemExit):
                build.build("fresh")
            self.assertEqual(request.call_count, 2)

    def test_pinned_image_one_root_step_and_no_start_command(self):
        info = {"templateID": "template", "buildID": "a" * 36, "public": False}
        replies = [{"code": 404}, info, None, {"status": "ready"}, info]
        with patch("build.request", side_effect=replies) as request, redirect_stdout(io.StringIO()):
            build.build("fresh")
        body = request.call_args_list[2].args[2]
        self.assertEqual(set(body), {"fromImage", "steps"})
        self.assertRegex(body["fromImage"], r"^ghcr\.io/capybara-hq/capybara-sandbox@sha256:[0-9a-f]{64}$")
        step, = body["steps"]
        self.assertEqual(step["type"], "RUN")
        command, user = step["args"]
        self.assertEqual(user, "root")
        self.assertIn("--build", command)
        self.assertIn(Path(__file__).with_name("step.py").read_text(), command)


if __name__ == "__main__":
    unittest.main()
