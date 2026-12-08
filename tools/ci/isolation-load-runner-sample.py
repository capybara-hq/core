"""Read the CI runner's counters and lane diagnostics from its private Docker Engine."""

import http.client
import json
import os
from pathlib import Path
import socket
import sys
import time
from urllib.parse import urlencode


engine, out, parent = sys.argv[1:]
out = Path(out)
engine_pidfile = Path(engine).with_name("docker.pid")
guard_pidfile = out / "logs/engine-guard.pid"


class EngineClient(http.client.HTTPConnection):
    def __init__(self):
        super().__init__("localhost", timeout=2)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(engine)


def engine_json(path):
    conn = EngineClient()
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        if response.status != 200:
            return None
        return json.load(response)
    finally:
        conn.close()


def cpu_stat(pid_file):
    try:
        pid = int(pid_file.read_text())
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        return {"pid": pid, "startTicks": int(fields[19]), "cpuTicks": int(fields[11]) + int(fields[12])}
    except (OSError, ValueError, IndexError):
        return None


filt = urlencode({"filters": json.dumps({"label": ["com.capybara.extension-sandbox=1"]})})
known_pids = {}
last_loop = {}


def sample_lanes():
    lanes = []
    containers = engine_json("/containers/json?" + filt) or []
    for container in containers:
        container_id = container["Id"]
        lane_id = next(
            (name.removeprefix("/capybara-extension-") for name in container["Names"]
             if name.startswith("/capybara-extension-")),
            None,
        )
        if not lane_id:
            continue
        if container_id not in known_pids:
            details = engine_json(f"/containers/{container_id}/json")
            if not details or not details["State"]["Pid"]:
                continue
            known_pids[container_id] = details["State"]["Pid"]
        pid = known_pids[container_id]
        try:
            sample = json.loads(Path(f"/proc/{pid}/root/tmp/cil-event-loop.json").read_text())
        except (OSError, ValueError):
            continue
        if last_loop.get(lane_id) != sample["at"]:
            last_loop[lane_id] = sample["at"]
            lanes.append({"laneId": lane_id, "containerPid": pid, **sample})
    return lanes


while Path(f"/proc/{parent}").exists() and not (out / "runner-details.stop").exists():
    started = time.monotonic()
    now = time.time() * 1000
    host = [int(tick) for tick in Path("/proc/stat").read_text().splitlines()[0].split()[1:]]
    try:
        lanes = sample_lanes()
    except (OSError, ValueError, http.client.HTTPException):
        lanes = []
    print(json.dumps({
        "at": now,
        "clockTicksPerSecond": os.sysconf("SC_CLK_TCK"),
        "host": host,
        "dedicatedEngine": cpu_stat(engine_pidfile),
        "guard": cpu_stat(guard_pidfile),
        "laneLoops": lanes,
    }), flush=True)
    time.sleep(max(0, 0.5 - (time.monotonic() - started)))
