import {
  type DeviceAccessCtx,
  DeviceAccessError,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
  type PluginExtensionSection,
} from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { assertIsolatedSection } from "../../src/extensions/isolated/admission.js";
import {
  decodeDeviceAccessError,
  deviceAccessInventory,
  parseLoopbackPortsRequest,
  parseLoopbackPortsResult,
} from "../../src/extensions/isolated/codecs/device-access.js";
import { CODEC_CONTROL_BYTES } from "../../src/extensions/isolated/codecs/framing.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";

it("requires trusted execution when an otherwise admissible section declares device access", () => {
  const section: PluginExtensionSection = {
    entry: "./dist/index.mjs",
    manifest: {
      name: "device-test",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      requires: [],
      optional: [],
      permissions: {},
      config: { deployment: [] },
    },
  };
  expect(() => assertIsolatedSection(section)).not.toThrow();
  section.manifest.permissions = { deviceAccess: { services: ["browser"] } };
  expect(() => assertIsolatedSection(section)).toThrow(
    /^This extension declares a capability that requires trusted execution$/,
  );
});

it("admits declared device access only under the test seam's deviceAccessFixture (5.1e)", () => {
  const section: PluginExtensionSection = {
    entry: "./dist/index.mjs",
    manifest: {
      name: "device-test",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      requires: [],
      optional: [],
      permissions: {
        deviceAccess: {
          services: ["browser"],
          loopbackPorts: true,
          siteAccess: true,
          hostServices: ["agents"],
        },
      },
      config: { deployment: [] },
    },
  };
  // host services stay refused until plan PR 4 lifts the placement rule with them
  expect(() => assertIsolatedSection(section, { deviceAccessFixture: true })).toThrow(
    /^This extension declares a capability that requires trusted execution$/,
  );
  section.manifest.permissions = {
    deviceAccess: { services: ["browser"], loopbackPorts: true, siteAccess: true },
  };
  expect(() => assertIsolatedSection(section, { deviceAccessFixture: true })).not.toThrow();
  for (const grant of [{}, { deviceProviderFixture: true as const }, { browserFullAccess: true }])
    expect(() => assertIsolatedSection(section, grant)).toThrow(
      /^This extension declares a capability that requires trusted execution$/,
    );
});

it("accounts for every SDK method, wrapper check, backend scope and SDK completion", () => {
  expect(deviceAccessInventory).toStrictEqual({
    ensureService: ["named-service", "owner-tool", "promise", "reviewed-files"],
    request: ["named-service", "owner-tool", "promise", "bytes"],
    ensureHostService: ["named-host", "tool-or-person", "promise", "reviewed-files"],
    hostRequest: ["named-host", "tool-or-person", "promise", "bytes"],
    stopHostService: ["withdrawal", "tool-or-person-declared-host", "promise", "stop"],
    onServiceEvent: ["named-host-at-dispatch", "setup", "void", "disposable-callback"],
    personalDevices: ["any-service", "org-account", "promise", "read"],
    reportBlockedHosts: ["any-service", "tool", "void", "observation"],
    streamTicket: ["any-service", "viewer", "promise", "single-use-ticket"],
    addNetworkHosts: ["any-service", "owner", "promise", "refused"],
    answerHandoff: ["any-service", "owner-pending-handoff", "promise", "answer"],
    grantLoopbackPort: ["loopback", "attended-owner-panel-service-port", "promise", "grant"],
    loopbackPorts: ["loopback", "owner-service", "promise", "read"],
    revokeLoopbackPort: ["withdrawal", "owner-loopback-service-port", "promise", "revoke"],
    requestSiteAccess: ["site", "owner-tool", "promise", "handoff"],
    siteGrants: ["site", "owner-service", "promise", "read"],
    revokeSiteGrant: ["withdrawal", "owner-site-service-origin-action", "promise", "revoke"],
  } satisfies Record<keyof DeviceAccessCtx, string[]>);
});

const reference = "0123456789abcdef".repeat(2);
const listing = { method: "loopbackPorts", reference, service: "browser" };

it("accepts only the listing method, opaque reference and SDK service name", () => {
  expect(parseLoopbackPortsRequest(listing)).toStrictEqual(listing);
  for (const field of [
    "owner",
    "orgId",
    "deviceId",
    "conversationId",
    "deadline",
    "permissionKey",
    "grant",
  ]) {
    expect(() => parseLoopbackPortsRequest({ ...listing, [field]: "forged" })).toThrow(
      IsolatedRpcError,
    );
  }
  for (const patch of [
    { method: "grantLoopbackPort" },
    { reference: reference.toUpperCase() },
    { reference: reference.slice(1) },
    { reference: `${reference}0` },
    { reference: "g".repeat(32) },
    { service: "" },
    { service: "Browser" },
    { service: "1browser" },
    { service: "a".repeat(33) },
    { service: "a".repeat(CODEC_CONTROL_BYTES) },
  ])
    expect(() => parseLoopbackPortsRequest({ ...listing, ...patch })).toThrow(IsolatedRpcError);
});

it("rejects non-JSON request data without reading accessors", () => {
  let reads = 0;
  for (const input of [
    Object.create(listing),
    new Proxy(listing, {}),
    { method: "loopbackPorts", reference },
    Object.assign(Object.create({}), listing),
    Object.defineProperty({ ...listing }, "scope", { value: "hidden" }),
    Object.defineProperty({ ...listing }, "service", {
      enumerable: false,
      get() {
        reads++;
        return "browser";
      },
    }),
    { ...listing, [Symbol()]: true },
    { ...listing, grant: undefined },
  ])
    expect(() => parseLoopbackPortsRequest(input)).toThrow(IsolatedRpcError);
  expect(reads).toBe(0);
});

const first = { port: 1, source: "human", expiresAt: "2000-02-29T00:00:00.000Z", database: false };
const maxList = Array.from({ length: LOOPBACK_MAX_PORTS_PER_SERVICE }, (_, i) => ({
  ...first,
  port: i + 1,
}));

it("accepts the ordered backend projection without deciding whether grants are live", () => {
  const grants = [
    first,
    { ...first, port: 3306, database: true, source: "review-model" },
    { ...first, port: 5432, database: true, source: "full-access" },
    { ...first, port: 6379, database: true, source: "owner-panel" },
    { ...first, port: 27017, database: true },
    { ...first, port: 65535 },
  ];
  for (const list of [[], [first], grants, maxList])
    expect(parseLoopbackPortsResult(list)).toStrictEqual(list);
});

it("refuses holes, extra properties, duplicate or unordered ports and excess grants", () => {
  for (const list of [
    Array(1),
    Object.assign([first], { grant: true }),
    [first, first],
    [{ ...first, port: 2 }, first],
    [...maxList, { ...first, port: 65535 }],
  ])
    expect(() => parseLoopbackPortsResult(list)).toThrow(IsolatedRpcError);
});

it("checks closed entries, port range, database classification and canonical UTC dates", () => {
  for (const patch of [
    { port: 0 },
    { port: 65536 },
    { port: 1.5 },
    { port: "1" },
    { source: "automatic" },
    { database: true },
    { port: 5432 },
    { expiresAt: "invalid" },
    { expiresAt: "2001-02-29T00:00:00.000Z" },
    { expiresAt: "2000-01-01T00:00:00Z" },
    { expiresAt: "2000-01-01T00:00:00.000+00:00" },
    { orgId: "extra" },
  ])
    expect(() => parseLoopbackPortsResult([{ ...first, ...patch }])).toThrow(IsolatedRpcError);
});

const refusal = {
  kind: "access",
  code: "host_consent_missing",
  message: "Review host service consent.",
};

it("reconstructs SDK access errors with exactly the reported consent details", () => {
  for (const reason of ["disabled", "unreadable"]) {
    const error = decodeDeviceAccessError({ ...refusal, details: { reason } });
    expect(error).toBeInstanceOf(DeviceAccessError);
    expect(error).toMatchObject({
      code: refusal.code,
      message: refusal.message,
      details: { reason },
    });
    expect(error.cause).toBeUndefined();
  }
  for (const code of [refusal.code, "not_owner"]) {
    const error = decodeDeviceAccessError({ ...refusal, code });
    expect(error.code).toBe(code);
    expect(error.message).toBe(refusal.message);
    expect(error.details).toBeUndefined();
  }
});

it("refuses unrelated failures, raw exceptions, unsafe messages and untrusted details", () => {
  for (const value of [
    new DeviceAccessError("not_owner", "Denied"),
    { kind: "offline" },
    { kind: "ordinary", message: "Failed" },
    { ...refusal, code: "unknown" },
    { ...refusal, details: { reason: "unknown" } },
    { ...refusal, code: "not_owner", details: { reason: "disabled" } },
    { ...refusal, details: { reason: "disabled", prompt: "Allow?" } },
    { ...refusal, prompt: "Allow?" },
    { ...refusal, stack: "trace" },
    { ...refusal, cause: "internal" },
    { ...refusal, message: "Bearer test" },
    { ...refusal, message: "Failed\ntrace" },
  ])
    expect(() => decodeDeviceAccessError(value)).toThrow(IsolatedRpcError);
});
