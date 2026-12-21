import { describe, expect, it, vi } from "vitest";
import { ConfigError, resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { parseWithZod } from "../../src/infra/validation/parse-with-zod.js";
import { createLogger } from "../../src/log.js";
import { DeviceNetworkSettingSchema } from "../../src/orgs/device-network-setting.js";
import {
  configuredDeviceSandbox,
  DEVICES_NETWORK_PATCH,
  orgDeviceSandboxOf,
  parseStoredDevicesNetwork,
  resolveDeviceSandboxSettings,
} from "../../src/sandbox/device-sandbox-settings.js";
import {
  parsePermissionConfigProjection,
  permissionConfigFingerprint,
  permissionConfigProjection,
} from "../../src/sandbox/permission-config-publication.js";
import { resolvePublicNetwork, within } from "../../src/sandbox/public-network.js";

it("reads a previously published projection even when startup now refuses its hosts", () => {
  const hosts = ["*.github.io", "ok.example.org"];
  const projection = {
    version: 4,
    network: { mode: { kind: "deployment-setting" }, hosts: { kind: "configured", value: hosts } },
  };
  expect(parsePermissionConfigProjection(projection)).toEqual(projection);
  expect(() => devices({}, { CAPYBARA_DEVICES__NETWORK__HOSTS: JSON.stringify(hosts) })).toThrow(
    "*.github.io",
  );
});

const base = {
  db: { url: "postgres://u:p@localhost/db" },
  redis: { url: "redis://localhost:6379" },
  masterKey: Buffer.alloc(32, 1).toString("base64"),
};
const log = createLogger("error", { write: () => {} });
const devices = (raw: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
  resolveConfig({ ...base, ...raw }, env).devices;

const service = (env: NodeJS.ProcessEnv = {}, raw = {}) =>
  new KernelConfigService({ env, config: resolveConfig({ ...base, ...raw }, env) }, log);
const view = (svc: KernelConfigService, value?: unknown) =>
  resolveDeviceSandboxSettings(configuredDeviceSandbox(svc), {
    network: parseStoredDevicesNetwork(value),
  }).network;
const net = (network: unknown) => ({ ...base, devices: { network } });
const paths = [
  "devices.network.default",
  "devices.network.ceiling",
  "devices.outsideSandbox",
  "devices.projectReach",
  "devices.projectReach.ceiling",
  "sandbox.limits.egress",
  "sandbox.limits.allowHosts",
  "sandbox.limits.orgHosts",
];
const nested = (parts: string[], value: unknown) =>
  parts.reduceRight<unknown>((v, key) => ({ [key]: v }), value);
const variable = (parts: string[]) =>
  "CAPYBARA_" +
  parts
    .join("__")
    .replace(/[A-Z]/g, (c) => `_${c}`)
    .toUpperCase();

it.each(paths)("rejects retired %s at every source and JSON ancestor", (path) => {
  const parts = path.split(".");
  const raw = nested(parts, "open");
  for (const kind of ["file", "nacos"])
    expect(() =>
      resolveConfig(raw, { CAPYBARA_CONFIG_SOURCE: kind, CAPYBARA_DEVICES__NETWORK__MODE: "open" }),
    ).toThrow(path);
  for (let i = 1; i <= parts.length; i++) {
    const key = variable(parts.slice(0, i));
    expect(() => devices({}, { [key]: JSON.stringify(nested(parts.slice(i), "open")) })).toThrow(
      path,
    );
  }
});
it.each([
  { mode: "none" },
  { hosts: ["127.0.0.1"] },
  { hosts: null },
  { hosts: Array(4097).fill("a.example") },
  null,
])("validates a hidden lower network before merging", (network) => {
  const env = { CAPYBARA_DEVICES__NETWORK__MODE: "open", CAPYBARA_DEVICES__NETWORK__HOSTS: "[]" };
  expect(() => resolveConfig(net(network), env)).toThrow(ConfigError);
  expect(() => resolveConfig(base, { CAPYBARA_DEVICES__NETWORK: JSON.stringify(network) })).toThrow(
    ConfigError,
  );
});
it("delegates both absent leaves and denies all public hosts including registry.npmjs.org", () => {
  const svc = service();
  expect(svc.get().devices.network).toEqual({});
  expect(permissionConfigProjection(svc.get())).toEqual({
    version: 4,
    network: { mode: { kind: "deployment-setting" }, hosts: { kind: "deployment-setting" } },
  });
  expect(view(svc)).toEqual({
    mode: "allowlist",
    hosts: [],
    locked: { mode: false, hosts: false },
    sources: { mode: "default", hosts: "default" },
  });
  expect(
    within(
      { mode: "allowlist", hosts: ["registry.npmjs.org"] },
      resolvePublicNetwork(view(svc), undefined),
    ),
  ).toBe(false);
  expect(permissionConfigFingerprint(service({}, net({ hosts: [] })).get())).not.toBe(
    permissionConfigFingerprint(svc.get()),
  );
});
it("resolves and locks each leaf independently", () => {
  const pg = { mode: "allowlist", hosts: ["a.example"] };
  const env = { CAPYBARA_DEVICES__NETWORK__MODE: "open" };
  expect(view(service(env, net({ mode: "allowlist" })), pg)).toEqual({
    ...pg,
    mode: "open",
    sources: { mode: "env", hosts: "db" },
    locked: { mode: true, hosts: false },
  });
  for (const kind of ["file", "nacos"])
    expect(view(service({ CAPYBARA_CONFIG_SOURCE: kind }, net({ hosts: [] })), pg)).toEqual({
      ...pg,
      hosts: [],
      sources: { mode: "db", hosts: kind },
      locked: { mode: false, hosts: true },
    });
});
it("denies corrupt stored policies without logging host values", () => {
  const warn = vi.fn();
  for (const value of [
    null,
    {},
    { mode: "open" },
    { mode: "open", hosts: ["private.local"] },
    { mode: "open", hosts: [], extra: true },
  ]) {
    const network = parseStoredDevicesNetwork(value, { warn });
    expect(resolveDeviceSandboxSettings({ sources: {} }, { network }).network).toMatchObject({
      mode: "allowlist",
      hosts: [],
    });
  }
  expect(warn).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private.local");
});
it("exposes only current settings even when retired org choices are present", () => {
  const current = { allowedProfiles: ["request-approval"], deviceNetwork: { hosts: [] } };
  expect(orgDeviceSandboxOf({ ...current, outsideSandbox: "off", projectReach: "paths" })).toEqual(
    current,
  );
  const resolved = resolveDeviceSandboxSettings({ sources: {} }, { network: undefined });
  expect(Object.keys(resolved).sort()).toEqual(["allowedProfiles", "network"]);
});

it("distinguishes org delegation from an invalid or empty restriction", () => {
  for (const raw of [{}, { deviceNetwork: null }])
    expect(orgDeviceSandboxOf(raw).deviceNetwork).toBeUndefined();
  const hosts = Array.from({ length: 200 }, (_, i) => `${i}.example`);
  expect(DeviceNetworkSettingSchema.parse({ hosts }).hosts).toHaveLength(200);
  for (const deviceNetwork of [
    {},
    { extraHosts: [] },
    { hosts: ["a.example", "a.example"] },
    { hosts: ["localhost"] },
    { hosts: [...hosts, "a.example"] },
  ]) {
    expect(DeviceNetworkSettingSchema.safeParse(deviceNetwork).success).toBe(false);
    expect(orgDeviceSandboxOf({ deviceNetwork }).deviceNetwork).toEqual({ hosts: [] });
  }
});
it.each([
  { network: { mode: "open" } },
  { network: { hosts: [] } },
  { allowedProfiles: ["request-approval"] },
])("publishes each leaf and its removal before local exposure", async (devices) => {
  const svc = service();
  const seen: unknown[] = [];
  const publish = async () => {
    seen.push(svc.get().devices);
  };
  const initial = svc.get().devices;
  await svc.apply({ ...base, devices }, publish);
  const applied = svc.get().devices;
  expect(applied).toMatchObject(devices);
  await svc.apply(base, publish);
  expect(seen).toEqual([initial, applied]);
  expect(svc.get().devices).toEqual(initial);
});
it("applies identical winners from a new source and keeps both winners on mixed failure", async () => {
  const env: NodeJS.ProcessEnv = {
    CAPYBARA_CONFIG_SOURCE: "nacos",
    CAPYBARA_DEVICES__NETWORK__MODE: "open",
  };
  const svc = service(env);
  delete env.CAPYBARA_DEVICES__NETWORK__MODE;
  expect(view(svc).sources.mode).toBe("env");
  await svc.apply(net({ mode: "open" }), async () => {});
  expect(view(svc).sources.mode).toBe("nacos");
  const prior = svc.get();
  env.CAPYBARA_DEVICES__NETWORK__MODE = "allowlist";
  const publish = vi.fn(async () => {
    throw Error("lost");
  });
  await svc.apply({ ...base, log: { level: "debug" } }, publish);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(svc.get()).toBe(prior);
  expect(view(svc).sources.mode).toBe("nacos");
  await svc.apply(
    { ...base, log: { level: "debug" }, devices: { outsideSandbox: "off" } },
    publish,
  );
  expect(publish).toHaveBeenCalledTimes(1);
  expect(svc.get()).toBe(prior);
});
describe("devices.defaultProvider", () => {
  it("has no schema default; env wins over the file; empty reads as none", () => {
    expect(KernelConfigSchema.parse(base).devices.defaultProvider).toBeUndefined();
    expect(devices({ devices: { defaultProvider: "device-a" } }).defaultProvider).toBe("device-a");
    expect(
      devices(
        { devices: { defaultProvider: "device-a" } },
        { CAPYBARA_DEVICES__DEFAULT_PROVIDER: "device-b" },
      ).defaultProvider,
    ).toBe("device-b");
    expect(devices({ devices: { defaultProvider: "" } }).defaultProvider).toBe("");
    expect(() => devices({ devices: { defaultProvider: "Not A Name" } })).toThrow(ConfigError);
  });
});

it("uses only the canonical winning host list for projection and source changes", async () => {
  const env: NodeJS.ProcessEnv = {
    CAPYBARA_DEVICES: JSON.stringify({
      network: { hosts: ["z.example", "a.example", "a.example"] },
    }),
  };
  const svc = service(env, net({ hosts: ["other.example"] }));
  const before = permissionConfigFingerprint(svc.get());
  expect(view(svc)).toMatchObject({ hosts: ["a.example", "z.example"], sources: { hosts: "env" } });
  delete env.CAPYBARA_DEVICES;
  const publish = vi.fn(async () => {});
  await svc.apply(net({ hosts: ["a.example", "z.example"] }), publish);
  expect(view(svc).sources.hosts).toBe("file");
  expect(permissionConfigFingerprint(svc.get())).toBe(before);
  expect(publish).not.toHaveBeenCalled();
});
it("refuses an entire mixed permission reload without publication", async () => {
  const svc = service();
  const before = svc.get();
  const next = {
    ...base,
    log: { level: "debug" },
    devices: {
      network: { mode: "open", hosts: ["a.example"] },
      allowedProfiles: ["request-approval"],
    },
  };
  await svc.apply(next);
  expect(svc.get()).toBe(before);
  const seen: unknown[] = [];
  await svc.apply(next, async (old, candidate) => {
    seen.push([svc.get(), old, candidate]);
  });
  expect(seen).toEqual([[before, before, svc.get()]]);
  expect(svc.get()).toMatchObject(next);
});
it("fails closed on malformed org settings and corrupt PG even with a configured open mode", () => {
  for (const raw of [null, [], 42])
    expect(orgDeviceSandboxOf(raw).deviceNetwork).toEqual({ hosts: [] });
  expect(view(service({}, net({ mode: "open" })), { mode: "open", hosts: null })).toMatchObject({
    mode: "allowlist",
    hosts: [],
  });
});

it("serializes competing reloads and keeps the first committed fields if the next CAS fails", async () => {
  const svc = service();
  const changed = vi.fn();
  svc.onChange(changed);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: unknown[] = [];
  const first = svc.apply({ ...net({ mode: "open" }), log: { level: "debug" } }, async (before) => {
    seen.push(before.devices.network.mode);
    await blocked;
  });
  const second = svc.apply({ ...base, log: { level: "warn" } }, async (before) => {
    seen.push(before.devices.network.mode);
    throw new Error("lost CAS");
  });
  await Promise.resolve();
  expect(changed).not.toHaveBeenCalled();
  expect(svc.fieldSource("devices.network.mode")).toBeUndefined();
  release();
  await Promise.all([first, second]);
  expect(seen).toEqual([undefined, "open"]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(svc.get().log.level).toBe("debug");
  expect(svc.fieldSource("devices.network.mode")).toBe("file");
});

describe("the platform's sandbox size maxima", () => {
  const limits = (value: Record<string, unknown>) =>
    resolveConfig({ ...base, sandbox: { limits: value } }, {}).sandbox.limits;

  it("default to 64 cores and 256 GiB, the device-engine guard's defaults", () => {
    expect(limits({})).toMatchObject({ maxCpu: 64, maxMemoryMb: 262_144 });
    expect(limits({ cpu: 8, memoryMb: 16_384, maxCpu: 8, maxMemoryMb: 16_384 })).toMatchObject({
      cpu: 8,
      memoryMb: 16_384,
    });
  });

  it.each([
    ["cpu", { cpu: 65 }, "sandbox.limits.maxCpu"],
    ["memoryMb", { memoryMb: 262_145 }, "sandbox.limits.maxMemoryMb"],
    ["cpu under a lower maximum", { cpu: 4, maxCpu: 2 }, "sandbox.limits.maxCpu"],
    [
      "memoryMb under a lower maximum",
      { memoryMb: 4096, maxMemoryMb: 2048 },
      "sandbox.limits.maxMemoryMb",
    ],
  ])("refuses a default %s above the platform maximum, naming it", (_name, value, field) => {
    expect(() => limits(value)).toThrow(ConfigError);
    expect(() => limits(value)).toThrow(field);
  });
});

it.each(["*.co.uk", "*.amazonaws.com", "*.github.io"])(
  "rejects %s on save but preserves stored choices",
  (host) => {
    const hosts = [host, "ok.example.org"];
    for (const schema of [DEVICES_NETWORK_PATCH, DeviceNetworkSettingSchema]) {
      const parse = () => schema.parse({ hosts });
      expect(parse).toThrow("narrower domain");
      expect(parse).toThrow(host);
      expect(schema.parse({ hosts: [host.replace("*.", "*.team.")] })).toBeTruthy();
    }
    expect(() => devices(net({ hosts }))).toThrow("narrower domain");
    const platform = { mode: "allowlist" as const, hosts };
    expect(parseStoredDevicesNetwork(platform)).toEqual(platform);
    const org = orgDeviceSandboxOf({ deviceNetwork: { hosts } }).deviceNetwork;
    expect(org).toEqual({ hosts });
    expect(resolvePublicNetwork(platform, undefined).hosts).toEqual(["ok.example.org"]);
    expect(resolvePublicNetwork({ mode: "open", hosts: [] }, org).hosts).toEqual([
      "ok.example.org",
    ]);
    const concrete = [host.replace("*.", "tenant.")];
    expect(within({ ...platform, hosts: concrete }, platform)).toBe(false);
    expect(resolvePublicNetwork(platform, { hosts: concrete }).hosts).toEqual([]);
    expect(resolvePublicNetwork({ ...platform, hosts: concrete }, org).hosts).toEqual([]);
  },
);

it("returns the validated pattern for translation without echoing malformed input", () => {
  expect(() =>
    parseWithZod(DEVICES_NETWORK_PATCH, { hosts: ["*.github.io", "*.bad/token"] }),
  ).toThrow(
    expect.objectContaining({
      code: "validation_failed",
      details: [
        expect.objectContaining({ path: "hosts.0", publicSuffixWildcard: "*.github.io" }),
        { path: "hosts.1", message: "Invalid public host" },
      ],
    }),
  );
});
