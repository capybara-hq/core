import { describe, expect, expectTypeOf, it } from "vitest";
import { DEVICE_PROTOCOL_VERSION, parseDeviceFrame } from "../src/device-protocol.js";
import {
  assertDeviceProviderDeclarations,
  DEVICE_CONSENT_REFUSAL_REASONS,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DeviceAccessError,
  type DeviceConsentRefusalDetails,
  type DeviceFence,
  type DeviceProvider,
  DeviceReplacementRequiredError,
  DeviceRequestNotSentError,
  type DeviceServiceSpec,
  deviceExecTag,
  deviceExecTagTime,
  EXEC_ENV_MAX_ENTRIES,
  type ExecRequest,
  isDeviceReplacementRequired,
  isDeviceRequestNotSent,
  isPermissionProfile,
  isSandboxOperationOutcomeUnknownError,
  isSandboxScopeDeniedError,
  isSandboxWorkUnsettledError,
  outsideSandboxConsentMessage,
  outsideSandboxConsentOf,
  type PersonalDeviceView,
  parseDeviceReport,
  parseExecRequest,
  parseExecResult,
  type SandboxHandle,
  type SandboxLimits,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
  type ServiceAdmission,
  type ServiceNetworkRoute,
  type ServicePlacement,
} from "../src/index.js";

const none = {
  owner: false,
  outsideSandbox: false,
  privateHosts: false,
  egressAllowlist: false,
  hostServices: false,
};

const rules = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" } as const;

const request = {
  command: "echo ok",
  timeoutMs: 1000,
  maxOutputBytes: 4096,
  tag: "019abcde-3456-7c2e-9f00-1234567890ab",
  actor: { accountId: "a1", conversationId: "c1" },
  rules,
};

describe("device-provider@2", () => {
  it("reserves the network fence for the handle and keeps create fenced separately", () => {
    expectTypeOf<SandboxHandle["networkFence"]>().toEqualTypeOf<DeviceFence | undefined>();
    expectTypeOf<Parameters<DeviceProvider["create"]>[0]["fence"]>().toEqualTypeOf<DeviceFence>();
    const networkFence = { token: 0 };
    expect(() => parseExecRequest({ ...request, networkFence })).toThrow();
    expect(() => parseExecRequest({ ...request, rules: { ...rules, networkFence } })).toThrow();
    expect(() =>
      parseDeviceFrame(
        { op: "resume", args: { rules: { ...rules, writeRoots: [] }, networkFence } },
        "req",
      ),
    ).toThrow();
  });

  it("recognizes the replacement signal across SDK copies only with the exact name and tag", () => {
    const signal = new DeviceReplacementRequiredError("cold replacement needed");
    expect(isDeviceReplacementRequired(signal)).toBe(true);
    const shape = { name: signal.name, deviceReplacementRequired: true };
    expect(isDeviceReplacementRequired(Object.assign(new Error("another copy"), shape))).toBe(true);
    for (const other of [
      shape,
      null,
      new Error(signal.message),
      Object.assign(new Error(), { name: signal.name }),
      Object.assign(new Error(), { deviceReplacementRequired: true }),
      Object.assign(new Error(), { ...shape, deviceReplacementRequired: "true" }),
    ])
      expect(isDeviceReplacementRequired(other)).toBe(false);
  });

  it("builds canonical UUIDv7 command tags from 48 bits of time and 74 random bits", () => {
    const uuid = "0b7c3f9e-4a1d-4c2e-9f00-1234567890ab";
    expect(deviceExecTag(0x019abcde3456, uuid)).toBe(request.tag);
    for (const ms of [0, 1, 0x019abcde3456, 0xffffffffffff]) {
      const tag = deviceExecTag(ms, uuid);
      expect(deviceExecTagTime(tag)).toBe(ms);
      expect(parseExecRequest({ ...request, tag }).tag).toBe(tag);
    }
    for (const ms of [-1, 1.5, NaN, Infinity, 2 ** 48])
      expect(() => deviceExecTag(ms, uuid)).toThrow(TypeError);
    for (const bad of [request.tag, "op", uuid.toUpperCase(), uuid.replace("-9f00-", "-ff00-")])
      expect(() => deviceExecTag(1, bad)).toThrow(TypeError);
    for (const tag of [
      uuid,
      "op",
      request.tag.toUpperCase(),
      request.tag.replace("-9f00-", "-0f00-"),
      `${request.tag}0`,
    ]) {
      expect(deviceExecTagTime(tag)).toBeNull();
      expect(() => parseExecRequest({ ...request, tag })).toThrow(/tag/);
    }
  });

  it("names the point @2", () => {
    expect(DEVICE_PROVIDER_EXTENSION_POINT).toBe("device-provider@2");
  });

  it("refuses outsideSandbox or hostServices without owner", () => {
    expect(() => assertDeviceProviderDeclarations({ ...none, outsideSandbox: true })).toThrow(
      /outsideSandbox requires owner/,
    );
    expect(() => assertDeviceProviderDeclarations({ ...none, hostServices: true })).toThrow(
      /hostServices requires owner/,
    );
  });

  it("accepts the five declarations and returns a frozen copy", () => {
    const owner = { ...none, owner: true, outsideSandbox: true, hostServices: true };
    const parsed = assertDeviceProviderDeclarations(owner);
    expect(parsed).toEqual(owner);
    expect(parsed).not.toBe(owner);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(assertDeviceProviderDeclarations({ ...none, privateHosts: true })).toEqual({
      ...none,
      privateHosts: true,
    });
  });

  it("requires every declaration as a boolean and refuses unknown keys", () => {
    const { hostServices: _, ...missing } = none;
    expect(() => assertDeviceProviderDeclarations(missing)).toThrow(TypeError);
    expect(() => assertDeviceProviderDeclarations({ ...none, owner: "yes" })).toThrow(
      /owner must be a boolean/,
    );
    expect(() => assertDeviceProviderDeclarations({ ...none, networkAllowlist: true })).toThrow(
      /unknown/,
    );
    expect(() => assertDeviceProviderDeclarations(Object.create(none))).toThrow(TypeError);
    const accessor = Object.defineProperty({ ...none }, "owner", { get: () => true });
    expect(() => assertDeviceProviderDeclarations(accessor)).toThrow(TypeError);
    expect(() => assertDeviceProviderDeclarations(null)).toThrow(TypeError);
    expect(() => assertDeviceProviderDeclarations([])).toThrow(TypeError);
  });

  it("protocol is 10 and has no scoped operations", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(10);
    expect(() => parseDeviceFrame({ op: "prepareReadFile", args: {} }, "req")).toThrow();
  });

  it("parses an exec result's network report, capped at 20 per list", () => {
    const ok = { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "", truncated: false };
    expect(parseExecResult(ok)).toEqual(ok);
    const reported = {
      ...ok,
      network: { asks: ["nas.local", "nas.local"], privateAccess: ["10.0.0.5:5432"] },
    };
    expect(parseExecResult(reported).network).toEqual({
      asks: ["nas.local"],
      privateAccess: ["10.0.0.5:5432"],
    });
    const asks = Array.from({ length: 25 }, (_, i) => `10.0.0.${i + 1}`);
    expect(() => parseExecResult({ ...ok, network: { asks, privateAccess: [] } })).toThrow(
      TypeError,
    );
  });

  it("parses the refused write and refuses other shapes", () => {
    const ok = { exitCode: null, timedOut: true, stdout: "", stderr: "", truncated: true };
    expect(parseExecResult(ok)).toEqual(ok);
    expect(parseExecResult({ ...ok, writeRefused: { path: "/etc/hosts" } }).writeRefused).toEqual({
      path: "/etc/hosts",
    });
    expect(() => parseExecResult({ ...ok, writeRefused: { path: "relative" } })).toThrow(TypeError);
    expect(() => parseExecResult({ ...ok, exitCode: 1.5 })).toThrow(TypeError);
    expect(() => parseExecResult({ ...ok, stdout: 1 })).toThrow(TypeError);
    expect(() => parseExecResult({ ...ok, blocked: [] })).toThrow(/unknown/);
    expect(() =>
      parseExecResult({ ...ok, network: { blocked: [{ host: "x", port: 1, layer: "org" }] } }),
    ).toThrow(TypeError);
  });

  it("parses an exec request with its rules and a tag that a kill pattern cannot misread", () => {
    const parsed = parseExecRequest({ ...request, cwd: "/workspace", env: { A: "1" } });
    expect(parsed).toEqual({ ...request, cwd: "/workspace", env: { A: "1" } });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(() => parseExecRequest({ ...request, tag: "Bad Tag" })).toThrow(/tag/);
    expect(() => parseExecRequest({ ...request, command: "" })).toThrow(/command/);
    expect(() => parseExecRequest({ ...request, timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => parseExecRequest({ ...request, rules: { ...rules, extra: 1 } })).toThrow(/rules/);
    expect(() => parseExecRequest({ ...request, background: true })).toThrow(/background/);
    expect(() => parseExecRequest({ ...request, actor: { accountId: "a1" } })).toThrow(/actor/);
    expect(() => parseExecRequest({ ...request, env: { A: 1 } })).toThrow(/env/);
  });

  it("refuses environment names and values a command line cannot carry, and too many", () => {
    for (const env of [{ "": "x" }, { "A=B": "x" }, { "A\0": "x" }, { A: "x\0y" }])
      expect(() => parseExecRequest({ ...request, env }), JSON.stringify(env)).toThrow(/env/);
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, ""]));
    expect(parseExecRequest({ ...request, env: many(EXEC_ENV_MAX_ENTRIES) }).env).toBeDefined();
    expect(() => parseExecRequest({ ...request, env: many(EXEC_ENV_MAX_ENTRIES + 1) })).toThrow(
      /at most/,
    );
  });

  it("reports no changeHint and no limitedBy", () => {
    const report = {
      revision: "r1",
      description: { en: "x" },
      home: null,
      limits: [],
      reset: true,
    };
    expect(parseDeviceReport(report)).toEqual(report);
    expect(() => parseDeviceReport({ ...report, changeHint: { en: "x" } })).toThrow(/unknown/);
    expect(() => parseDeviceReport({ ...report, limitedBy: [] })).toThrow(/unknown/);
  });

  it("keeps the definite refusal and unknown outcome errors, recognised across SDK copies", () => {
    const unsettled = new SandboxWorkUnsettledError("earlier work has not settled");
    expect(unsettled).toBeInstanceOf(Error);
    expect(unsettled.name).toBe("SandboxWorkUnsettledError");
    expect(isSandboxWorkUnsettledError(unsettled)).toBe(true);
    const notSent = new DeviceRequestNotSentError("connection changed");
    expect(isSandboxScopeDeniedError(notSent)).toBe(true);
    expect(isDeviceRequestNotSent(notSent)).toBe(true);
    expect(isDeviceRequestNotSent(new SandboxScopeDeniedError("outside writeRoots"))).toBe(false);
    expect(
      isSandboxOperationOutcomeUnknownError(new SandboxOperationOutcomeUnknownError("relay lost")),
    ).toBe(true);
    expect(
      isSandboxScopeDeniedError(
        Object.assign(new Error("x"), {
          name: "SandboxScopeDeniedError",
          sandboxScopeDenied: true,
        }),
      ),
    ).toBe(true);
    expect(isPermissionProfile("approve-for-me")).toBe(true);
    expect(isPermissionProfile("auto")).toBe(false);
  });

  it("exports frozen host consent refusal reasons and preserves structured details", () => {
    expect(DEVICE_CONSENT_REFUSAL_REASONS).toEqual(["disabled", "unreadable"]);
    expect(Object.isFrozen(DEVICE_CONSENT_REFUSAL_REASONS)).toBe(true);
    expectTypeOf<(typeof DEVICE_CONSENT_REFUSAL_REASONS)[number]>().toEqualTypeOf<
      DeviceConsentRefusalDetails["reason"]
    >();
    for (const reason of DEVICE_CONSENT_REFUSAL_REASONS) {
      const error = new DeviceAccessError("host_consent_missing", "Check host consent.", {
        details: { reason },
      });
      expect(error.code).toBe("host_consent_missing");
      expect(error.details).toEqual({ reason });
    }
  });

  it("signals a committed start review only for missing host consent without a refusal", () => {
    const opts = { startReviewRequested: true } as const;
    const message = "Check host consent.";
    const review = new DeviceAccessError("host_consent_missing", message, opts);
    expectTypeOf(review.startReviewRequested).toEqualTypeOf<true | undefined>();
    expect(review.startReviewRequested).toBe(true);
    expect(review.code).toBe("host_consent_missing");
    expect(review.details).toBeUndefined();

    const missing = new DeviceAccessError("host_consent_missing", message);
    expect(missing).not.toHaveProperty("startReviewRequested");
    const restarting = new DeviceAccessError("host_service_restarting", "Restarting.", opts);
    expect(restarting).not.toHaveProperty("startReviewRequested");
    for (const reason of DEVICE_CONSENT_REFUSAL_REASONS) {
      const refusal = new DeviceAccessError("host_consent_missing", message, {
        ...opts,
        details: { reason },
      });
      expect(refusal.details).toEqual({ reason });
      expect(refusal).not.toHaveProperty("startReviewRequested");
    }
  });

  it("recognizes local ceiling refusals and rejects old prompt messages", () => {
    for (const reason of DEVICE_CONSENT_REFUSAL_REASONS) {
      const denied = new SandboxScopeDeniedError(
        outsideSandboxConsentMessage({ reason }, "blocked"),
      );
      expect(outsideSandboxConsentOf(denied)).toEqual({ reason });
    }
    for (const message of [
      "consent_needed[timeout prompt=01234567]: ask",
      "outside_sandbox_refused[never]: no",
    ])
      expect(outsideSandboxConsentOf(new SandboxScopeDeniedError(message))).toBeUndefined();
  });

  it("has the small contract: rules on every work call, no scoped surface, no network limits", () => {
    expectTypeOf<ExecRequest["rules"]["writeRoots"]>().toEqualTypeOf<string[] | "instance">();
    expectTypeOf<"network" extends keyof SandboxLimits ? true : false>().toEqualTypeOf<false>();
    expectTypeOf<SandboxLimits>().toEqualTypeOf<{
      cpu: number;
      memoryMb: number;
      diskMb: number;
      maxCommandSeconds: number;
    }>();
    type Removed =
      | "permissionSupport"
      | "operation"
      | "prepare"
      | "browse"
      | "revokeOperation"
      | "background"
      | "networkAllowlist"
      | "limitsApplyAt"
      | "update"
      | "appliedNetwork"
      | "deliverSigned"
      | "killAll"
      | "killTagged"
      | "concurrentExec";
    expectTypeOf<Extract<Removed, keyof DeviceProvider>>().toEqualTypeOf<never>();
    expectTypeOf<DeviceProvider["kill"]>().returns.resolves.toEqualTypeOf<{
      killed: string[];
      stopped: string[];
    }>();
    expectTypeOf<Extract<"approvals", keyof ExecRequest["rules"]>>().toEqualTypeOf<never>();
    expectTypeOf<Parameters<NonNullable<DeviceProvider["serviceRequest"]>>[3]>().toEqualTypeOf<{
      timeoutMs: number;
      signal: AbortSignal;
      admission?: ServiceAdmission;
      route?: ServiceNetworkRoute;
    }>();
    expectTypeOf<Parameters<DeviceProvider["exec"]>[1]>().toEqualTypeOf<
      Omit<ExecRequest, "background">
    >();
    expectTypeOf<Parameters<DeviceProvider["startBackground"]>[1]>().toEqualTypeOf<ExecRequest>();
    // the instance's network baseline comes with create, resume and every service start
    expectTypeOf<Parameters<DeviceProvider["create"]>[0]["rules"]>().toEqualTypeOf<
      ExecRequest["rules"]
    >();
    expectTypeOf<Parameters<DeviceProvider["resume"]>[1]>().toEqualTypeOf<{
      rules: ExecRequest["rules"];
    }>();
    expectTypeOf<Parameters<NonNullable<DeviceProvider["ensureService"]>>[2]>().toEqualTypeOf<{
      rules: ExecRequest["rules"];
      ifRunning?: boolean;
      placement?: ServicePlacement;
    }>();
    expectTypeOf<ServicePlacement>().toEqualTypeOf<{ placementId: string; generation: number }>();
    expectTypeOf<"placement">().not.toExtend<keyof DeviceServiceSpec>();
  });

  it("exposes rotation independently from device availability and consent", () => {
    expectTypeOf<PersonalDeviceView>().toMatchTypeOf<{ restartingHostServices: string[] }>();
    const error = new DeviceAccessError(
      "host_service_restarting",
      "Restarting the local agent service…",
    );
    expect(error.code).toBe("host_service_restarting");
    expect(error.details).toBeUndefined();
  });
});
