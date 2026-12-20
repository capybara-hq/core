import { describe, expect, it, vi } from "vitest";
import { E2B_DEVICE_METHODS } from "../../src/ctx/device-provider-check.js";
import { childE2bProvider } from "../../src/extensions/isolated/child-device-provider.js";
import type { InvokeBroker } from "../../src/extensions/isolated/child-streams.js";
import { parseDeviceDescriptor } from "../../src/extensions/isolated/codecs/device-provider.js";
import { inProcessE2bRefused } from "../../src/extensions/isolation-test-seam.js";

// A cloud device: no owner, so no calls outside the sandbox and no host services.
const declarations = {
  owner: false,
  outsideSandbox: false,
  privateHosts: false,
  egressAllowlist: true,
  hostServices: false,
};
const methods = [...E2B_DEVICE_METHODS];
const signal = new AbortController().signal;

describe("the brokered E2B registration (child)", () => {
  it("declares exactly the E2B method set and no work of its own", () => {
    const { descriptor } = childE2bProvider({ transport: "e2b", declarations }, vi.fn());
    expect(descriptor).toEqual({ transport: "e2b", declarations, methods });
    expect(methods).toEqual([
      "report",
      "createFileSystem",
      "destroyFileSystem",
      "destroyFileSystemByName",
      "create",
      "resume",
      "suspend",
      "destroy",
      "destroyByName",
      "exec",
      "startBackground",
      "backgroundStatus",
      "backgroundTail",
      "kill",
      "readFile",
      "writeFile",
      "stat",
      "list",
      "scan",
      "ensureService",
      "serviceStatus",
      "stopService",
      "serviceRequest",
      "openStream",
    ]);
  });

  it("refuses anything but { transport: 'e2b', declarations }", () => {
    const exec = async () => ({});
    for (const value of [
      null,
      "e2b",
      { declarations },
      { transport: "s3", declarations },
      { transport: "e2b" },
      { transport: "e2b", declarations, exec },
      { transport: "e2b", declarations: { ...declarations, owner: "yes" } },
      { declarations, exec },
    ])
      expect(() => childE2bProvider(value, vi.fn()), JSON.stringify(value)).toThrow();
  });

  it("relays the host's ticket and returns only an exact method echo", async () => {
    const outcome = { method: "exec", ok: true, value: { exitCode: 0 } };
    const broker = vi.fn(async () => ({ ok: true, value: outcome }));
    const { invoke } = childE2bProvider(
      { transport: "e2b", declarations },
      broker as unknown as InvokeBroker,
    );
    await expect(invoke("exec", ["step", ["l1"], { method: "exec" }], signal)).resolves.toBe(
      outcome,
    );
    expect(broker).toHaveBeenCalledWith("device", "step", ["step", ["l1"]], signal);
    broker.mockResolvedValueOnce({ ok: true, value: { ...outcome, method: "kill" } });
    await expect(invoke("exec", ["step", ["l1"], { method: "exec" }], signal)).rejects.toThrow();
    await expect(invoke("exec", ["step", ["l1"], { method: "kill" }], signal)).rejects.toThrow();
  });

  it("refuses report (the host serves it) and every method outside the set", async () => {
    const broker = vi.fn();
    const { invoke } = childE2bProvider({ transport: "e2b", declarations }, broker);
    await expect(invoke("report", [{ method: "report" }], signal)).rejects.toThrow();
    for (const method of ["stopHostService", "lowerCeiling", "syncServiceNetwork", "stopTree"])
      await expect(invoke(method, ["step", [], { method }], signal), method).rejects.toThrow();
    expect(broker).not.toHaveBeenCalled();
  });
});

describe("the brokered E2B registration (host)", () => {
  const e2b = { transport: "e2b", declarations, methods };

  it("binds transport e2b to the plugin name device-e2b both ways", () => {
    expect(parseDeviceDescriptor("device-e2b", e2b)).toMatchObject({
      transport: "e2b",
      methods,
    });
    expect(() => parseDeviceDescriptor("device-e2b-fork", e2b)).toThrow();
    expect(() => parseDeviceDescriptor("device-docker", e2b)).toThrow();
    // A plain provider from device-e2b would let the child do the work.
    expect(() => parseDeviceDescriptor("device-e2b", { declarations, methods })).toThrow();
  });

  it("refuses any other method set or transport", () => {
    for (const value of [
      { ...e2b, methods: methods.filter((m) => m !== "scan") },
      { ...e2b, methods: [...methods, "openStream"] },
      { ...e2b, methods: [...methods.slice(1), "lowerCeiling"] },
      { ...e2b, transport: "s3" },
    ])
      expect(() => parseDeviceDescriptor("device-e2b", value), JSON.stringify(value)).toThrow();
    // Declarations that need methods outside the set fail the provider check.
    for (const change of [{ owner: true }, { owner: true, hostServices: true }])
      expect(() =>
        parseDeviceDescriptor("device-e2b", {
          ...e2b,
          declarations: { ...declarations, ...change },
        }),
      ).toThrow();
    expect(() =>
      parseDeviceDescriptor("device-e2b", e2b, { protocol: "capybara-device/10" }),
    ).toThrow();
  });

  it("leaves a plain provider from any other plugin unchanged", () => {
    const plain = parseDeviceDescriptor("device-docker", { declarations, methods });
    expect(plain).not.toHaveProperty("transport");
  });
});

describe("in-process device-e2b under the test seam", () => {
  const seam = (options: object) => options as Parameters<typeof inProcessE2bRefused>[0];

  it("is refused only for device-e2b in process while the seam isolates its provider", async () => {
    const { KERNEL_ISOLATION_TEST_SEAMS } = await import("../../src/lifecycle/tokens.js");
    const options = seam({
      [KERNEL_ISOLATION_TEST_SEAMS]: {
        admission: { "device-e2b": { deviceProviderFixture: true } },
      },
    });
    expect(inProcessE2bRefused(options, "device-e2b", false)).toBe(true);
    expect(inProcessE2bRefused(options, "device-e2b", true)).toBe(false);
    expect(inProcessE2bRefused(options, "device-docker", false)).toBe(false);
    // Production (no seam) keeps the released in-process plugin until 5.3a (spec §2).
    expect(inProcessE2bRefused(undefined, "device-e2b", false)).toBe(false);
    expect(inProcessE2bRefused(seam({}), "device-e2b", false)).toBe(false);
  });
});
