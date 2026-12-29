import * as sdk from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  type DeviceMethod,
  describeDeviceProvider,
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceDescriptor,
  parseDeviceOutcome,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import {
  decodeDeviceError,
  encodeDeviceBrokerError,
  encodeDeviceError,
} from "../../src/extensions/isolated/codecs/device-provider-errors.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { SandboxProviderUnreachableError } from "../../src/sandbox/unreachable.js";

const h = { id: "instance" };
const fs = { id: "volume" };
const name = "cap-device-device";
const fence = { token: 1 };
const limits = { cpu: 1, memoryMb: 128, diskMb: 1024, maxCommandSeconds: 60 };
const rules = { writeRoots: ["/workspace"], privateHosts: [], publicNetwork: "open" };
const baseline = { ...rules, writeRoots: [] };
const path = "/workspace/x";
const bytes = new Uint8Array([1, 2]);
const device = { deviceId: "device", orgId: "org", handle: null };
const lower = { epoch: "epoch", revision: 2, outsideSandbox: false } as const;
const ceiling = { ...lower, hostServices: true };
const report = { revision: "r", description: { en: "test" }, home: null, limits: [], reset: true };
const tag = sdk.deviceExecTag(100, "44ff9411-743e-4e40-b648-493cad44a26b");
const otherTag = sdk.deviceExecTag(101, "44ff9411-743e-4e40-b648-493cad44a26b");
const deadline = { lineageId: "line", revision: 3, expiresAt: 50000, remainingMs: 1000 };
const req = {
  command: "echo",
  actor: { accountId: "a", conversationId: "c" },
  tag,
  rules,
  authoritySource: "auto",
  timeoutMs: 1000,
  maxOutputBytes: 4,
};
const background = { outputPath: path, retainUntilMs: 50000, taskId: "bt_abcdef" };
const result = { exitCode: 0, timedOut: false, stdout: "", stderr: "", truncated: false };
const tail = { stdout: "�", stderr: "", truncated: false, nextByte: 3 };
const startedAt = "2026-12-15T00:00:00.000Z";
const service = "local-agents.agents";
const connection = {
  orgId: "org",
  machineId: "44ff9411-743e-4e40-b648-493cad44a26b",
  connectionId: "conn",
};
const callback = { deviceId: "device", connection };
const tree = { service, placementId: "place", treeId: "tree" };
const stop = { service, placementId: "place", machineId: "44ff9411-743e-4e40-b648-493cad44a26b" };
const ack = { service, epoch: "epoch", revision: 1 };
const snapshot = { ...ack, expiresAt: 50000, scopes: [] };
const admission = {
  ...tree,
  orgId: "org",
  deviceId: "device",
  accountId: "a",
  conversationId: "c",
  initiator: "person",
  agent: "claude",
  mode: "auto",
  modeDigest: "a".repeat(64),
  root: "~/project",
  cwd: "~/project/work",
  action: { kind: "launch", messageId: "m" },
};
const spec = {
  name: service,
  runtime: "node",
  entry: "main.js",
  args: [],
  files: { "main.js": bytes },
};
const status = {
  name: service,
  state: "running",
  stateDir: "/state",
  startedAt,
  filesDigest: sdk.deviceServiceFilesDigest(spec.files),
};
const cases = {
  report: [{ device }, report],
  lowerCeiling: [{ device, lower }, ceiling],
  createFileSystem: [{ name, limits }, fs],
  destroyFileSystem: [{ fileSystem: fs }, null],
  destroyFileSystemByName: [{ name }, null],
  create: [{ name, limits, rules: baseline, fileSystem: fs, fence }, h],
  resume: [{ h, rules: baseline }, "resumed"],
  suspend: [{ h }, null],
  destroy: [{ h, fence: null }, null],
  destroyByName: [{ name, fence }, null],
  exec: [{ h, req }, result],
  startBackground: [{ h, req: { ...req, background } }, { startedAt }],
  backgroundStatus: [
    { h, tag },
    { state: "exited", exitCode: null, timedOut: true },
  ],
  backgroundTail: [{ h, tag, fromByte: 2, maxBytes: 4 }, tail],
  kill: [
    { h, tags: [tag] },
    { killed: [], stopped: [tag] },
  ],
  readFile: [
    { h, path, rules, maxBytes: 2 },
    { data: bytes, truncated: false },
  ],
  writeFile: [{ h, path, rules, bytes }, null],
  stat: [
    { h, path, rules },
    { size: 2, isDir: false },
  ],
  list: [
    { h, path, limit: 1 },
    { entries: [{ name: "x", isDir: false }], truncated: true },
  ],
  scan: [{ h, base: "/workspace" }, [{ path, suggestedName: "x" }]],
  ensureService: [{ h, spec, rules: baseline }, status],
  stopService: [{ h, name: service }, null],
  serviceStatus: [{ h, name: service }, status],
  serviceRequest: [{ h, name: service, body: bytes, timeoutMs: 10, admission }, bytes],
  openStream: [{ h, target: { service } }, { ready: true }],
  syncServiceNetwork: [{ h, snapshot }, ack],
  stopTree: [{ h, tree }, tree],
  stopHostService: [{ h, stop }, stop],
  "dialIn.onHello": [{ ...callback, hello: { version: 1 } }, { ok: true }],
  "dialIn.onFrame": [{ ...callback, frame: {} }, null],
  "dialIn.onClose": [{ ...callback, reason: "replaced" }, null],
} satisfies Record<DeviceMethod, [object, unknown]>;
const methods = Object.keys(cases) as DeviceMethod[];
const descriptor = parseDeviceDescriptor(
  "test",
  {
    declarations: {
      owner: true,
      hostServices: true,
      privateHosts: true,
      outsideSandbox: true,
      egressAllowlist: false,
    },
    methods,
  },
  { protocol: "test/1" },
);
const context = { deviceId: "device", timeoutMs: 5000 };
function call(method: DeviceMethod, args: unknown = cases[method][0]) {
  return parseDeviceCall({ method, args }, { descriptor, maxWriteBytes: 2, maxFrameBytes: 1000 });
}
function reply(method: DeviceMethod, value: unknown, args?: unknown) {
  const original = call(method, args);
  const outcome = { method, ok: true, value };
  return parseDeviceOutcome(original, outcome, { call: original, outcome, ceiling });
}
const flags = {
  owner: false,
  hostServices: false,
  privateHosts: false,
  outsideSandbox: false,
  egressAllowlist: false,
};
const mandatory = [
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
] as const;
function provider() {
  return {
    declarations: { ...flags },
    report() {},
    ...Object.fromEntries(mandatory.map((m) => [m, () => {}])),
  };
}
describe("device-provider@2", () => {
  it("serves only sandbox services on Docker", () => {
    const services = [
      "ensureService",
      "serviceStatus",
      "stopService",
      "stopHostService",
      "serviceRequest",
      "openStream",
      "stopTree",
    ] as const;
    const all = {
      ...provider(),
      ...Object.fromEntries(
        [...services, "syncServiceNetwork", "exec", "kill", "backgroundStatus"].map((m) => [
          m,
          () => {},
        ]),
      ),
    };
    const docker = parseDeviceDescriptor(
      "device-docker",
      describeDeviceProvider("device-docker", all),
    );
    for (const method of services)
      expect(docker.methods.includes(method)).toBe(
        !["stopHostService", "stopTree"].includes(method),
      );
    for (const method of ["syncServiceNetwork", "exec", "kill", "backgroundStatus", "readFile"])
      expect(docker.methods).toContain(method);
    // Another plugin keeps every method it has.
    const other = parseDeviceDescriptor("test", describeDeviceProvider("test", all));
    for (const method of services) expect(other.methods).toContain(method);
  });

  it("replaces device-docker's declarations with the transport's and refuses a wider claim", () => {
    const transport = {
      owner: false,
      outsideSandbox: false,
      privateHosts: false,
      egressAllowlist: true,
      hostServices: false,
    };
    // Narrower than the transport, or equal: the host serves the transport's set.
    for (const declared of [flags, transport]) {
      const descriptor = describeDeviceProvider("device-docker", {
        ...provider(),
        declarations: { ...declared },
      });
      expect(parseDeviceDescriptor("device-docker", descriptor).declarations).toEqual(transport);
    }
    // Another plugin keeps its own declarations.
    expect(parseDeviceDescriptor("test", describeDeviceProvider("test", provider()))).toMatchObject(
      { declarations: flags },
    );
    // A revision cannot claim what the transport does not enforce.
    for (const wider of ["privateHosts", "hostServices", "owner", "outsideSandbox"]) {
      const declarations = { ...transport, [wider]: true };
      if (wider === "outsideSandbox" || wider === "hostServices") declarations.owner = true;
      const descriptor = { declarations, methods: [...mandatory, "report"] };
      expect(() => parseDeviceDescriptor("device-docker", descriptor)).toThrow();
    }
  });

  it("snapshots declarations, optional presence and nested callbacks", () => {
    const p = provider();
    const descriptor = describeDeviceProvider("test", p);
    p.declarations.owner = true;
    expect(descriptor.declarations).toEqual(flags);
    expect(descriptor.methods).not.toContain("list");
    expect(descriptor.methods).not.toContain("refreshDeadline");
    expect(parseDeviceDescriptor("test", descriptor)).toEqual(descriptor);
    const dialIn = { onHello() {}, onClose() {} };
    const full = { ...provider(), dialIn, list() {} };
    const permission = { protocol: "test/1" };
    const withDial = describeDeviceProvider("test", full, permission);
    expect(withDial.methods).toContain("dialIn.onClose");
    expect(withDial.methods).not.toContain("dialIn.onFrame");
    expect(() => parseDeviceDescriptor("test", withDial)).toThrow();
    expect(() => describeDeviceProvider("test", full)).toThrow();
    for (const methods of [
      [],
      [...descriptor.methods, "unknown"],
      [...descriptor.methods, "report"],
    ])
      expect(() => parseDeviceDescriptor("test", { ...descriptor, methods })).toThrow();
    for (const invalid of [
      p,
      { ...provider(), list: 1 },
      { ...provider(), killAll() {} },
      { ...provider(), report: undefined },
    ])
      expect(() => describeDeviceProvider("test", invalid)).toThrow();
  });
  it("limits report and hello and distinguishes leased work", () => {
    expect(deviceProviderCodec.methods.report.maxTimeoutMs).toBe(10000);
    expect(deviceProviderCodec.methods["dialIn.onHello"].maxTimeoutMs).toBe(10000);
    expect(deviceProviderCodec.methods.exec.lease).toBe(true);
    expect(deviceProviderCodec.methods["destroy.leased"].lease).toBe(true);
  });
  for (const method of methods)
    it(method, () => {
      const [args, value] = cases[method];
      expect(call(method)).toEqual({ method, args });
      expect(reply(method, value)).toEqual({ method, ok: true, value });
      expect(() => call(method, { ...args, extra: 1 })).toThrow(IsolatedRpcError);
      expect(() => parseDeviceOutcome(call(method), { method, ok: true, value, extra: 1 })).toThrow(
        IsolatedRpcError,
      );
      expect(() => parseDeviceOutcome(call(method), { method: "other", ok: true, value })).toThrow(
        IsolatedRpcError,
      );
    });
  it("rejects unadvertised, malformed and over-budget arguments", () => {
    for (const [method, bad] of [
      ["exec", { req: { ...req, background } }],
      ["exec", { req: { ...req, deadline: { ...deadline, remainingMs: 0 } } }],
      ["startBackground", { req }],
      ["backgroundTail", { maxBytes: 3 }],
      ["backgroundTail", { maxBytes: 65537 }],
      ["backgroundStatus", { tag: "bad" }],
      ["kill", { tags: [tag, tag] }],
      ["create", { fence: { token: -1 } }],
      ["create", { rules }],
      ["resume", { rules: { ...baseline, outsideSandbox: true } }],
      ["destroy", { fence: undefined }],
      ["readFile", { path: "/tmp/%2e%2e/x" }],
      ["writeFile", { path: "/workspace2/x" }],
      ["writeFile", { bytes: new Uint8Array(3) }],
      ["stat", { path: "relative" }],
      ["list", { limit: 1001 }],
      ["scan", { base: "//bad" }],
      ["ensureService", { rules }],
      ["ensureService", { spec: { ...spec, env: { PATH: "bad" } } }],
      ["ensureService", { spec: { ...spec, host: true } }],
      ["ensureService", { placement: { placementId: "p", generation: 1 } }],
      ["ensureService", { ifRunning: true }],
      ["ensureService", { spec: { ...spec, files: { ...spec.files, "../bad": bytes } } }],
      [
        "serviceRequest",
        { route: { conversationId: "c", scopeId: "44ff9411-743e-4e40-b648-493cad44a26b" } },
      ],
      ["serviceRequest", { name: "other.service" }],
      ["serviceRequest", { admission: { ...admission, deadline: { ...deadline, revision: 0 } } }],
      ["openStream", { target: { service: "bare" } }],
      ["dialIn.onClose", { reason: "invalid" }],
      ["dialIn.onFrame", { frame: { secret: `cap_dev_${"a".repeat(43)}` } }],
    ] as const)
      expect(() => call(method, { ...cases[method][0], ...bad }), method).toThrow(IsolatedRpcError);
    for (const method of [
      "refreshDeadline",
      "killAll",
      "exec.leased",
      "constructor",
      "dialIn.unknown",
    ])
      expect(() => parseDeviceCall({ method, args: {} }, { descriptor })).toThrow();
  });
  it("checks receipts and value bounds independently of matching broker evidence", () => {
    for (const [method, value] of [
      ["report", { ...report, revision: "x".repeat(129) }],
      ["lowerCeiling", { ...ceiling, hostServices: false }],
      ["create", { id: "i", roots: { workspace: "/", skills: "/s", tmp: "/t" } }],
      ["stopTree", { ...tree, treeId: "other" }],
      ["stopHostService", { ...stop, machineId: "other" }],
      ["syncServiceNetwork", { ...ack, revision: 2 }],
      ["exec", { ...result, stdout: "abcd", stderr: "a" }],
      ["exec", { ...result, timedOut: true }],
      ["exec", { ...result, network: { asks: [] } }],
      ["exec", { ...result, dropped: ["relative"] }],
      ["startBackground", { startedAt: "invalid" }],
      ["backgroundStatus", { state: "exited", exitCode: 124, timedOut: true }],
      ["backgroundTail", { ...tail, nextByte: 7 }],
      ["backgroundTail", { ...tail, nextByte: 1 }],
      ["backgroundTail", { ...tail, stdout: "abcde" }],
      ["kill", { stopped: [tag, tag], killed: [] }],
      ["kill", { stopped: [], killed: [otherTag] }],
      ["readFile", { data: new Uint8Array(3), truncated: false }],
      ["stat", { size: -1, isDir: true }],
      ["scan", [{ path: "/workspace2/x", suggestedName: "x" }]],
      ["scan", [{ path, suggestedName: "other" }]],
      ["list", { entries: [{ name: "../x", isDir: true }], truncated: false }],
      ["serviceStatus", { ...status, state: "stopped" }],
      ["ensureService", { ...status, filesDigest: `sha256:${"0".repeat(64)}` }],
      ["serviceStatus", { ...status, name: "other.service" }],
      ["dialIn.onHello", { ok: false, code: "invalid", message: "unsafe\ntext" }],
    ] as const)
      expect(() => reply(method, value), method).toThrow(IsolatedRpcError);
  });
  it("distinguishes empty files, absent paths, probes, missing tags and uncertain exits", () => {
    for (const value of [null, { data: new Uint8Array(), truncated: false }])
      expect(reply("readFile", value)).toMatchObject({ value });
    for (const value of [
      { state: "unknown" },
      { state: "too_old" },
      { state: "exited", exitCode: 124 },
    ])
      expect(reply("backgroundStatus", value)).toMatchObject({ value });
    expect(
      reply(
        "ensureService",
        { name: service, state: "stopped", stateDir: "/state", startedAt: null },
        { h, spec: { ...spec, entry: "", files: {} }, rules: baseline, ifRunning: true },
      ),
    ).toMatchObject({ ok: true });
  });
  it("requires independent proof of the same call and exact outcome", () => {
    const original = call("resume");
    const outcome = { method: "resume", ok: true, value: "gone" };
    expect(() => parseDeviceOutcome(original, outcome)).toThrow();
    expect(() =>
      parseDeviceOutcome(original, outcome, {
        call: original,
        outcome: { ...outcome, value: "resumed" },
      }),
    ).toThrow();
    expect(() =>
      parseDeviceOutcome(original, outcome, {
        call: call("resume", { h: { id: "other" }, rules: baseline }),
        outcome,
      }),
    ).toThrow();
  });
});
describe("closed device failures", () => {
  for (const reason of [...sdk.DEVICE_CONSENT_REFUSAL_REASONS, undefined])
    it(`round trips consent ${reason}`, () => {
      const details = reason ? { reason } : undefined;
      const error = new sdk.DeviceAccessError(
        "host_consent_missing",
        "Refused",
        details ? { details } : undefined,
      );
      const wire = encodeDeviceError(error);
      expect(wire).toStrictEqual({
        kind: "access",
        message: "Refused",
        code: error.code,
        ...(details && { details }),
      });
      const decoded = decodeDeviceError(wire, context);
      expect(decoded).toBeInstanceOf(sdk.DeviceAccessError);
      expect((decoded as sdk.DeviceAccessError).details).toEqual(details);
    });
  it("keeps kernel start review evidence out of provider and generic broker errors", () => {
    const spoof = new sdk.DeviceAccessError("host_consent_missing", "Device access was refused", {
      startReviewRequested: true,
    });
    for (const encode of [encodeDeviceError, encodeDeviceBrokerError]) {
      const wire = encode(spoof);
      expect(wire).not.toHaveProperty("startReviewRequested");
      expect(() => decodeDeviceError({ ...wire, startReviewRequested: true }, context)).toThrow(
        IsolatedRpcError,
      );
    }
  });
  it("rejects invalid details on both paths, including unknown reasons", () => {
    for (const [code, details] of [
      ["not_owner", { reason: "disabled" }],
      ["host_consent_missing", {}],
      ["host_consent_missing", { reason: "disabled", prompt: "x" }],
      ["host_consent_missing", { reason: "other" }],
      ["bad_code", undefined],
    ] as const) {
      const wire = { kind: "access", code, details, message: "Refused" };
      expect(() => decodeDeviceError(wire, context)).toThrow(IsolatedRpcError);
      expect(() =>
        encodeDeviceError(
          Object.assign(new sdk.DeviceAccessError("not_owner", "Refused"), { code, details }),
        ),
      ).toThrow(IsolatedRpcError);
    }
  });
  it("rejects child text and forged fields before reconstruction", () => {
    for (const message of [
      "a\nb",
      "a\u2060b",
      "x".repeat(301),
      `cap_dev_${"a".repeat(43)}`,
      "Bearer secret",
      "socket hang up",
    ]) {
      expect(() => decodeDeviceError({ kind: "ordinary", message }, context)).toThrow(
        IsolatedRpcError,
      );
      expect(() => encodeDeviceError(new Error(message))).toThrow(IsolatedRpcError);
    }
    for (const extra of [{ cause: {} }, { stack: "x" }, { sandboxGone: true }])
      expect(() =>
        decodeDeviceError({ kind: "ordinary", message: "Failed", ...extra }, context),
      ).toThrow();
    expect(() =>
      decodeDeviceError({ kind: "stale", message: "Stale", current: -1 }, context),
    ).toThrow();
    expect(() =>
      decodeDeviceError({ kind: "project", reason: { en: "Denied", zh: "unsafe\nx" } }, context),
    ).toThrow();
  });
  it("reconstructs SDK errors and demands broker proof for consequential failures", () => {
    for (const [method, error] of [
      ["exec", new sdk.SandboxGoneError("Gone")],
      [
        "exec",
        new sdk.DeviceRequestNotSentError("Unsent", { cause: new sdk.SandboxGoneError("Gone") }),
      ],
      [
        "exec",
        new sdk.SandboxScopeDeniedError(
          sdk.outsideSandboxConsentMessage({ reason: "disabled" }, "Denied"),
        ),
      ],
      ["exec", new sdk.SandboxWorkUnsettledError("Busy")],
      ["exec", new sdk.SandboxOperationOutcomeUnknownError("Unknown")],
      ["exec", new sdk.StaleFenceError("Stale", { current: 3 })],
      ["destroy", new sdk.DeviceReplacementRequiredError("Replace")],
      ["create", new sdk.FileSystemGoneError("Lost")],
      ["list", new sdk.ProjectPathRefusedError({ en: "Denied", zh: "拒绝" })],
      ["exec", new sdk.DeviceOfflineError("device")],
      ["openStream", new sdk.DialInStreamElsewhereError("device")],
      ["exec", new sdk.DialInAnswerTimeoutError(5000)],
      ["exec", new SandboxProviderUnreachableError("connect", "Failed")],
      ["exec", new SandboxProviderUnreachableError("dropped", "Failed")],
      ["ensureService", new sdk.DeviceAccessError("host_consent_missing", "Denied")],
    ] as const) {
      const wire = encodeDeviceError(error);
      const decoded = decodeDeviceError(wire, context);
      expect(decoded).toBeInstanceOf(error.constructor);
      expect(encodeDeviceError(decoded)).toEqual(wire);
      if (sdk.isDeviceRequestNotSent(error))
        expect(decoded.cause).toBeInstanceOf(sdk.SandboxGoneError);
      if (sdk.outsideSandboxConsentOf(error))
        expect(sdk.outsideSandboxConsentOf(decoded)).toEqual({ reason: "disabled" });
      const original = sdk.outsideSandboxConsentOf(error)
        ? call("exec", { h, req: { ...req, rules: { ...rules, outsideSandbox: true } } })
        : method === "ensureService"
          ? call(method, {
              h,
              rules: baseline,
              spec: { ...spec, host: true },
              placement: { placementId: "place", generation: 1 },
            })
          : call(method);
      const outcome = { method, ok: false, error: wire };
      expect(() => parseDeviceOutcome(original, outcome)).toThrow();
      expect(parseDeviceOutcome(original, outcome, { call: original, outcome })).toEqual(outcome);
    }
    const outcome = {
      method: "report",
      ok: false,
      error: encodeDeviceError(new sdk.SandboxGoneError("Gone")),
    };
    expect(() =>
      parseDeviceOutcome(call("report"), outcome, { call: call("report"), outcome }),
    ).toThrow();
  });
});

describe("admission and wire boundaries", () => {
  it.each(["exec", "startBackground"] as const)(
    "requires provenance only on owner %s and binds it to the invocation",
    (method) => {
      const { authoritySource, ...plain } = cases[method][0].req;
      expect(() => call(method, { h, req: plain })).toThrow(IsolatedRpcError);
      const nonOwner = describeDeviceProvider("test", provider());
      const native = { ...plain, rules: { ...rules, writeRoots: "instance" } };
      const dispatch = (req: unknown) =>
        parseDeviceCall({ method, args: { h, req } }, { descriptor: nonOwner });
      expect(dispatch(native)).toMatchObject({ method });
      expect(() => dispatch({ ...native, authoritySource })).toThrow(IsolatedRpcError);
      const original = call(method);
      const forged = call(method, { h, req: { ...plain, authoritySource: "once" } });
      const outcome = { method, ok: true, value: cases[method][1] };
      expect(parseDeviceOutcome(original, outcome, { call: original, outcome })).toEqual(outcome);
      expect(() => parseDeviceOutcome(original, outcome, { call: forged, outcome })).toThrow(
        IsolatedRpcError,
      );
    },
  );
  it("requires advertised methods, declared authority and network fences when bound", () => {
    const descriptor = describeDeviceProvider("test", {
      ...provider(),
      declarations: { ...flags, egressAllowlist: true },
    });
    const rules = { ...baseline, writeRoots: "instance" };
    const bound = (method: DeviceMethod, args: unknown) =>
      parseDeviceCall({ method, args }, { descriptor });
    expect(() => bound("list", cases.list[0])).toThrow();
    expect(() => bound("resume", { h, rules })).toThrow();
    expect(() =>
      bound("exec", {
        h: { ...h, networkFence: fence },
        req: { ...req, rules: { ...rules, outsideSandbox: true } },
      }),
    ).toThrow();
    expect(bound("resume", { h: { ...h, networkFence: fence }, rules })).toMatchObject({
      method: "resume",
    });
    expect(() =>
      describeDeviceProvider("test", { ...provider(), "dialIn.onHello"() {} }),
    ).toThrow();
  });
  it("refuses non-data fields, sparse arrays and invalid property names without reading getters", () => {
    let touched = false;
    const args = Object.defineProperty({ h }, "tag", {
      get() {
        touched = true;
        return tag;
      },
      enumerable: true,
    });
    expect(() => call("backgroundStatus", args)).toThrow();
    expect(touched).toBe(false);
    expect(() => call("kill", { h, tags: new Array(1) })).toThrow();
    expect(() =>
      call("ensureService", {
        ...cases.ensureService[0],
        spec: { ...spec, files: { "main.js": bytes, ["__proto__"]: bytes } },
      }),
    ).toThrow();
    expect(() => call("stat", { ...cases.stat[0], h: Object.create(h) })).toThrow();
    expect(() => call("report", { device, extra: undefined })).toThrow();
  });
  it("separates provider-local callbacks and reports from effect receipts", () => {
    for (const method of [
      "report",
      "dialIn.onFrame",
      "dialIn.onHello",
      "dialIn.onClose",
    ] as const) {
      const local = { method, ok: true, value: cases[method][1] };
      expect(parseDeviceOutcome(call(method), local)).toEqual(local);
    }
    const failed = { method: "exec", ok: false, error: encodeDeviceError(new Error("Failed")) };
    expect(parseDeviceOutcome(call("exec"), failed)).toEqual(failed);
    for (const method of [
      "kill",
      "stopTree",
      "stopHostService",
      "destroy",
      "syncServiceNetwork",
      "backgroundStatus",
    ] as const) {
      expect(() =>
        parseDeviceOutcome(call(method), { method, ok: true, value: cases[method][1] }),
      ).toThrow();
    }
  });
  it("pins setup and service routing to the exact admitted invocation", () => {
    const route = { conversationId: "c", scopeId: "44ff9411-743e-4e40-b648-493cad44a26b" };
    const request = { h, name: service, body: bytes, timeoutMs: 10, route };
    const original = call("serviceRequest", request);
    const outcome = { method: "serviceRequest", ok: true, value: bytes };
    expect(() =>
      parseDeviceOutcome(original, outcome, {
        call: call("serviceRequest", { ...request, route: { ...route, conversationId: "other" } }),
        outcome,
      }),
    ).toThrow();
    expect(
      reply("ensureService", status, {
        ...cases.ensureService[0],
        spec: { ...spec, host: true },
        placement: { placementId: "place", generation: 1 },
      }),
    ).toMatchObject({ ok: true });
    expect(() =>
      reply("scan", [
        { path: "/workspace/z", suggestedName: "z" },
        { path, suggestedName: "x" },
      ]),
    ).toThrow();
    expect(() =>
      reply(
        "list",
        {
          entries: [
            { name: "z", isDir: false },
            { name: "a", isDir: true },
          ],
          truncated: false,
        },
        { h, path, limit: 2 },
      ),
    ).toThrow();
  });
  it("rejects a host refusal or outside-sandbox refusal on unrelated work even with a matching envelope", () => {
    for (const error of [
      new sdk.DeviceAccessError("host_consent_missing", "Refused"),
      new sdk.SandboxScopeDeniedError(
        sdk.outsideSandboxConsentMessage({ reason: "disabled" }, "Refused"),
      ),
    ]) {
      const original = call("exec");
      const outcome = { method: "exec", ok: false, error: encodeDeviceError(error) };
      expect(() => parseDeviceOutcome(original, outcome, { call: original, outcome })).toThrow();
    }
  });
});

it("requires a locally validated provider descriptor before accepting the same list call", () => {
  const request = { method: "list", args: cases.list[0] };
  const absent = parseDeviceDescriptor(
    "test",
    { ...descriptor, methods: methods.filter((m) => m !== "list") },
    { protocol: "test/1" },
  );
  expect(parseDeviceCall(request, { descriptor })).toEqual(request);
  expect(() => parseDeviceCall(request, { descriptor: absent })).toThrow(IsolatedRpcError);
  for (const bounds of [undefined, {}, { descriptor: structuredClone(descriptor) }]) {
    expect(() => Reflect.apply(parseDeviceCall, null, [request, bounds])).toThrow(IsolatedRpcError);
  }
});

it("projects broker errors to public copy without exposing host diagnostics", () => {
  const diagnostic = "Internal transport dial attempt on worker number 17";
  const consent = new sdk.DeviceAccessError("host_consent_missing", diagnostic, {
    details: { reason: "disabled" },
  });
  const cases = [
    [new Error(diagnostic), "ordinary"],
    [new sdk.ProjectPathRefusedError({ en: diagnostic, zh: diagnostic }), "project"],
    [consent, "access"],
    [new sdk.StaleFenceError(diagnostic, { current: 17 }), "stale"],
    [
      new sdk.DeviceRequestNotSentError(diagnostic, {
        cause: new sdk.SandboxGoneError(diagnostic),
      }),
      "notSentGone",
    ],
    [
      new sdk.SandboxScopeDeniedError(
        sdk.outsideSandboxConsentMessage({ reason: "disabled" }, diagnostic),
      ),
      "scope",
    ],
    [new sdk.SandboxWorkUnsettledError(diagnostic), "unsettled"],
    [new sdk.SandboxOperationOutcomeUnknownError(diagnostic), "unknown"],
    [new sdk.DeviceReplacementRequiredError(diagnostic), "replacement"],
    [new sdk.SandboxGoneError(diagnostic), "gone"],
    [new sdk.FileSystemGoneError(diagnostic), "fileSystemGone"],
  ] as const;
  for (const [error, kind] of cases) {
    const wire = encodeDeviceBrokerError(error);
    expect(wire.kind).toBe(kind);
    expect(JSON.stringify(wire)).not.toContain(diagnostic);
    const decoded = decodeDeviceError(wire, context);
    expect(decoded).toBeInstanceOf(error.constructor);
    if (kind === "stale") expect(decoded).toMatchObject({ current: 17 });
    if (kind === "scope")
      expect(sdk.outsideSandboxConsentOf(decoded)).toEqual({ reason: "disabled" });
  }
  expect(
    encodeDeviceBrokerError(new sdk.DeviceAccessError("invalid_request", diagnostic)),
  ).toMatchObject({
    code: "invalid_request",
    message: "Device access was refused",
  });
  expect(encodeDeviceBrokerError(123)).toEqual(encodeDeviceBrokerError(new Error(diagnostic)));
  expect(encodeDeviceBrokerError(consent)).toMatchObject({
    code: "host_consent_missing",
    details: { reason: "disabled" },
  });
  expect(encodeDeviceError(consent)).toMatchObject({ message: diagnostic });
});

for (const method of ["exec", "backgroundStatus"] as const)
  it(`checks merge diagnostics before SDK parsing for ${method}`, () => {
    const value =
      method === "exec"
        ? { ...result, stdout: "x\ny", stderr: "\t" }
        : { state: "exited", exitCode: 1 };
    const mergeError = "x".repeat(sdk.EXEC_MERGE_ERROR_MAX);
    expect(reply(method, { ...value, mergeError })).toMatchObject({
      value: { ...value, mergeError },
    });
    for (const message of [
      `${mergeError}x`,
      "a\nb",
      "a\u2060b",
      "Bearer private",
      "socket hang up",
      `cap_dev_${"a".repeat(43)}`,
    ]) {
      expect(() => reply(method, { ...value, mergeError: message })).toThrow(IsolatedRpcError);
    }
  });
