import concurrent.futures
import contextlib
import json
import pathlib
import platform
import re
import secrets
import select
import struct
import subprocess as sp
import sys
import time
import traceback
import uuid


def read(path):
    return pathlib.Path(path).read_text().strip()


def d(*args):
    return sp.check_output(["docker", *args], timeout=25, text=True).strip()


def check_failure(line):
    match = re.fullmatch(
        r"(slot|guard) check failed line ([0-9]{1,5}) errno ([0-9]{1,4})", line
    )
    if match:
        return f"{match[1]}.c:{match[2]} errno={match[3]}"
    return None


def require_native(system, machine, daemon):
    if (system, machine, daemon) != ("Linux", "x86_64", "linux/amd64"):
        raise RuntimeError("Native Linux amd64 required")


opts = [
    "--network",
    "none",
    "--ipc",
    "none",
    "--read-only",
    "--pull",
    "never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "32",
    "--memory",
    "192m",
    # Match engine-policy.ts. One extra byte preserves the systemd limit and rounds to zero pages.
    "--memory-swap",
    "201326593",
    "--cpu-period",
    "10000",
    "--cpu-quota",
    "5000",
    "--ulimit",
    "nofile=128:128",
    "--ulimit",
    "core=0:0",
    "--user",
    "10001:10001",
]


class Slot:
    def __init__(self, ids):
        self.id = "ps0-" + str(uuid.uuid4())
        self.ids = ids
        self.labels = ["--label", "ps0=" + self.id]
        self.vol = d("volume", "create", *self.labels, self.id)
        ids.callback(d, "volume", "rm", self.vol)
        self.mount = "type=volume,src=" + self.id + ",dst=/ipc"
        self.peer()
        self.slot = d(
            "create",
            *opts,
            *self.labels,
            "--name",
            self.id,
            "--mount",
            self.mount + ",readonly",
            img,
        )
        ids.callback(self.rm)
        host = json.loads(d("inspect", self.slot))[0]
        c = host["HostConfig"]
        assert (
            host["Image"] == img
            and c["NetworkMode"] == "none"
            and not c["PortBindings"]
            and c["ReadonlyRootfs"]
            and not c["Privileged"]
            and c["IpcMode"] == "none"
            and not c["PidMode"]
            and c["CapDrop"] == ["ALL"]
            and c["RestartPolicy"]["Name"] == "no"
        )
        assert (
            len(host["Mounts"]) == 1
            and host["Mounts"][0]["Name"] == self.vol
            and not host["Mounts"][0]["RW"]
        )
        self.gen = 0
        self.debt = None
        self.lost = False
        self.ack = None
        t = time.monotonic()
        d("start", self.slot)
        line = self.recv()
        assert line[0] == "ready" and line[2:5] == ["0", "0", "0"]
        self.cold = round((time.monotonic() - t) * 1000)
        self.boot = line[1]
        self.idle = int(line[5])
        observed = d("logs", self.slot).splitlines()
        assert observed == [
            "status=CapEff:\t0000000000000000",
            "memory.max=201326592",
            "memory.swap.max=0",
            "cpu.max=5000 10000",
            "pids.max=32",
            "nofile=128/128",
        ]
        print(
            "Verified zero capabilities, 192 MiB, zero swap, CPU 5000/10000, 32 PIDs, 128 FDs"
        )

    def rm(self):
        if self.slot:
            remove_slot(self.slot)

    def peer(self):
        self.role = d(
            "create",
            "-i",
            *opts,
            *self.labels,
            "--name",
            self.id + "-" + uuid.uuid4().hex,
            "--mount",
            self.mount,
            "--entrypoint",
            "node",
            img,
            "-e",
            read("peer.js"),
        )
        self.ids.callback(d, "rm", "-f", "-v", self.role)
        self.proc = sp.Popen(
            ["docker", "start", "-ai", self.role],
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            bufsize=0,
        )
        assert self.recv() == ["listening"]

    def recv(self):
        if not select.select([self.proc.stdout], [], [], 6)[0]:
            print("Slot response deadline exceeded")
            raise TimeoutError()
        return self.proc.stdout.readline(256).decode().split()

    def send(self, msg):
        self.proc.stdin.write((msg + "\n").encode())

    def start(self, op="r"):
        if self.debt:
            raise RuntimeError("occupied")
        self.gen += 1
        a, b = secrets.randbits(64), secrets.randbits(64)
        self.debt = [self.boot, str(self.gen), format(a, "x"), format(b, "x")]
        self.send((op.encode() + struct.pack("<QQ", a, b)).hex())
        line = self.recv()
        assert line[:2] == ["registered", str(self.gen)] and int(line[3]) < 2000
        self.pid = line[2]
        self.reg = int(line[3])
        self.live = int(line[4])

    def accept(self, line, reconcile=False, reason="cancel"):
        """Only an exact retirement or same-boot reconciliation can discharge this debt."""
        if self.lost or not self.debt or line[1:5] != self.debt:
            return False
        if reconcile:
            if len(line) != 6 or line[0] != "ready":
                return False
        elif (
            len(line) != 9
            or line[0] != "retired"
            or line[5] != self.pid
            or line[8] != reason
        ):
            return False
        self.debt = None
        return True

    def replacement_allowed(self):
        if not self.lost or not self.debt or not self.stop_verified:
            return False
        try:
            return not d("ps", "-aq", "--no-trunc", "--filter", "id=" + self.slot)
        except (sp.CalledProcessError, sp.TimeoutExpired):
            return False

    def finish(self, op="r"):
        if op == "disconnect":
            d("kill", self.role)
            self.proc.wait(3)
            self.peer()
        elif op not in ("s", "o"):
            self.send("78")
        line = self.recv()
        reason = {"disconnect": "eof", "s": "deadline", "o": "pipe"}.get(op, "cancel")
        assert self.accept(line, op == "d", reason)
        self.ack = line
        return int(line[6]) if op != "d" else None


def remove_slot(cid, expected_refusal=False):
    try:
        output = sp.check_output(
            ["docker", "logs", "--tail", "10", cid],
            stderr=sp.STDOUT,
            timeout=5,
            text=True,
        )
        for line in output.splitlines():
            diagnostic = check_failure(line)
            if diagnostic:
                print("expected refusal" if expected_refusal else "failure", diagnostic)
    finally:
        d("rm", "-f", "-v", cid)


def swap_negative():
    bad = opts[:]
    bad[bad.index("201326593")] = str(201326592 + 10485760)
    name = "ps0-" + str(uuid.uuid4())
    cid = d("create", *bad, "--name", name, "--label", "ps0=" + name, img)
    verified = False
    try:
        d("start", cid)
        assert d("wait", cid) == "61"
        log = d("logs", cid)
        assert "memory.swap.max=10485760" in log.splitlines() and "cpu.max=" not in log
        verified = True
        print("Rejected 10485760-byte swap before worker launch")
    finally:
        remove_slot(cid, expected_refusal=verified)


def single():
    swap_negative()
    with contextlib.ExitStack() as ids:
        s = Slot(ids)
        print("cold_ms", s.cold, "idle_bytes", s.idle)
        for op in ["r", "s", "o", "d", "disconnect", "r"]:
            s.start("r" if op == "disconnect" else op)

            try:
                s.start()
                raise AssertionError()
            except RuntimeError:
                pass
            print(
                "mode",
                op,
                "registration_ms",
                s.reg,
                "live_bytes",
                s.live,
                {
                    "disconnect": "reap_and_role_reconnect_ms",
                    "d": "reconciled_without_ack_latency",
                }.get(op, "reap_and_redial_ms"),
                s.finish(op),
            )
        prev = s.ack[:]
        s.start()
        debt = s.debt[:]

        def rejected(line, reason):
            assert not s.accept(line) and s.debt == debt
            try:
                s.start()
                raise AssertionError()
            except RuntimeError:
                pass
            print(reason, "rejected, debt and occupied state retained")

        rejected(prev, "prior real ACK replay")
        for i, field in enumerate(["boot", "generation", "session", "lane"]):
            forged = ["retired", *debt, s.pid, "1", "2", "cancel"]
            forged[i + 1] = format(int(debt[i], 16) ^ 1, "x")
            rejected(forged, "wrong " + field)
        s.finish()
        assert s.debt is None
        s.start()
        d("kill", s.slot)
        s.lost = True
        s.stop_verified = False
        assert not s.replacement_allowed()
        assert d("wait", s.slot) == "137" and s.debt
        assert d("inspect", "-f", "{{.State.Running}}", s.slot) == "false"
        s.stop_verified = True
        assert not s.replacement_allowed() and s.debt
        assert not s.accept(["retired", *s.debt, s.pid, "1", "2", "cancel"])
        print(
            "stopped but still present: replacement denied, ACK cannot clear lost supervisor"
        )
        old = s.slot
        d("rm", "-v", old)
        assert s.replacement_allowed()
        s.slot = None
        print("supervisor lost: debt retained until verified removal")
    with contextlib.ExitStack() as ids:
        new = Slot(ids)
        assert new.vol != s.vol and new.boot != s.boot
        new.start()
        new.finish()
        print("fresh volume and boot verified, new role registered")


def six():
    with contextlib.ExitStack() as ids:
        slots = [Slot(ids) for i in range(6)]
        print("idle_bytes", [s.idle for s in slots], "cold_ms", [s.cold for s in slots])
        with concurrent.futures.ThreadPoolExecutor(3) as pool:

            def wave(ss, fn):
                return list(pool.map(fn, ss))

            wave(slots[:3], lambda s: s.start())
            print(
                "standard_bytes",
                [s.live for s in slots[:3]],
                "reg_ms",
                [s.reg for s in slots[:3]],
            )
            for i in range(8):
                wave(slots[3:], lambda s: s.start())
                print(
                    "control",
                    i,
                    "reg_ms",
                    [s.reg for s in slots[3:]],
                    "bytes",
                    [s.live for s in slots[3:]],
                    "reap_ms",
                    wave(slots[3:], lambda s: s.finish()),
                )
            print("standard_reap_ms", wave(slots[:3], lambda s: s.finish()))


def main():
    global img
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    require_native(
        platform.system(),
        platform.machine(),
        d("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"),
    )
    phase = sys.argv[1]
    if phase != "native":
        img = d("image", "inspect", "--format", "{{.Id}}", read("image"))
        assert d("image", "inspect", "--format", "{{.Architecture}}", img) == "amd64"
        {"single": single, "six": six}[phase]()
    print(phase, "PASS")


if __name__ == "__main__":
    try:
        main()
    except (
        AssertionError,
        OSError,
        RuntimeError,
        ValueError,
        LookupError,
        sp.SubprocessError,
    ) as exc:
        # Never serialize the exception message, process arguments or a raw frame.
        frames = [
            frame
            for frame in traceback.extract_tb(exc.__traceback__)
            if frame.filename == __file__
        ]
        number = frames[-1].lineno if frames else 0
        print(f"PS0 {type(exc).__name__} at driver.py:{number}")
        sys.exit(1)
