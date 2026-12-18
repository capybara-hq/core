import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  DEVICE_WORK_METHODS,
  type DeviceWorkMethod,
  deviceBrokerMethod,
  deviceCallArgs,
  invokeDeviceMethod,
} from "../../src/extensions/isolated/codecs/device-arguments.js";

const h = { id: "d7" };
const rules = { writeRoots: ["/w"], privateHosts: [], publicNetwork: "open" };
const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 30 };
const name = "cap-device-d7";
const fence = { token: 1 };
const tag = "01d1a949-e568-7000-8000-000000000007";
const req = { command: "true", cwd: "/w", timeoutMs: 5000, tag };
const device = { orgId: "o7", deviceId: "d7", handle: h };
const bytes = Uint8Array.from([1, 2, 3]);

// Every work method: the codec arguments a call carries and the positional arguments the
// SDK method receives for them, with S standing for the caller's signal.
const S = Symbol("signal");
const cases: Record<DeviceWorkMethod, [args: Record<string, unknown>, positional: unknown[]]> = {
  lowerCeiling: [
    { device, lower: { epoch: "e", revision: 2 } },
    [device, { epoch: "e", revision: 2 }, S],
  ],
  createFileSystem: [{ name, limits }, [{ name, limits, signal: S }]],
  destroyFileSystem: [{ fileSystem: h }, [h, S]],
  destroyFileSystemByName: [{ name }, [name, S]],
  create: [
    { name, limits, fileSystem: h, rules, fence },
    [{ name, limits, fileSystem: h, rules, fence, signal: S }],
  ],
  resume: [{ h, rules }, [h, { rules }, S]],
  suspend: [{ h }, [h, S]],
  destroy: [{ h, fence: null }, [h, S, null]],
  destroyByName: [{ name, fence }, [name, S, fence]],
  exec: [{ h, req }, [h, req, S]],
  startBackground: [{ h, req: { ...req, background: true } }, [h, { ...req, background: true }, S]],
  backgroundStatus: [{ h, tag }, [h, { tag }, S]],
  backgroundTail: [
    { h, tag, fromByte: 0, maxBytes: 4096 },
    [h, { tag, fromByte: 0, maxBytes: 4096 }, S],
  ],
  kill: [{ h, tags: [tag] }, [h, { tags: [tag] }, S]],
  readFile: [{ h, path: "/w/a", maxBytes: 9, rules }, [h, { path: "/w/a", maxBytes: 9, rules }, S]],
  writeFile: [{ h, path: "/w/a", bytes, rules }, [h, { path: "/w/a", bytes, rules }, S]],
  stat: [{ h, path: "/w/a", rules }, [h, { path: "/w/a", rules }, S]],
  list: [{ h, path: "/w", limit: 10 }, [h, "/w", { limit: 10, signal: S }]],
  scan: [{ h, base: "/w" }, [h, "/w", { signal: S }]],
  stopTree: [{ h, tree: { treeId: "t" } }, [h, { treeId: "t" }, S]],
  ensureService: [
    { h, spec: { name: "a.b", runtime: "node", entry: "m", args: [], files: {} }, rules },
    [h, { name: "a.b", runtime: "node", entry: "m", args: [], files: {} }, { rules }, S],
  ],
  serviceStatus: [{ h, name: "a.b" }, [h, "a.b", S]],
  stopService: [{ h, name: "a.b" }, [h, "a.b", S]],
  stopHostService: [{ h, stop: { service: "a.b" } }, [h, { service: "a.b" }, S]],
  serviceRequest: [
    { h, name: "a.b", body: bytes, timeoutMs: 9 },
    [h, "a.b", bytes, { timeoutMs: 9, signal: S }],
  ],
  syncServiceNetwork: [{ h, snapshot: { epoch: "e" } }, [h, { epoch: "e" }, S]],
  openStream: [{ h, target: { service: "a.b" } }, [h, { service: "a.b" }, S]],
};

function withSignal(positional: unknown[], signal: AbortSignal): unknown[] {
  const swap = (v: unknown): unknown =>
    v === S
      ? signal
      : v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]))
        : v;
  return positional.map(swap);
}

describe("isolated device arguments", () => {
  it("covers exactly the work methods", () => {
    expect(Object.keys(cases).sort()).toStrictEqual([...DEVICE_WORK_METHODS].sort());
  });

  it.each(DEVICE_WORK_METHODS)("maps %s both ways", async (method) => {
    const [args, positional] = cases[method];
    const signal = new AbortController().signal;
    const sdkArgs = withSignal(positional, signal);
    const mapped = deviceCallArgs(method, sdkArgs);
    expect(mapped.args).toStrictEqual(args);
    expect(mapped.signal).toBe(signal);
    const seen: unknown[][] = [];
    const point = {
      [method](this: unknown, ...received: unknown[]) {
        expect(this).toBe(point);
        seen.push(received);
        return Promise.resolve("ok");
      },
    } as unknown as DeviceProvider;
    await expect(invokeDeviceMethod(point, { method, args } as never, signal)).resolves.toBe("ok");
    expect(seen).toStrictEqual([sdkArgs]);
  });

  it("drops fields the codec does not name and refuses a missing signal", () => {
    const signal = new AbortController().signal;
    expect(
      deviceCallArgs("readFile", [h, { path: "/w/a", maxBytes: 9, rules, extra: 1 }, signal]).args,
    ).toStrictEqual({ h, path: "/w/a", maxBytes: 9, rules });
    expect(() => deviceCallArgs("suspend", [h])).toThrow();
    expect(() => deviceCallArgs("list", [h, "/w", { limit: 1 }])).toThrow();
    expect(() => deviceCallArgs("resume", [h, null, signal])).toThrow();
  });

  it("refuses an absent provider method", async () => {
    await expect(
      invokeDeviceMethod(
        {} as DeviceProvider,
        { method: "scan", args: { h, base: "/w" } },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });

  it("sends stops on the control path and other work as a step", () => {
    expect(deviceBrokerMethod("kill")).toBe("control");
    expect(deviceBrokerMethod("exec")).toBe("step");
    expect(deviceBrokerMethod("suspend")).toBe("step");
  });
});
