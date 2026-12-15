import { describe, expect, it } from "vitest";
import { checkDeviceProvider } from "../../src/ctx/device-provider-check.js";

const fullFake = (owner = false): Record<string, unknown> => ({
  declarations: {
    owner,
    outsideSandbox: false,
    egressAllowlist: true,
    privateHosts: true,
    hostServices: false,
  },
  report: async () => {},
  createFileSystem: async () => {},
  destroyFileSystem: async () => {},
  destroyFileSystemByName: async () => {},
  create: async () => {},
  resume: async () => {},
  suspend: async () => {},
  destroy: async () => {},
  destroyByName: async () => {},
  exec: async () => {},
  startBackground: async () => {},
  backgroundStatus: async () => {},
  backgroundTail: async () => {},
  kill: async () => {},
  readFile: async () => {},
  writeFile: async () => {},
  stat: async () => {},
});

describe("checkDeviceProvider", () => {
  it.each(["report", "kill", "exec", "create", "createFileSystem"])(
    "refuses a provider without %s",
    (m) => {
      expect(() => checkDeviceProvider("p", { ...fullFake(), [m]: undefined })).toThrow(
        `plugin p: device-provider@2 requires ${m}`,
      );
    },
  );

  it("keeps the registered exact host stop and its provider receiver", async () => {
    const impl = fullFake();
    const receipt = { service: "local-agents.agents", placementId: "p", machineId: "m" };
    impl.stopHostService = async function (this: unknown, handle: unknown, stop: unknown) {
      expect(this).toBe(impl);
      expect(handle).toEqual({ id: "original" });
      expect(stop).toEqual(receipt);
      return receipt;
    };
    const stop = checkDeviceProvider("p", impl).stopHostService;
    impl.stopHostService = undefined;
    expect(await stop?.({ id: "original" }, receipt, new AbortController().signal)).toEqual(
      receipt,
    );
    expect(checkDeviceProvider("p", impl).stopHostService).toBeUndefined();
  });

  it("keeps the registered network control and its provider receiver", async () => {
    const impl = fullFake();
    const receipt = { service: "browser.browser", epoch: "test", revision: 1 };
    impl.syncServiceNetwork = async function (this: unknown) {
      expect(this).toBe(impl);
      return receipt;
    };
    const sync = checkDeviceProvider("p", impl).syncServiceNetwork;
    impl.syncServiceNetwork = undefined;
    expect(
      await sync?.(
        { id: "instance" },
        { ...receipt, scopes: [], expiresAt: Date.now() + 30000 },
        new AbortController().signal,
      ),
    ).toEqual(receipt);
    expect(checkDeviceProvider("p", impl).syncServiceNetwork).toBeUndefined();
  });

  it("captures declarations once at registration", () => {
    const impl = fullFake();
    const checked = checkDeviceProvider("p", impl);
    impl.declarations = {};
    expect(checked.declarations.owner).toBe(false);
    expect(Object.isFrozen(checked.declarations)).toBe(true);
  });

  it("requires ceiling control on owner devices without registering obsolete refresh controls", () => {
    const impl = fullFake(true);
    expect(() => checkDeviceProvider("p", impl)).toThrow(/lowerCeiling/);
    impl.lowerCeiling = async () => {};
    expect(checkDeviceProvider("p", impl)).not.toHaveProperty("refreshDeadline");
    impl.refreshDeadline = async () => {};
    expect(checkDeviceProvider("p", impl)).not.toHaveProperty("refreshDeadline");
  });

  it("accepts a complete provider", () => {
    const impl = fullFake();
    expect(checkDeviceProvider("p", impl)).toMatchObject({
      declarations: fullFake().declarations,
      exec: expect.any(Function),
    });
  });
});

describe("checkDeviceProvider and permissions.dialIn", () => {
  const dialIn = { protocol: "fake-dial-in/1" };
  const handler = { onHello: async () => ({ ok: true }) };

  it("refuses a provider declaring permissions.dialIn without dialIn.onHello", () => {
    expect(() => checkDeviceProvider("p", fullFake(), dialIn)).toThrow(
      "plugin p: device-provider@2 requires dialIn.onHello",
    );
    expect(() => checkDeviceProvider("p", { ...fullFake(), dialIn: {} }, dialIn)).toThrow(
      "requires dialIn.onHello",
    );
  });

  it("refuses a dialIn handler whose onFrame or onClose is no function", () => {
    expect(() =>
      checkDeviceProvider("p", { ...fullFake(), dialIn: { ...handler, onClose: 1 } }, dialIn),
    ).toThrow("requires dialIn.onClose to be a function");
  });

  it("refuses a provider implementing dialIn without declaring permissions.dialIn", () => {
    expect(() => checkDeviceProvider("p", { ...fullFake(), dialIn: handler })).toThrow(
      "implements dialIn without declaring permissions.dialIn",
    );
  });

  it("passes a provider that declares and implements dialIn", () => {
    const impl = { ...fullFake(), dialIn: handler };
    expect(checkDeviceProvider("p", impl, dialIn)).toMatchObject({
      declarations: fullFake().declarations,
      exec: expect.any(Function),
    });
  });
});
