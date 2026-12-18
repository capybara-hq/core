import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { describe, expect, it } from "vitest";
import {
  DEVICE_WORK_METHODS,
  type DeviceHostMethod,
  deviceBrokerMethod,
  deviceCallArgs,
  invokeDeviceMethod,
  isDeviceWorkMethod,
  sandboxNameOf,
} from "../../src/extensions/isolated/codecs/device-arguments.js";
import {
  type DeviceCall,
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceDescriptor,
} from "../../src/extensions/isolated/codecs/device-provider.js";

const descriptor = parseDeviceDescriptor(
  "device-local",
  {
    declarations: {
      owner: true,
      privateHosts: true,
      outsideSandbox: true,
      hostServices: true,
      egressAllowlist: false,
    },
    methods: Object.keys(deviceProviderCodec.methods).filter((m) => !m.endsWith(".leased")),
  },
  { protocol: DEVICE_DIAL_IN_PROTOCOL },
);
const machineId = "00000000-0000-4000-8000-000000000007";
const h = { id: "i7" };
const bytes = Uint8Array.from(Buffer.from("ok\n"));
const baseline = { writeRoots: [], privateHosts: [], publicNetwork: "open" };
const name = "demo.echo";
const spec = { name, runtime: "node", entry: "main.js", args: [], files: { "main.js": bytes } };
const tree = { service: "local-agents.agents", placementId: "p7", treeId: "t7" };
const stop = { service: tree.service, placementId: "p7", machineId };
const snapshot = { service: name, epoch: "e7", revision: 2, expiresAt: 2000000000000, scopes: [] };
const route = { conversationId: "conv7", scopeId: machineId };
const admission = {
  ...tree,
  orgId: "o7",
  accountId: "a7",
  deviceId: "d7",
  conversationId: "conv7",
  initiator: "agent",
  root: "/workspace",
  cwd: "/workspace",
  agent: "codex",
  mode: "read-only",
  modeDigest: "1f02e8ecd58f89c06ff6ebac4885947bbace17e3da81851df5bd9d9df23b097e",
  action: { kind: "launch", messageId: "m7" },
};

const signal = new AbortController().signal;
// Each case: the codec's named arguments and the SDK's positional arguments for the same call.
const cases: [DeviceHostMethod, Record<string, unknown>, unknown[]][] = [
  ["stopTree", { h, tree }, [h, tree, signal]],
  [
    "ensureService",
    { h, spec: { ...spec, env: { LANG: "C.UTF-8" } }, rules: baseline },
    [h, { ...spec, env: { LANG: "C.UTF-8" } }, { rules: baseline }, signal],
  ],
  [
    "ensureService",
    {
      h,
      spec: { ...spec, name: tree.service, host: true },
      rules: baseline,
      placement: { placementId: "p7", generation: 7 },
    },
    [
      h,
      { ...spec, name: tree.service, host: true },
      { rules: baseline, placement: { placementId: "p7", generation: 7 } },
      signal,
    ],
  ],
  [
    "ensureService",
    { h, spec: { ...spec, entry: "", files: {} }, rules: baseline, ifRunning: true },
    [h, { ...spec, entry: "", files: {} }, { rules: baseline, ifRunning: true }, signal],
  ],
  ["serviceStatus", { h, name }, [h, name, signal]],
  ["stopService", { h, name }, [h, name, signal]],
  ["stopHostService", { h, stop }, [h, stop, signal]],
  ["syncServiceNetwork", { h, snapshot }, [h, snapshot, signal]],
  [
    "serviceRequest",
    { h, name, body: bytes, timeoutMs: 5000, route },
    [h, name, bytes, { timeoutMs: 5000, route, signal }],
  ],
  [
    "serviceRequest",
    { h, name: tree.service, body: bytes, timeoutMs: 5000, admission },
    [h, tree.service, bytes, { timeoutMs: 5000, admission, signal }],
  ],
];

function parsed(method: DeviceHostMethod, args: unknown) {
  return parseDeviceCall({ method, args }, { descriptor }) as Extract<
    DeviceCall,
    { method: DeviceHostMethod }
  >;
}

function recorder(method: string) {
  const seen: unknown[][] = [];
  const point = {
    [method](...args: unknown[]) {
      seen.push(args);
      return Promise.resolve(null);
    },
  } as unknown as DeviceProvider;
  return { point, seen };
}

describe("device service arguments", () => {
  it.each(cases)(
    "maps %s between SDK positions and codec names both ways",
    async (method, named, positional) => {
      const call = parsed(method, named);
      const { point, seen } = recorder(method);
      await invokeDeviceMethod(point, call, signal);
      expect(seen).toEqual([positional]);
      const [sent] = seen;
      if (!sent) throw Error("No provider call");
      const back = deviceCallArgs(method, sent);
      expect(back.signal).toBe(signal);
      expect(parsed(method, back.args)).toEqual(call);
    },
  );

  it("drops fields the codec does not name, so a strict codec never sees them", () => {
    const options = { rules: baseline, extra: true };
    const ensure = deviceCallArgs("ensureService", [h, { ...spec, extra: 1 }, options, signal]);
    expect(parsed("ensureService", ensure.args)).toEqual(
      parsed("ensureService", { h, spec, rules: baseline }),
    );
    const request = deviceCallArgs("serviceRequest", [
      h,
      name,
      bytes,
      { timeoutMs: 5000, signal, extra: true },
    ]);
    expect(request.args).toEqual({ h, name, body: bytes, timeoutMs: 5000 });
  });

  it("refuses a call without the caller's signal or options", () => {
    expect(() => deviceCallArgs("serviceStatus", [h, name])).toThrow();
    expect(() => deviceCallArgs("stopHostService", [h, stop, {}])).toThrow();
    expect(() => deviceCallArgs("ensureService", [h, spec, undefined, signal])).toThrow();
    expect(() => deviceCallArgs("serviceRequest", [h, name, bytes, { timeoutMs: 5000 }])).toThrow();
  });

  it("refuses an absent method instead of looking up another one", async () => {
    const call = parsed("serviceStatus", { h, name });
    await expect(invokeDeviceMethod(recorder("stopService").point, call, signal)).rejects.toThrow();
  });

  it("sends stops as controls and other service work as steps", () => {
    expect(DEVICE_WORK_METHODS.filter((m) => deviceBrokerMethod(m) === "control")).toEqual([
      "stopTree",
      "kill",
      "stopService",
      "stopHostService",
    ]);
    for (const m of ["ensureService", "serviceStatus", "serviceRequest", "syncServiceNetwork"])
      expect(isDeviceWorkMethod(m) && deviceBrokerMethod(m)).toBe("step");
    expect(deviceBrokerMethod("openStream")).toBe("step");
    for (const m of ["report", "dialIn.onHello"]) expect(isDeviceWorkMethod(m)).toBe(false);
  });

  it("treats only sandbox and file system names as the device's sandbox name", () => {
    expect(sandboxNameOf({ method: "serviceStatus", args: { h, name } })).toBeUndefined();
    expect(sandboxNameOf({ method: "stopService", args: { h, name } })).toBeUndefined();
    expect(sandboxNameOf({ method: "destroyByName", args: { name: "cap-device-d7" } })).toBe(
      "cap-device-d7",
    );
    expect(sandboxNameOf({ method: "create", args: { name: "cap-device-d7" } })).toBe(
      "cap-device-d7",
    );
  });
});
