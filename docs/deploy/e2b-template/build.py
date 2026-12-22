"""Build one new, private hosted E2B template. Requires Python 3.10+."""

import http.client
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode

RECIPE_DIR = Path(__file__).resolve().parents[3] / "packages/kernel/src/sandbox/e2b-template"
RECIPE = json.loads((RECIPE_DIR / "recipe.json").read_bytes())


def request(path, expected, body=None, *, idempotency_key=None, paginated=False):
    conn = http.client.HTTPSConnection("api.e2b.app", timeout=15)
    try:
        headers = {"X-API-Key": os.environ["E2B_API_KEY"]}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body), headers)
        reply = conn.getresponse()
        if reply.status != expected:
            raise SystemExit(f"{path} returned HTTP {reply.status}, expected {expected}")
        if paginated:
            return json.loads(reply.read()), reply.getheader("X-Next-Token")
        if expected != 202 or path == "/v3/templates":
            return json.loads(reply.read())
    finally:
        conn.close()


def page(path, token):
    query = {"limit": 100}
    if token:
        query["nextToken"] = token
    return request(path + "?" + urlencode(query), 200, paginated=True)


def ids(path, field):
    seen = set()
    result = set()
    token = ""
    while token not in seen and len(seen) < 1000:
        seen.add(token)
        rows, token = page(path, token)
        if not isinstance(rows, list) or (not rows and token is not None):
            break
        for row in rows:
            value = row.get(field)
            if not isinstance(value, str) or not value or value in result:
                raise SystemExit("Invalid or duplicate ID in template inventory")
            result.add(value)
        if token is None:
            return result
    raise SystemExit("Incomplete template inventory")


def check_alias(lookup, template):
    result = request(lookup, 200)
    if result.get("public") is not False or result.get("templateID") != template:
        raise SystemExit("Private alias verification failed")


def build(alias):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", alias):
        raise SystemExit("Use a fresh lowercase alias")
    lookup = f"/templates/aliases/{alias}"
    if request(lookup, 404).get("code") != 404:
        raise SystemExit("Cannot establish that the alias is free")
    source = (RECIPE_DIR / "step.py").read_bytes().decode("utf-8")
    command = "/usr/bin/python3 -I - --build <<'PYTHON'\n" + source + "\nPYTHON"
    existing = ids("/v2/templates", "templateID")
    target = f"alias {alias}"
    try:
        info = request("/v3/templates", 202, {"name": alias, "cpuCount": RECIPE["cpu"], "memoryMB": RECIPE["memory"]},
                       idempotency_key=str(uuid.uuid4()))
        template, job = info.get("templateID"), info.get("buildID")
        if not isinstance(template, str) or not re.fullmatch(r"[a-z0-9]{1,56}", template):
            raise SystemExit("Missing template ID")
        target = f"template {template}"
        path = f"/templates/{template}/builds"
        if template in existing or info.get("public") is not False:
            raise SystemExit("Refusing an existing or public template")
        if not isinstance(job, str) or not re.fullmatch(r"[a-f0-9-]{36}", job):
            raise SystemExit("Missing build ID")
        # A concurrent registration after the inventory can have claimed this alias.
        if ids(path, "buildID") != {job}:
            raise SystemExit("Expected exactly this registration and no earlier builds")
        check_alias(lookup, template)
        print(f"Template {template}, build {job}", flush=True)
        path += "/" + job
        request("/v2" + path, 202, {
            "fromImage": RECIPE["image"],
            "steps": [{"type": "RUN", "args": [command, "root"], "force": True}],
        })
    except (Exception, SystemExit):
        print(f"Check {target} in E2B for a possible empty template. Nothing was deleted.", flush=True)
        raise
    deadline = time.monotonic() + 1200
    offset = 0
    while time.monotonic() < deadline:
        poll = request(f"{path}/status?logsOffset={offset}", 200)
        if poll["status"] == "ready":
            check_alias(lookup, template)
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
