import { Writable } from "node:stream";
import { OFFICIAL_IMAGE_MARKER } from "@capybara-hq/kernel";
import { describe, expect, it } from "vitest";
import {
  cliPackageVersion,
  detectContainer,
  hostIsolationPrecheckCommand,
  runDoctorIsolation,
} from "../src/commands/doctor.js";
import { cleanEnv, runCliInProcess } from "./support/cli.js";

/**
 * Expected command format shared with `apps/web/src/lib/admin-isolation.ts` (asserted identically
 * in `apps/web/test/admin.test.tsx` so web and CLI stay in lockstep without importing each other).
 */
const EXPECTED_PRECHECK_COMMAND_0_1_0_RC_180 =
  "curl -fsSL https://raw.githubusercontent.com/capybara-hq/core/v0.1.0-rc.180/docker/isolation-host/setup.sh -o capybara-isolation-setup.sh && sudo bash capybara-isolation-setup.sh precheck --compose-dir /opt/capybara";

function captureIo(env: NodeJS.ProcessEnv = cleanEnv(), cwd = "/repo") {
  let stdout = "";
  let stderr = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _enc, cb) {
        append(String(chunk));
        cb();
      },
    });
  return {
    io: {
      stdout: sink((s) => {
        stdout += s;
      }),
      stderr: sink((s) => {
        stderr += s;
      }),
      env,
      cwd,
    },
    output: () => ({ stdout, stderr }),
  };
}

describe("detectContainer", () => {
  const hostProbe = {
    fileExists: () => false,
    readFile: () => undefined,
    env: {},
  };

  it("returns undefined on a plain host", () => {
    expect(detectContainer(hostProbe)).toBeUndefined();
    expect(
      detectContainer({
        ...hostProbe,
        readFile: (p) => (p === "/proc/1/cgroup" ? "0::/\n" : undefined),
      }),
    ).toBeUndefined();
  });

  it("detects the official kernel image marker", () => {
    expect(
      detectContainer({
        ...hostProbe,
        fileExists: (p) => p === OFFICIAL_IMAGE_MARKER,
      }),
    ).toBe(OFFICIAL_IMAGE_MARKER);
  });

  it("detects /.dockerenv and /run/.containerenv", () => {
    expect(detectContainer({ ...hostProbe, fileExists: (p) => p === "/.dockerenv" })).toBe(
      "/.dockerenv",
    );
    expect(detectContainer({ ...hostProbe, fileExists: (p) => p === "/run/.containerenv" })).toBe(
      "/run/.containerenv",
    );
  });

  it("detects container and KUBERNETES_SERVICE_HOST environment variables", () => {
    expect(detectContainer({ ...hostProbe, env: { container: "podman" } })).toBe("env:container");
    expect(detectContainer({ ...hostProbe, env: { container: "   " } })).toBeUndefined();
    expect(detectContainer({ ...hostProbe, env: { KUBERNETES_SERVICE_HOST: "10.96.0.1" } })).toBe(
      "env:KUBERNETES_SERVICE_HOST",
    );
  });

  it("detects container cgroup paths in /proc/1/cgroup", () => {
    for (const content of [
      "12:memory:/docker/0123456789abcdef\n",
      "0::/kubepods.slice/kubepods-burstable.slice/cri-containerd-abc.scope\n",
      "0::/system.slice/docker-012345.scope\n",
      "0::/machine.slice/libpod-abcdef.scope\n",
    ]) {
      expect(
        detectContainer({
          ...hostProbe,
          readFile: (p) => (p === "/proc/1/cgroup" ? content : undefined),
        }),
      ).toBe("/proc/1/cgroup");
    }
  });
});

describe("hostIsolationPrecheckCommand", () => {
  it("matches the exact format of the platform admin console isolation card", () => {
    expect(hostIsolationPrecheckCommand("0.1.0-rc.180")).toBe(
      EXPECTED_PRECHECK_COMMAND_0_1_0_RC_180,
    );
  });

  it("preserves forwarded precheck arguments and replaces the default compose-dir when given", () => {
    expect(hostIsolationPrecheckCommand("0.1.0-rc.180", ["--any-os"])).toBe(
      `${EXPECTED_PRECHECK_COMMAND_0_1_0_RC_180} --any-os`,
    );
    expect(
      hostIsolationPrecheckCommand("0.1.0-rc.180", [
        "--compose-dir",
        "/srv/my capybara",
        "--bundled-postgres",
      ]),
    ).toBe(
      "curl -fsSL https://raw.githubusercontent.com/capybara-hq/core/v0.1.0-rc.180/docker/isolation-host/setup.sh -o capybara-isolation-setup.sh && sudo bash capybara-isolation-setup.sh precheck --compose-dir '/srv/my capybara' --bundled-postgres",
    );
  });

  it("percent-encodes shell metacharacters in the release version", () => {
    expect(hostIsolationPrecheckCommand("0.1.0-rc.1'$(id)")).toContain(
      "/core/v0.1.0-rc.1%27%24%28id%29/docker/isolation-host/setup.sh",
    );
  });
});

/** A Linux host's Docker socket: root:docker, 0660. */
const ROOT_DOCKER = { isSocket: true, uid: 0, gid: 999, mode: 0o140660 };

describe("runDoctorIsolation", () => {
  it("refuses inside a container without invoking setup.sh and prints the pinned host command", async () => {
    const { io, output } = captureIo();
    let invoked = false;
    const code = await runDoctorIsolation({ precheckArgs: [] }, io, {
      fileExists: (p) => p === "/.dockerenv",
      readFile: () => undefined,
      version: "0.1.0-rc.180",
      runScript: async () => {
        invoked = true;
        return 0;
      },
    });
    expect(code).toBe(1);
    expect(invoked).toBe(false);
    expect(output().stdout).toContain("Device Engine pairing");
    expect(output().stderr).toContain("must run on the Docker host, not inside a container");
    expect(output().stderr).toContain(EXPECTED_PRECHECK_COMMAND_0_1_0_RC_180);
  });

  it("runs setup.sh precheck on a host checkout, forwarding args, output, and exit code", async () => {
    for (const exitCode of [0, 1, 2]) {
      const { io, output } = captureIo();
      let seenScript = "";
      let seenArgs: readonly string[] = [];
      const code = await runDoctorIsolation(
        { precheckArgs: ["--compose-dir", "/opt/capybara", "--any-os"] },
        io,
        {
          fileExists: () => false,
          readFile: () => undefined,
          scriptPath: "/repo/docker/isolation-host/setup.sh",
          engineSocket: () => ROOT_DOCKER,
          runScript: async (scriptPath, args, scriptIo) => {
            seenScript = scriptPath;
            seenArgs = args;
            scriptIo.stdout.write("Capybara isolated extension host precheck (read-only)\n");
            scriptIo.stderr.write("diagnostic note\n");
            return exitCode;
          },
        },
      );
      expect(code).toBe(exitCode);
      expect(seenScript).toBe("/repo/docker/isolation-host/setup.sh");
      expect(seenArgs).toEqual(["--compose-dir", "/opt/capybara", "--any-os"]);
      expect(output().stdout).toContain("Capybara isolated extension host precheck");
      expect(output().stderr).toContain("diagnostic note");
    }
  });

  it("prints the standalone host command when setup.sh is missing outside a container", async () => {
    const { io, output } = captureIo();
    const code = await runDoctorIsolation({ precheckArgs: [] }, io, {
      fileExists: () => false,
      readFile: () => undefined,
      scriptPath: undefined,
      version: "0.1.0-rc.180",
    });
    expect(code).toBe(1);
    expect(output().stderr).toContain("could not find docker/isolation-host/setup.sh");
    expect(output().stderr).toContain(EXPECTED_PRECHECK_COMMAND_0_1_0_RC_180);
  });

  it("dispatches capybara doctor isolation through cli.ts with container detection", async () => {
    const r = await runCliInProcess(["doctor", "isolation"], {
      ...cleanEnv(),
      container: "docker",
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("Device Engine pairing: unavailable");
    expect(r.stderr).toContain(hostIsolationPrecheckCommand(cliPackageVersion()));
  });
});

describe("doctor isolation: the device Engine", () => {
  const pairing = {
    enrolled: true,
    mode: "paired" as const,
    generation: 2,
    enrolledBy: "operator" as const,
    enrolledAt: "2026-12-19T00:00:00.000Z",
    deploymentMatches: true,
    devices: 3,
    orgs: 1,
  };

  it("prints the pairing state inside a kernel container, never a tag or an ID", async () => {
    const { io, output } = captureIo();
    await runDoctorIsolation({ precheckArgs: [] }, io, {
      fileExists: (p) => p === "/.dockerenv",
      readFile: () => undefined,
      version: "0.1.0-rc.180",
      pairingState: async () => pairing,
    });
    const text = output().stdout;
    expect(text).toContain("Device Engine pairing: enrolled, mode paired, generation 2");
    expect(text).toContain("by operator at 2026-12-19T00:00:00.000Z");
    expect(text).toContain("3 Docker device(s) in 1 org(s)");
    expect(text).not.toMatch(/[0-9a-f]{32}/);
  });

  it("says how a missing record is enrolled and flags a deployment mismatch", async () => {
    for (const [state, expected] of [
      [
        { enrolled: false, devices: 0, orgs: 0 },
        "not enrolled: the first successful attest enrolls it automatically",
      ],
      [
        { enrolled: false, devices: 2, orgs: 1 },
        "not enrolled, and Docker devices exist: run capybara device-engine enroll",
      ],
      [
        { ...pairing, deploymentMatches: false },
        "WARNING: the record belongs to another deployment",
      ],
    ] as const) {
      const { io, output } = captureIo();
      await runDoctorIsolation({ precheckArgs: [] }, io, {
        fileExists: (p) => p === "/.dockerenv",
        readFile: () => undefined,
        pairingState: async () => state,
      });
      expect(output().stdout).toContain(expected);
    }
  });

  it("explains the shared proof requirement without deriving readiness from SELinux", async () => {
    const { io, output } = captureIo();
    await runDoctorIsolation({ precheckArgs: [] }, io, {
      fileExists: () => false,
      readFile: (p) => (p === "/sys/fs/selinux/enforce" ? "1\n" : undefined),
      scriptPath: "/repo/docker/isolation-host/setup.sh",
      engineSocket: () => ROOT_DOCKER,
      runScript: async () => 0,
    });
    const text = output().stdout;
    expect(text).toContain("SELinux is active on this host");
    expect(text).toContain("shared runsc");
    expect(text).toContain("both guards");
    expect(text).toContain("cannot verify");
    expect(text).toContain("fails closed");
    expect(text).toContain("Fix:");
  });

  it("flags the guard's missing-source test switch in the compose .env and fails", async () => {
    const { io, output } = captureIo();
    const code = await runDoctorIsolation({ precheckArgs: ["--compose-dir", "/srv/cap"] }, io, {
      fileExists: () => false,
      readFile: (p) =>
        p === "/srv/cap/.env"
          ? "A=1\nDEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS=true\n"
          : undefined,
      scriptPath: "/repo/docker/isolation-host/setup.sh",
      engineSocket: () => ROOT_DOCKER,
      runScript: async () => 0,
    });
    expect(code).toBe(1);
    expect(output().stderr).toContain("DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS=true");
    const clean = captureIo();
    expect(
      await runDoctorIsolation({ precheckArgs: [] }, clean.io, {
        fileExists: () => false,
        readFile: (p) => (p === "/opt/capybara/.env" ? "A=1\n" : undefined),
        scriptPath: "/repo/docker/isolation-host/setup.sh",
        engineSocket: () => ROOT_DOCKER,
        runScript: async () => 0,
      }),
    ).toBe(0);
    expect(clean.output().stdout).toContain(
      "DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: not set in /opt/capybara/.env",
    );
  });

  it("checks the Docker socket the device-engine guard holds: gid 0 (Docker Desktop) fails", async () => {
    for (const [socket, expected, code] of [
      [
        ROOT_DOCKER,
        "Device Engine socket: /var/run/docker.sock is root:999, 0660; set CAPYBARA_DOCKER_GID=999 in .env",
        0,
      ],
      [
        { ...ROOT_DOCKER, gid: 0 },
        "owned by gid 0: the device-engine guard refuses it (Docker Desktop's root:root)",
        1,
      ],
      [{ ...ROOT_DOCKER, uid: 1000 }, "not owned by root", 1],
      [{ ...ROOT_DOCKER, mode: 0o140666 }, "writable by others", 1],
      [{ ...ROOT_DOCKER, isSocket: false }, "is not a socket", 1],
      [undefined, "Device Engine socket: /var/run/docker.sock not found", 0],
    ] as const) {
      const { io, output } = captureIo();
      expect(
        await runDoctorIsolation({ precheckArgs: [] }, io, {
          fileExists: () => false,
          readFile: () => undefined,
          scriptPath: "/repo/docker/isolation-host/setup.sh",
          engineSocket: () => socket,
          runScript: async () => 0,
        }),
      ).toBe(code);
      expect(`${output().stdout}${output().stderr}`).toContain(expected);
    }
  });

  it("checks the guard through sandbox-proxy inside a kernel container, with its source flag", async () => {
    const measured = {
      mode: "device-only" as const,
      deploymentMatches: true,
      sameEngine: true,
      seccomp: true,
      apparmor: true,
      cgroupV2: true,
      runsc: false,
      peerDistinct: false,
      images: { sandbox: true, egress: true },
      allowMissingSourceForTests: false,
    };
    for (const [guard, expected] of [
      [
        async () => ({
          ...measured,
          mode: "paired" as const,
          apparmor: false,
          peerSharedRunsc: true as const,
          runsc: true,
        }),
        "AppArmor: off, shared runsc verified",
      ],
      [
        async () => measured,
        "Device Engine guard: attested through sandbox-proxy (mode device-only); the source header is required",
      ],
      [
        async () => ({ ...measured, allowMissingSourceForTests: true }),
        "Device Engine guard: runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: every kernel route refuses it (test_source_flag)",
      ],
      [
        async () => {
          throw Object.assign(new Error("The device Engine could not be verified"), {
            details: [{ reason: "route_unreachable" }],
          });
        },
        "Device Engine guard: not reachable or refused (route_unreachable)",
      ],
    ] as const) {
      const { io, output } = captureIo();
      await runDoctorIsolation({ precheckArgs: [] }, io, {
        fileExists: (p) => p === "/.dockerenv",
        readFile: () => undefined,
        pairingState: async () => pairing,
        guardCheck: guard,
      });
      expect(output().stdout).toContain(expected);
    }
  });
});
