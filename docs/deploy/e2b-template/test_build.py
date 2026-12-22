"""Check the hosted build request without credentials or network access."""

import io
import json
import os
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import build


class BuildTests(unittest.TestCase):
    def setUp(self):
        self.info = {"templateID": "template", "buildID": "a" * 36, "public": False}
        self.alias = dict(self.info)
        self.pages = {"": ([{"templateID": "old"}], "next"), "next": ([], None)}
        self.jobs = [self.info]
        self.posts = []
        self.output = io.StringIO()
        self.fail_post = None

    def request(self, path, expected, body=None, **opts):
        if body is not None:
            self.posts.append((path, body, opts))
            if len(self.posts) == self.fail_post:
                raise OSError("network")
            return self.info
        if path.startswith("/templates/aliases/"):
            return self.alias if self.posts else {"code": 404}
        if "/status?" in path:
            return {"status": "ready"}
        self.fail(f"Unexpected GET {path}")

    def run_builder(self):
        def page(path, token):
            if path == "/v2/templates":
                return self.pages[token]
            self.assertEqual(path, "/templates/template/builds")
            return self.jobs, None

        with patch("build.request", self.request), patch("build.page", page), redirect_stdout(self.output):
            build.build("fresh")

    def test_occupied_alias_never_requests_a_build(self):
        with patch("build.request", return_value={"code": 200}) as request:
            with self.assertRaises(SystemExit):
                build.build("occupied")
            request.assert_called_once_with("/templates/aliases/occupied", 404)

    def test_existing_id_on_later_page_stops_before_trigger(self):
        self.pages["next"] = ([self.info], None)
        self.refused()

    def test_other_build_on_concurrently_created_template_refuses(self):
        self.jobs.append({"buildID": "another"})
        self.refused()

    def test_alias_changed_before_trigger(self):
        self.alias["templateID"] = "other"
        self.refused()

    def test_public_template_never_triggers_a_build(self):
        self.info["public"] = True
        self.refused()

    def refused(self):
        with self.assertRaises(SystemExit):
            self.run_builder()
        self.assertEqual([p[0] for p in self.posts], ["/v3/templates"])
        self.assertIn("template", self.output.getvalue())
        self.assertIn("empty", self.output.getvalue())

    def test_incomplete_listing_never_registers(self):
        self.pages["next"] = ([], "next")
        with self.assertRaises(SystemExit):
            self.run_builder()
        self.assertFalse(self.posts)

    def test_uncertain_registration_reports_alias(self):
        self.fail_post = 1
        with self.assertRaises(OSError):
            self.run_builder()
        self.assertIn("fresh", self.output.getvalue())
        self.assertIn("empty", self.output.getvalue())

    def test_failed_trigger_reports_possible_empty_template(self):
        self.fail_post = 2
        with self.assertRaises(OSError):
            self.run_builder()
        self.assertIn("empty", self.output.getvalue())
        self.assertIn("template", self.output.getvalue())

    def test_registration_header(self):
        with patch("build.http.client.HTTPSConnection") as client, patch.dict(os.environ, {"E2B_API_KEY": "test"}):
            response = client.return_value.getresponse.return_value
            response.status = 202
            response.read.return_value = json.dumps(self.info).encode()
            build.request("/v3/templates", 202, {}, idempotency_key="abc")
            self.assertEqual(client.return_value.request.call_args.args[3]["Idempotency-Key"], "abc")

    def test_pinned_image_one_root_step_and_no_start_command(self):
        self.run_builder()
        self.assertRegex(self.posts[0][2]["idempotency_key"], r"^[a-f0-9-]{36}$")
        body = self.posts[1][1]
        self.assertEqual(set(body), {"fromImage", "steps"})
        self.assertRegex(body["fromImage"], r"^ghcr\.io/capybara-hq/capybara-sandbox@sha256:[0-9a-f]{64}$")
        step, = body["steps"]
        self.assertEqual(step["type"], "RUN")
        command, user = step["args"]
        self.assertEqual(user, "root")
        self.assertIn("--build", command)
        directory = Path(__file__).resolve().parents[3] / "packages/kernel/src/sandbox/e2b-template"
        recipe = json.loads((directory / "recipe.json").read_bytes())
        self.assertEqual(body["fromImage"], recipe["image"])
        self.assertEqual(self.posts[0][1], {"name": "fresh", "cpuCount": 1, "memoryMB": 2048})
        self.assertTrue(step["force"])
        source = (directory / "step.py").read_bytes().decode("utf-8")
        self.assertEqual(command, f"/usr/bin/python3 -I - --build <<'PYTHON'\n{source}\nPYTHON")


if __name__ == "__main__":
    unittest.main()
