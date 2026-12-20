"""Build one new, private hosted E2B template. Requires Python 3.10+."""

import http.client
import json
import os
import re
import sys
import time
from pathlib import Path

IMAGE = "ghcr.io/capybara-hq/capybara-sandbox@sha256:61dd0f2ee44b5a3a86f15fe0aa3ceb8c0d0e1abe5664621c4c9e48178ed72c83"


def request(path, expected, body=None):
    conn = http.client.HTTPSConnection("api.e2b.app", timeout=15)
    try:
        headers = {"X-API-Key": os.environ["E2B_API_KEY"]}
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body), headers)
        reply = conn.getresponse()
        if reply.status != expected:
            raise SystemExit(f"{path} returned HTTP {reply.status}, expected {expected}")
        return json.loads(reply.read()) if expected != 202 or path == "/v3/templates" else None
    finally:
        conn.close()


def build(alias):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", alias):
        raise SystemExit("Use a fresh lowercase alias")
    lookup = f"/templates/aliases/{alias}"
    if request(lookup, 404).get("code") != 404:
        raise SystemExit("Cannot establish that the alias is free")
    source = Path(__file__).with_name("step.py").read_text()
    command = "/usr/bin/python3 -I - --build <<'PYTHON'\n" + source + "\nPYTHON"
    info = request("/v3/templates", 202, {"name": alias, "cpuCount": 1, "memoryMB": 2048})
    template, job = info["templateID"], info["buildID"]
    if (info.get("public") is not False or not re.fullmatch(r"[a-z0-9]{1,56}", template)
            or not re.fullmatch(r"[a-f0-9-]{36}", job)):
        raise SystemExit("Expected a new private template and build ID")
    print(f"Template {template}, build {job}", flush=True)
    path = f"/templates/{template}/builds/{job}"
    request("/v2" + path, 202, {
        "fromImage": IMAGE,
        "steps": [{"type": "RUN", "args": [command, "root"], "force": True}],
    })
    deadline = time.monotonic() + 1200
    offset = 0
    while time.monotonic() < deadline:
        poll = request(f"{path}/status?logsOffset={offset}", 200)
        if poll["status"] == "ready":
            result = request(lookup, 200)
            if result.get("public") is not False or result.get("templateID") != template:
                raise SystemExit("Private alias verification failed")
            print(f"Verified private alias {alias} for {template}")
            return
        if poll["status"] not in ("waiting", "building"):
            raise SystemExit("Template failed. Check the build log in E2B.")
        offset += len(poll.get("logEntries") or [])
        time.sleep(3)
    raise SystemExit("Build still pending. Check E2B before retrying.")


if __name__ == "__main__":
    if len(sys.argv) != 2 or not os.environ.get("E2B_API_KEY"):
        raise SystemExit("Set E2B_API_KEY and pass a new alias")
    try:
        build(sys.argv[1])
    except Exception:
        # Never print provider bodies, request headers or network exception details.
        raise SystemExit("Build request failed. Check E2B before retrying.") from None
