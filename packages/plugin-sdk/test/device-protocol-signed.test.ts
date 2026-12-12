import { describe, expect, it } from "vitest";
import { createFakePasskey } from "../../testing/src/fake-authenticator.js";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
  DeviceProtocolError,
  parseDeviceFrame,
  parseOperationResult,
} from "../src/device-protocol.js";
import {
  machineConsentSubject,
  OPERATION_RULES_MAX_APPROVALS,
  operationRulesApprovalsFit,
  parseOperationRules,
  type SignedStatement,
} from "../src/index.js";

/*
 * Device protocol 8 (signed approvals): the hello's pinned keys, the `keys` and
 * `signature.refused` events, the `signed` operation and approvals in the operation's rules.
 */

const consent = {
  epoch: "e1",
  revision: 4,
  outsideSandbox: "off",
  hostServices: "never",
  services: [],
};
const hello = {
  roots: { workspace: "/w", skills: "/s", tmp: "/t" },
  sessionIsolation: true,
  permissionSupport: {
    version: 2,
    boundary: "operation",
    restricted: null,
    network: { openPublic: false, allowlist: false, perOperationHosts: false },
    outsideSandbox: false,
    background: false,
  },
  consent,
  instanceGeneration: "g",
  keysRevision: { epoch: "1800000000000", revision: 2 },
};
const keys = [{ keyId: "k-1", fingerprint: "0a1b-2c3d-4e5f-6a7b" }];
const origin = "https://capy.example.com";
const now = 1_800_000_000_000;
const statement = (over: Partial<SignedStatement> = {}): SignedStatement => ({
  v: 1,
  origin,
  orgId: "org-1",
  deviceId: "dev-1",
  keysEpoch: "epoch-1",
  kind: "machine-consent",
  subject: machineConsentSubject({ switch: "outside-sandbox" }),
  lifetime: "device",
  issuedAt: now,
  expiresAt: now + 900_000,
  nonce: "AAAAAAAAAAAAAAAAAAAAAA",
  ...over,
});

describe("device protocol 8", () => {
  it("is protocol 8", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(8);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/8");
  });

  it("hello with keys parses; unknown key field refused", () => {
    const h = parseDeviceFrame({ ...hello, keys }, "hello");
    expect(h.keys).toEqual(keys);
    expect(h.keysRevision).toEqual({ epoch: "1800000000000", revision: 2 });
    expect(parseDeviceFrame(hello, "hello").keys).toBeUndefined();
    for (const bad of [
      { ...hello, keys: [{ ...keys[0], clientName: "x" }] },
      { ...hello, keys: [{ keyId: "k-1" }] },
      { ...hello, keys: [{ keyId: "k-1", fingerprint: "zz" }] },
      { ...hello, keysRevision: undefined },
      { ...hello, keysRevision: { epoch: "e", revision: 1, extra: 1 } },
      { ...hello, keysRevision: { epoch: "e", revision: -1 } },
    ])
      expect(() => parseDeviceFrame(bad, "hello"), JSON.stringify(bad)).toThrow(
        DeviceProtocolError,
      );
  });

  it("keys and signature.refused events parse strictly", () => {
    const k = { type: "keys", keys, keysRevision: { epoch: "e", revision: 3 } };
    expect(parseDeviceFrame(k, "event")).toEqual(k);
    const r = {
      type: "signature.refused",
      kind: "directory",
      reason: "expired",
      digest: "A".repeat(43),
    };
    expect(parseDeviceFrame(r, "event")).toEqual(r);
    const missing = { type: "signature.refused", kind: "directory", reason: "missing" };
    expect(parseDeviceFrame(missing, "event")).toEqual(missing);
    for (const bad of [
      { ...k, extra: 1 },
      { ...r, reason: "stale" },
      { ...r, kind: "everything" },
      { ...r, digest: "short" },
    ])
      expect(() => parseDeviceFrame(bad, "event"), JSON.stringify(bad)).toThrow(
        DeviceProtocolError,
      );
  });

  it("signed op and its result parse strictly", async () => {
    const auth = await createFakePasskey({ rpId: "capy.example.com", origin });
    const approval = await auth.sign(statement());
    const record = parseDeviceFrame({ op: "signed", args: { type: "record", approval } }, "req");
    expect(record.args).toEqual({ type: "record", approval });
    const revocations = { type: "revocations", digests: ["A".repeat(43)] };
    expect(parseDeviceFrame({ op: "signed", args: revocations }, "req").args).toEqual(revocations);
    // a call approval is never recorded
    const call = await auth.sign(
      statement({ kind: "outside-sandbox", lifetime: "call", subject: `sha256:${"a".repeat(64)}` }),
    );
    const deferred = await auth.sign(
      statement({
        kind: "host-service",
        service: "demo.worker",
        lifetime: "call",
        subject: `sha256:${"a".repeat(64)}`,
      }),
    );
    const bundled = { ...deferred, rememberOnly: true };
    expect(
      parseOperationRules({
        writeRoots: [],
        privateHosts: [],
        publicNetwork: "open",
        approvals: [call, bundled],
      }).approvals,
    ).toEqual([call, bundled]);
    const remember = { type: "remember", approval: deferred };
    expect(parseDeviceFrame({ op: "signed", args: remember }, "req").args).toEqual(remember);
    for (const args of [
      { type: "remember", approval: bundled },
      { type: "remember", approval },
      { ...remember, extra: 1 },
      { type: "record", approval: call },
      { type: "record", approval, extra: 1 },
      { type: "record", approval: { ...approval, extra: 1 } },
      { type: "revocations", digests: ["not a digest"] },
      { type: "revoke", digests: [] },
    ])
      expect(() => parseDeviceFrame({ op: "signed", args }, "req"), JSON.stringify(args)).toThrow(
        DeviceProtocolError,
      );
    expect(parseOperationResult("signed", { applied: false, reason: "full" })).toEqual({
      applied: false,
      reason: "full",
    });
    expect(parseOperationResult("signed", { applied: true })).toEqual({ applied: true });
    expect(parseOperationResult("signed", { applied: false, reason: "revoked" })).toEqual({
      applied: false,
      reason: "revoked",
    });
    for (const bad of [
      { applied: true, reason: "revoked" },
      { applied: false },
      { applied: false, reason: "stale" },
      null,
    ])
      expect(() => parseOperationResult("signed", bad), JSON.stringify(bad)).toThrow(
        DeviceProtocolError,
      );
  });

  it("operation rules carry at most 32 approvals that fit the frame", async () => {
    const auth = await createFakePasskey({ rpId: "capy.example.com", origin });
    const approval = await auth.sign(
      statement({ kind: "private-host", subject: "nas.local", expiresAt: now + 10 ** 10 }),
    );
    const rules = { writeRoots: ["/w"], privateHosts: ["nas.local"], publicNetwork: "open" };
    const parsed = parseOperationRules({ ...rules, approvals: [approval] });
    expect(parsed.approvals).toEqual([approval]);
    expect(() =>
      parseOperationRules({
        ...rules,
        approvals: Array.from({ length: OPERATION_RULES_MAX_APPROVALS + 1 }, () => approval),
      }),
    ).toThrow(TypeError);
    expect(() => parseOperationRules({ ...rules, approvals: [{ ...approval, keyId: 1 }] })).toThrow(
      TypeError,
    );
    expect(operationRulesApprovalsFit(parsed, 1_048_576)).toBe(true);
    expect(operationRulesApprovalsFit(parsed, 1024)).toBe(false);
    expect(operationRulesApprovalsFit(parseOperationRules(rules), 1024)).toBe(true);
  });
});
