import { describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { SANDBOX_LOCK_TTL_MS, sandboxConfigWarnings } from "../../src/sandbox/sandbox.service.js";

const base = {
  db: { url: "postgres://x" },
  redis: { url: "redis://x" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};

describe("配置 sandbox", () => {
  it("默认值", () => {
    const c = KernelConfigSchema.parse(base);
    // unset: each provider uses the image published with its own version
    expect(c.sandbox.image).toBeUndefined();
    expect(c.devices.maxPersonal).toBe(10);
    expect(c.sandbox.lockWaitSeconds).toBe(75);
    // 副本崩溃后的第一次调用要能等到死副本的锁过期，而不是报 sandbox.busy
    expect(c.sandbox.lockWaitSeconds * 1000).toBeGreaterThan(SANDBOX_LOCK_TTL_MS);
    expect(c.sandbox.limits).toEqual({
      cpu: 1,
      memoryMb: 2048,
      maxCpu: 64,
      maxMemoryMb: 262144,
      diskMb: 5120,
      maxCommandSeconds: 7200,
      suspendAfterIdleMinutes: 10,
      destroyAfterInactiveDays: 7,
      maxRunningMinutes: 120,
    });
    expect(c.devices.network).toEqual({});
  });

  it("validates public host entries with the SDK", () => {
    for (const bad of [
      "10.0.0.1",
      "localhost",
      "https://github.com",
      "github.com:443",
      "a.local",
    ]) {
      const r = KernelConfigSchema.safeParse({
        ...base,
        devices: { network: { hosts: [bad] } },
      });
      expect(r.success, bad).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain("hosts");
    }
    const ok = KernelConfigSchema.parse({
      ...base,
      devices: { network: { hosts: ["*.example.com"] } },
    });
    expect(ok.devices.network.hosts).toEqual(["*.example.com"]);
  });
});

it("warns only for an explicitly open network and refusing providers", () => {
  const cfg = KernelConfigSchema.parse(base);
  const openConfig = { ...cfg, devices: { ...cfg.devices, network: { mode: "open" as const } } };
  const refusing = {
    ...openConfig,
    extensionConfig: { "sandbox-docker": { refuseOpenNetwork: true } },
  };
  const [warning, ...rest] = sandboxConfigWarnings(refusing, ["sandbox-docker"]);
  expect(rest).toEqual([]);
  expect(warning?.level).toBe("warn");
  expect(warning?.message).toContain('extensionConfig."sandbox-docker".refuseOpenNetwork');
  expect(warning?.message).toContain("devices.network.mode");
  for (const network of [{}, { mode: "allowlist" as const }])
    expect(
      sandboxConfigWarnings({ ...refusing, devices: { ...cfg.devices, network } }, [
        "sandbox-docker",
      ]),
    ).toEqual([]);
  // the provider does not refuse, or no provider
  for (const refuseOpenNetwork of [false, undefined]) {
    expect(
      sandboxConfigWarnings(
        { ...openConfig, extensionConfig: { "sandbox-docker": { refuseOpenNetwork } } },
        ["sandbox-docker"],
      ),
    ).toEqual([]);
  }
  // the removed setting no longer means anything
  expect(
    sandboxConfigWarnings(
      { ...openConfig, extensionConfig: { "sandbox-docker": { openEgress: "off" } } },
      ["sandbox-docker"],
    ),
  ).toEqual([]);
  expect(sandboxConfigWarnings(refusing)).toEqual([]);
  // one line per loaded provider that refuses, none for one that does not
  const two = sandboxConfigWarnings(
    {
      ...openConfig,
      extensionConfig: {
        "device-a": { refuseOpenNetwork: true },
        "device-b": {},
        "device-c": { refuseOpenNetwork: true },
      },
    },
    ["device-a", "device-b", "device-c"],
  );
  expect(two.map((w) => w.message.slice(0, 30))).toEqual([
    'extensionConfig."device-a".ref',
    'extensionConfig."device-c".ref',
  ]);
});
