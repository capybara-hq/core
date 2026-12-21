import { Readable, Writable } from "node:stream";
import type {
  DeviceEngineCli,
  DeviceEngineMeasurement,
  DeviceEnginePairingState,
} from "@capybara-hq/kernel";
import { describe, expect, it } from "vitest";
import { parseCli } from "../src/args.js";
import { runDeviceEngineEnroll } from "../src/commands/device-engine.js";

const measurement: DeviceEngineMeasurement = {
  mode: "paired",
  deploymentMatches: true,
  sameEngine: false,
  seccomp: true,
  apparmor: true,
  cgroupV2: true,
  runsc: true,
  peerDistinct: true,
  images: { sandbox: true, egress: false },
  allowMissingSourceForTests: false,
};

function fakeCli(
  overrides: Partial<DeviceEngineMeasurement> = {},
  devices: Pick<DeviceEnginePairingState, "devices" | "orgs"> = { devices: 0, orgs: 0 },
) {
  const calls: string[] = [];
  const cli: DeviceEngineCli = {
    state: async () => ({
      enrolled: true,
      mode: "device-only",
      generation: 3,
      enrolledBy: "system",
      enrolledAt: "2026-12-19T00:00:00.000Z",
      deploymentMatches: true,
      ...devices,
    }),
    measure: async () => {
      calls.push("measure");
      return { ...measurement, ...overrides };
    },
    enroll: async () => {
      calls.push("enroll");
      return {
        enrolled: true,
        mode: "paired",
        generation: 4,
        enrolledBy: "operator",
        enrolledAt: "2026-12-19T01:00:00.000Z",
        deploymentMatches: true,
        devices: 0,
        orgs: 0,
      };
    },
    close: async () => {
      calls.push("close");
    },
  };
  return { cli, calls };
}

function io(answer?: string) {
  let stdout = "";
  let stderr = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _e, cb) {
        append(String(chunk));
        cb();
      },
    });
  return {
    io: {
      stdin: Readable.from(answer === undefined ? [] : [`${answer}\n`]),
      stdout: sink((s) => {
        stdout += s;
      }),
      stderr: sink((s) => {
        stderr += s;
      }),
    },
    out: () => ({ stdout, stderr }),
  };
}

describe("capybara device-engine enroll", () => {
  it("parses with an optional --yes", () => {
    expect(parseCli(["device-engine", "enroll"])).toEqual({
      command: "device-engine-enroll",
      yes: false,
    });
    expect(parseCli(["device-engine", "enroll", "--yes"])).toEqual({
      command: "device-engine-enroll",
      yes: true,
    });
    expect(() => parseCli(["device-engine"])).toThrow(/missing device-engine command/);
    expect(() => parseCli(["device-engine", "reset"])).toThrow(/unknown device-engine command/);
    expect(() => parseCli(["device-engine", "enroll", "x"])).toThrow(/unexpected argument "x"/);
  });

  it("shows AppArmor off and only accepts the verified shared exception", async () => {
    const shared = { apparmor: false, peerDistinct: false, peerSharedRunsc: true as const };
    const { cli, calls } = fakeCli(shared);
    const session = io();
    expect(await runDeviceEngineEnroll({ yes: true }, session.io, async () => cli)).toBe(0);
    expect(session.out().stdout).toContain("AppArmor: off");
    expect(calls).toContain("enroll");
    const noProof = fakeCli({ apparmor: false, peerDistinct: false });
    expect(await runDeviceEngineEnroll({ yes: true }, io().io, async () => noProof.cli)).toBe(1);
    expect(noProof.calls).not.toContain("enroll");
    for (const change of [
      { runsc: false },
      { peerDistinct: true },
      { mode: "device-only" as const },
      { seccomp: false },
      { cgroupV2: false },
    ]) {
      const refused = fakeCli({ ...shared, ...change });
      expect(await runDeviceEngineEnroll({ yes: true }, io().io, async () => refused.cli)).toBe(1);
      expect(refused.calls).not.toContain("enroll");
    }
  });

  it("identifies a measured shared runsc Engine at enrollment", async () => {
    const { cli } = fakeCli({ peerDistinct: false, peerSharedRunsc: true });
    const { io: streams, out } = io("no");
    await runDeviceEngineEnroll({ yes: false }, streams, async () => cli);
    expect(out().stdout).toContain("isolation Engine: shared (runsc)");
  });

  it("shows the measured facts and the impact, never a tag or an ID, and asks first", async () => {
    const { cli, calls } = fakeCli();
    const { io: streams, out } = io("no");
    const code = await runDeviceEngineEnroll({ yes: false }, streams, async () => cli);
    expect(code).toBe(1);
    expect(calls).toEqual(["measure", "close"]);
    const text = out().stdout;
    expect(text).toContain("mode: paired (enrolled: device-only, generation 3)");
    expect(text).toContain("runsc: registered with --oci-seccomp");
    expect(text).toContain("egress image: missing");
    expect(text).toContain("source header: required");
    expect(text).toContain("a different Engine than the enrolled one");
    expect(text).not.toMatch(/[0-9a-f]{32}/);
    expect(out().stderr).toContain("Not enrolled");
  });

  it("writes only after a yes, and reports the new generation", async () => {
    const { cli, calls } = fakeCli();
    const { io: streams, out } = io("yes");
    expect(await runDeviceEngineEnroll({ yes: false }, streams, async () => cli)).toBe(0);
    expect(calls).toEqual(["measure", "enroll", "close"]);
    expect(out().stdout).toContain("Enrolled: mode paired, generation 4");
    const auto = fakeCli();
    expect(await runDeviceEngineEnroll({ yes: true }, io().io, async () => auto.cli)).toBe(0);
    expect(auto.calls).toEqual(["measure", "enroll", "close"]);
  });

  it("refuses a guard running with the test-only source opt-out, and writes nothing", async () => {
    const { cli, calls } = fakeCli({ allowMissingSourceForTests: true });
    const { io: streams, out } = io("yes");
    expect(await runDeviceEngineEnroll({ yes: true }, streams, async () => cli)).toBe(1);
    expect(calls).toEqual(["measure", "close"]);
    expect(out().stdout).toContain("source header: NOT required");
    expect(out().stderr).toContain("DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS");
  });

  it("refuses when the guard reports another deployment", async () => {
    const { cli, calls } = fakeCli({ deploymentMatches: false });
    const { io: streams, out } = io("yes");
    expect(await runDeviceEngineEnroll({ yes: true }, streams, async () => cli)).toBe(1);
    expect(calls).toEqual(["measure", "close"]);
    expect(out().stderr).toContain("another deployment");
  });

  it("refuses while a Docker device exists, deleted ones included, says what to do and writes nothing", async () => {
    for (const yes of [true, false]) {
      const { cli, calls } = fakeCli({}, { devices: 2, orgs: 1 });
      const { io: streams, out } = io("yes");
      expect(await runDeviceEngineEnroll({ yes }, streams, async () => cli)).toBe(1);
      expect(calls).toEqual(["measure", "close"]);
      expect(out().stdout).not.toContain("Enroll this Engine?");
      expect(out().stderr).toContain(
        "2 Docker device(s) in 1 org(s) exist, deleted ones included: delete every Docker device first",
      );
      expect(out().stderr).toContain("then run capybara device-engine enroll again");
    }
  });
});
