import { describe, expect, it } from "vitest";
import {
  guardSettingsFromEnv,
  guardStartupWarnings,
} from "../../src/sandbox/device-engine-guard/settings.js";

const SECRET = "x".repeat(44);
const base = {
  DEVICE_ENGINE_GUARD_SOCKET: "/run/guard/guard.sock",
  DEVICE_ENGINE_SOCKET_GID: "999",
  DEVICE_ENGINE_KEY: "/var/lib/guard/k",
  DEVICE_ENGINE_SANDBOX_IMAGE: `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"a".repeat(64)}`,
  DEVICE_ENGINE_EGRESS_IMAGE: `ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:${"b".repeat(64)}`,
  CAPYBARA_DEPLOYMENT_ID: "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd",
  DEVICE_ENGINE_CALLER_SECRET_FILE: "/run/secrets/caller",
};
const read = (path: string) => {
  if (path !== "/run/secrets/caller") throw new Error("unexpected read");
  return `${SECRET}\n`;
};

describe("the guard's environment", () => {
  it("requires the source header unless the test-only opt-out is set", () => {
    expect(guardSettingsFromEnv(base, read).options.allowMissingSourceForTests).toBe(false);
    expect(
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: "true" }, read)
        .options.allowMissingSourceForTests,
    ).toBe(true);
    expect(() =>
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: "1" }, read),
    ).toThrow("DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS");
  });

  it("warns at startup while the test-only source opt-out is on, and only then", () => {
    expect(guardStartupWarnings(guardSettingsFromEnv(base, read).options)).toEqual([]);
    const warnings = guardStartupWarnings(
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: "true" }, read)
        .options,
    );
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(warnings[0] as string)).toMatchObject({
      level: "warn",
      msg: expect.stringContaining("DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS"),
    });
  });

  it("reads the caller secret from its file, or from the env value, never both", () => {
    expect(guardSettingsFromEnv(base, read).options.callerSecret).toBe(SECRET);
    const { DEVICE_ENGINE_CALLER_SECRET_FILE: _file, ...rest } = base;
    expect(
      guardSettingsFromEnv({ ...rest, DEVICE_ENGINE_CALLER_SECRET: SECRET }, read).options
        .callerSecret,
    ).toBe(SECRET);
    expect(() =>
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_CALLER_SECRET: SECRET }, read),
    ).toThrow("exactly one");
    expect(() => guardSettingsFromEnv(rest, read)).toThrow("exactly one");
  });

  it("passes the pinned images, the gid and the optional probe socket", () => {
    const settings = guardSettingsFromEnv(
      { ...base, DEVICE_ENGINE_PROBE_SOCKET: "/run/probe/probe.sock" },
      read,
    );
    expect(settings.gid).toBe(999);
    expect(settings.options.images).toEqual({
      sandbox: base.DEVICE_ENGINE_SANDBOX_IMAGE,
      egress: base.DEVICE_ENGINE_EGRESS_IMAGE,
    });
    expect(settings.options.probeSocket).toBe("/run/probe/probe.sock");
    expect(settings.options.engineSocket).toBe("/var/run/docker.sock");
  });

  it("reads the configured volume driver; empty or unset means the local driver only", () => {
    expect(guardSettingsFromEnv(base, read).options.volumeDriver).toBeUndefined();
    expect(
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_VOLUME_DRIVER: "" }, read).options.volumeDriver,
    ).toBeUndefined();
    expect(
      guardSettingsFromEnv({ ...base, DEVICE_ENGINE_VOLUME_DRIVER: "zfs-quota" }, read).options
        .volumeDriver,
    ).toBe("zfs-quota");
    for (const bad of ["local", "a b", "x/../y"])
      expect(() =>
        guardSettingsFromEnv({ ...base, DEVICE_ENGINE_VOLUME_DRIVER: bad }, read),
      ).toThrow("DEVICE_ENGINE_VOLUME_DRIVER");
  });
});
