import { describe, expect, it } from "vitest";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
  DeviceProtocolError,
  parseDeviceFrame,
  parseOperationResult,
} from "../src/device-protocol.js";
import { EXEC_MERGE_COUNT_MAX } from "../src/device-provider.js";
import { DIAL_IN_PROTOCOL_RE } from "../src/dial-in.js";

const scope = {
  operationId: "op",
  admitBeforeMs: 1000,
  deviceId: "d",
  rootConversationId: "r",
  profileRevision: 1,
  ceilingRevision: "c",
  profile: "approve-for-me",
  actor: { accountId: "a", conversationId: "r" },
  tag: "op",
  rules: { writeRoots: ["/work"], privateHosts: [], publicNetwork: "open" },
};
const consent = {
  epoch: "e1",
  revision: 0,
  outsideSandbox: "off",
  hostServices: "off",
  services: [],
};
/** The pinned keys' revision every protocol 8 hello carries. */
const keysRevision = { epoch: "e1", revision: 0 };
/** A request body (the envelope's `req` carries it with its id and deadline). */
const frame = (op: string, args: unknown) => ({ op, args });
describe("protocol 8 operations", () => {
  it("rejects a removed operation on the current protocol", () => {
    expect(() =>
      parseDeviceFrame(frame("attestRetired", { deviceId: "d", generation: "123" }), "req"),
    ).toThrow(DeviceProtocolError);
  });

  it("carries every typed operation failure, an invalid scope included", () => {
    for (const kind of [
      "denied",
      "unsupported",
      "unsettled",
      "unknown",
      "invalid",
      "gone",
      "fs_gone",
    ]) {
      const res = { ok: false, error: { kind, message: "m" } };
      expect(parseDeviceFrame(res, "res")).toEqual(res);
    }
    expect(parseDeviceFrame({ ok: true, result: null }, "res")).toEqual({ ok: true, result: null });
    for (const bad of [
      { ok: false, error: { kind: "bogus", message: "m" } },
      { ok: true, result: null, id: "r" },
      { type: "res", ok: true, result: null },
      { ok: "yes" },
    ])
      expect(() => parseDeviceFrame(bad, "res"), JSON.stringify(bad)).toThrow(DeviceProtocolError);
  });
  it("speaks protocol 8 and requires fresh user scopes", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(8);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/8");
    expect(DIAL_IN_PROTOCOL_RE.test(DEVICE_DIAL_IN_PROTOCOL)).toBe(true);
    for (const op of ["readFile", "writeFile", "stat", "list", "scan"]) {
      const args = {
        scope,
        path: "/work/file",
        ...(op === "readFile"
          ? { maxBytes: 10 }
          : op === "writeFile"
            ? { dataB64: "YQ==" }
            : op === "list"
              ? { limit: 10 }
              : op === "scan"
                ? { base: "/work" }
                : {}),
      };
      if (op === "scan") delete (args as { path?: string }).path;
      expect(parseDeviceFrame(frame(op, args), "req").op).toBe(op);
      expect(() => parseDeviceFrame(frame(op, { ...args, scope: undefined }), "req")).toThrow();
      expect(() => parseDeviceFrame(frame(op, { ...args, untrusted: true }), "req")).toThrow();
      // a protocol 6 scope (filesystem and network, no rules) is not a protocol 8 frame
      const { rules: _, ...bare } = scope;
      const legacy = {
        ...bare,
        filesystem: { kind: "scoped", projectRoot: "/work", writeRoots: ["/work"] },
        network: { kind: "none" },
      };
      expect(() => parseDeviceFrame(frame(op, { ...args, scope: legacy }), "req")).toThrow();
      // nor is a scope carrying both forms
      expect(() =>
        parseDeviceFrame(frame(op, { ...args, scope: { ...legacy, rules: scope.rules } }), "req"),
      ).toThrow();
    }
  });
  it("separates preparation, browse and background references", () => {
    const prep = {
      operationId: "p",
      deviceId: "d",
      purpose: "skills",
      writeRoots: ["/skills"],
      tag: "p",
    };
    const browse = {
      operationId: "b",
      deviceId: "d",
      accountId: "a",
      admitBeforeMs: 1000,
      ceilingRevision: "c",
      readRoots: ["/work"],
      tag: "b",
    };
    expect(
      parseDeviceFrame(frame("prepareStat", { scope: prep, path: "/skills/file" }), "req").op,
    ).toBe("prepareStat");
    expect(parseDeviceFrame(frame("browseScan", { scope: browse, base: "/work" }), "req").op).toBe(
      "browseScan",
    );
    expect(() =>
      parseDeviceFrame(frame("prepareStat", { scope: browse, path: "/skills/file" }), "req"),
    ).toThrow();
    expect(() =>
      parseDeviceFrame(
        frame("backgroundStop", {
          ref: { executionId: "e", operationId: "o", instanceId: "i", instanceGeneration: "g" },
          graceMs: -1,
        }),
        "req",
      ),
    ).toThrow();
  });
  it("carries the operation's rules in the exec scope and freezes validated scopes", () => {
    const rules = {
      writeRoots: ["/work", "/Users/ann/notes"],
      privateHosts: ["nas.local:5432"],
      publicNetwork: "open",
      outsideSandbox: true,
    };
    const req = parseDeviceFrame(
      frame("exec", {
        scope: { ...scope, rules },
        command: "true",
        timeoutMs: 100,
        maxOutputBytes: 100,
      }),
      "req",
    );
    expect(req.op).toBe("exec");
    expect(Object.isFrozen(req.args)).toBe(true);
    expect((req.args.scope as { rules: unknown }).rules).toEqual(rules);
  });
});
it("keeps absent runtime identity unprobed and refuses incomplete or mismatched evidence", () => {
  const hello = {
    roots: { workspace: "/work", skills: "/skills", tmp: "/tmp" },
    sessionIsolation: false,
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
    keysRevision,
  };
  expect(parseDeviceFrame(hello, "hello").instanceGeneration).toBe("g");
  const identity = {
    runtimeHash: "a".repeat(64),
    helperHash: "b".repeat(64),
    imageFingerprint: "c".repeat(64),
    instanceGeneration: "g",
  };
  expect(
    parseDeviceFrame({ ...hello, runtimeIdentity: identity }, "hello").runtimeIdentity,
  ).toEqual(identity);
  for (const bad of [
    { ...identity, helperHash: undefined },
    { ...identity, instanceGeneration: "other" },
    { ...identity, runtimeHash: "exists" },
  ])
    expect(() => parseDeviceFrame({ ...hello, runtimeIdentity: bad }, "hello")).toThrow();
});

const outputRef = { instanceId: "d", instanceGeneration: "g", operationId: "o", executionId: "e" };
it("accepts positional managed output and rejects unknown request authority", () => {
  expect(
    parseDeviceFrame(
      frame("backgroundReadOutput", { ref: outputRef, offset: 70000, maxBytes: 3072 }),
      "req",
    ).op,
  ).toBe("backgroundReadOutput");
  for (const extra of [{ path: "/tmp/output" }, { scope }, { grants: {} }, { actor: {} }])
    expect(() =>
      parseDeviceFrame(
        frame("backgroundReadOutput", { ref: outputRef, offset: 0, maxBytes: 1, ...extra }),
        "req",
      ),
    ).toThrow();
  for (const bad of [
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { maxBytes: 65537 },
    { maxBytes: 1.5 },
    { ref: { ...outputRef, path: "/tmp" } },
  ])
    expect(() =>
      parseDeviceFrame(
        frame("backgroundReadOutput", { ref: outputRef, offset: 0, maxBytes: 1, ...bad }),
        "req",
      ),
    ).toThrow();
});
it("validates exact canonical output range metadata against the request", () => {
  const request = { offset: 10, maxBytes: 1 };
  const good = { dataB64: "YQ==", offset: 10, nextOffset: 11, totalBytes: 11 };
  expect(parseOperationResult("backgroundReadOutput", good, request)).toEqual(good);
  for (const bad of [
    { dataB64: "YR==" },
    { dataB64: "YQ" },
    { offset: 9 },
    { nextOffset: 12 },
    { totalBytes: 10 },
    { extra: true },
    { dataB64: "", nextOffset: 10 },
  ])
    expect(() =>
      parseOperationResult("backgroundReadOutput", { ...good, ...bad }, request),
    ).toThrow();
  expect(
    parseOperationResult(
      "backgroundReadOutput",
      { dataB64: "", offset: 20, nextOffset: 20, totalBytes: 11 },
      { offset: 20, maxBytes: 1 },
    ),
  ).toEqual({ dataB64: "", offset: 20, nextOffset: 20, totalBytes: 11 });
  expect(parseOperationResult("backgroundReadOutput", { unavailable: "expired" }, request)).toEqual(
    { unavailable: "expired" },
  );
});

it("refuses the removed broad kills and any body that is not JSON data", () => {
  for (const op of ["killAll", "killTagged"])
    expect(() =>
      parseDeviceFrame(frame(op, op === "killAll" ? {} : { tags: ["old"] }), "req"),
    ).toThrow();
  expect(() => parseDeviceFrame(undefined, "req")).toThrow("not JSON data");
  expect(() => parseDeviceFrame({ op: "stat", args: {}, id: "r" }, "req")).toThrow("Unknown field");
  expect(() => parseDeviceFrame({}, "nope" as "req")).toThrow(DeviceProtocolError);
});
it("parses a copy: the caller's objects are neither frozen nor read twice", () => {
  const args = { reason: "deleted" };
  const parsed = parseDeviceFrame({ op: "stop", args }, "req");
  expect(Object.isFrozen(parsed.args)).toBe(true);
  expect(Object.isFrozen(args)).toBe(false);
});
it("canonical unbound hello remains unprobed and the consent is required", () => {
  const hello = {
    roots: { workspace: "/w", skills: "/s", tmp: "/t" },
    sessionIsolation: false,
    instanceGeneration: null,
    permissionSupport: {
      version: 2,
      boundary: "operation",
      restricted: null,
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: false,
      background: false,
      unavailableReason: "Awaiting instance binding",
    },
    consent,
    keysRevision,
  };
  expect(parseDeviceFrame(hello, "hello")).toMatchObject({
    instanceGeneration: null,
  });
  for (const claim of [
    { outsideSandbox: true },
    { background: true },
    {
      boundary: "instance",
      network: { openPublic: true, allowlist: false, perOperationHosts: false },
    },
  ])
    expect(() =>
      parseDeviceFrame(
        { ...hello, permissionSupport: { ...hello.permissionSupport, ...claim } },
        "hello",
      ),
    ).toThrow();
  // the program facts and the recent policy ops are not part of the body: the envelope carries
  // the facts, and the deployment changes no policy on the machine
  for (const extra of [
    { type: "hello" },
    { protocol: 5 },
    { programVersion: "fixture" },
    { os: "darwin" },
    { arch: "arm64" },
    { bootId: "b" },
    { programRunId: "r" },
    { transport: { maxFrameBytes: 69632 } },
    { recentOps: [] },
    { mode: "os" },
    { policy: { allowedDomains: [] } },
  ])
    expect(() => parseDeviceFrame({ ...hello, ...extra }, "hello")).toThrow("Unknown field");
  expect(() =>
    parseDeviceFrame(
      {
        ...hello,
        permissionSupport: {
          version: 1,
          restricted: null,
          fullAccess: false,
          background: false,
          unavailableReason: "x",
        },
      },
      "hello",
    ),
  ).toThrow(DeviceProtocolError);
  for (const extra of [
    { revision: -1 },
    { revision: 0.1 },
    { outsideSandbox: false },
    { services: [{ id: "x.y" }] },
    { unknown: true },
  ])
    expect(() =>
      parseDeviceFrame({ ...hello, consent: { ...hello.consent, ...extra } }, "hello"),
    ).toThrow(DeviceProtocolError);
  const { consent: _, ...withoutConsent } = hello;
  expect(() => parseDeviceFrame(withoutConsent, "hello")).toThrow(DeviceProtocolError);
});
describe("bindInstance (B4 post-commit binding)", () => {
  const request = {
    instanceId: "device-1",
    instanceGeneration: "1700000000001",
    bindingId: "6f1e0a52-8f5b-4d5e-9a1c-1f0e2d3c4b5a",
    expectedPreviousGeneration: "1700000000000",
  };
  const identity = {
    runtimeHash: "a".repeat(64),
    helperHash: "b".repeat(64),
    imageFingerprint: "c".repeat(64),
    instanceGeneration: request.instanceGeneration,
  };
  const answer = {
    instanceId: request.instanceId,
    instanceGeneration: request.instanceGeneration,
    bindingId: request.bindingId,
    runtimeIdentity: identity,
    permissionSupport: {
      version: 2,
      boundary: "operation",
      restricted: null,
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: true,
      background: true,
      unavailableReason: "restricted proof pending",
    },
  };
  it("accepts exactly the committed identifiers and refuses paths, manifests and policies", () => {
    const parsed = parseDeviceFrame(frame("bindInstance", request), "req");
    expect(parsed).toEqual({ op: "bindInstance", args: request });
    expect(
      parseDeviceFrame(
        frame("bindInstance", { ...request, expectedPreviousGeneration: null }),
        "req",
      ).op,
    ).toBe("bindInstance");
    for (const extra of [
      { manifestPath: "/tmp/m.json" },
      { policy: {} },
      { runtimeIdentity: identity },
      { scope },
    ])
      expect(() =>
        parseDeviceFrame(frame("bindInstance", { ...request, ...extra }), "req"),
      ).toThrow("Unknown field");
    for (const bad of [
      { instanceGeneration: "now" },
      { instanceGeneration: "17000000000000000" },
      { bindingId: "not-a-uuid" },
      { expectedPreviousGeneration: request.instanceGeneration },
      { expectedPreviousGeneration: "1800000000000" },
      { instanceId: "" },
    ])
      expect(() =>
        parseDeviceFrame(frame("bindInstance", { ...request, ...bad }), "req"),
      ).toThrow();
  });
  it("binds the answer to the exact request; a delayed or foreign answer is refused", () => {
    expect(parseOperationResult("bindInstance", answer, request)).toEqual(answer);
    expect(() => parseOperationResult("bindInstance", answer)).toThrow("exact request");
    for (const wrong of [
      { bindingId: "0f1e0a52-8f5b-4d5e-9a1c-1f0e2d3c4b5a" },
      { instanceGeneration: "1700000000000" },
      { instanceId: "device-2" },
      { runtimeIdentity: { ...identity, instanceGeneration: "1700000000000" } },
      { runtimeIdentity: { ...identity, helperHash: "B".repeat(64) } },
      { extra: true },
      { ownerCeiling: {} },
    ])
      expect(() =>
        parseOperationResult("bindInstance", { ...answer, ...wrong }, request),
      ).toThrow();
    const { runtimeIdentity: _, ...withoutIdentity } = answer;
    expect(() => parseOperationResult("bindInstance", withoutIdentity, request)).toThrow(
      "Expected an object",
    );
  });
});

describe("writeFile payload check", () => {
  const write = (dataB64: string) => () =>
    parseDeviceFrame(frame("writeFile", { scope, path: "/work/f", dataB64 }), "req");
  it("accepts a valid base64 payload larger than 5 MB", () => {
    const bytes = Buffer.alloc(6 * 1024 * 1024 + 1, 7);
    // repeated parses: the check must not depend on a regex engine's backtracking stack
    for (let i = 0; i < 3; i++) expect(write(bytes.toString("base64"))).not.toThrow();
  });
  it("accepts canonical padding and the empty payload", () => {
    for (const ok of ["", "YWJj", "YWI=", "YQ==", "YWJjZA==", "+/+/"])
      expect(write(ok)).not.toThrow();
  });
  it("refuses invalid characters, bad lengths and misplaced padding", () => {
    for (const bad of [
      "YWJ",
      "YWJjZ",
      "Y===",
      "====",
      "YW=j",
      "=YWJ",
      "YQ==YWJj",
      "YW J",
      "YW-j",
      "YW_j",
      "YWJj\n",
      `${"A".repeat(6 * 1024 * 1024)}*AAA`,
    ])
      expect(write(bad), JSON.stringify(bad.slice(0, 20))).toThrow(DeviceProtocolError);
  });
});

describe("settings and dropped paths", () => {
  it("a settings request carries only keepAwake and answers null", () => {
    for (const keepAwake of ["off", "while-busy", "connected"])
      expect(parseDeviceFrame(frame("settings", { keepAwake }), "req")).toEqual({
        op: "settings",
        args: { keepAwake },
      });
    for (const bad of [{ keepAwake: "always" }, { keepAwake: "off", extra: 1 }, {}])
      expect(() => parseDeviceFrame(frame("settings", bad), "req")).toThrow(DeviceProtocolError);
    expect(parseOperationResult("settings", null)).toBeNull();
    expect(() => parseOperationResult("settings", {})).toThrow(DeviceProtocolError);
  });

  it("an exec result carries dropped paths, their count and an incomplete check", () => {
    const base = { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    expect(
      parseOperationResult("exec", {
        ...base,
        dropped: ["/w/.git"],
        droppedCount: 3,
        conflicts: ["/w/a.txt"],
        conflictCount: 1,
        mergeError: "over the size limit; kept in /run/overlay",
      }),
    ).toMatchObject({
      dropped: ["/w/.git"],
      droppedCount: 3,
      conflicts: ["/w/a.txt"],
      conflictCount: 1,
      mergeError: "over the size limit; kept in /run/overlay",
    });
    // the empty list of macOS is no field at all
    expect(parseOperationResult("exec", { ...base, dropped: [] })).not.toHaveProperty("dropped");
  });

  it("one bad reported path never fails an exec result: it is dropped, the counts stay", () => {
    const base = { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    const parse = (extra: object) => parseOperationResult("exec", { ...base, ...extra });
    // a directory name with a backslash and a new `.git` below it
    expect(
      parse({ dropped: ["/w/a\\b/.git", "/w/c/.git"], droppedCount: 2, conflicts: ["rel"] }),
    ).toMatchObject({ exitCode: 0, dropped: ["/w/c/.git"], droppedCount: 2 });
    expect(parse({ dropped: ["relative", 7], droppedCount: 2 })).toEqual({
      ...base,
      droppedCount: 2,
    });
    expect(parse({ dropped: Array.from({ length: 21 }, (_, i) => `/w/${i}`) })).toMatchObject({
      dropped: Array.from({ length: 20 }, (_, i) => `/w/${i}`),
      droppedCount: 20,
    });
    // a count below the paths listed is raised to them; a malformed one is the list's length
    expect(parse({ dropped: ["/a", "/b"], droppedCount: 1 })).toMatchObject({ droppedCount: 2 });
    expect(parse({ conflicts: ["/a"], conflictCount: "x" })).toMatchObject({ conflictCount: 1 });
    expect(parse({ dropped: "nope" })).toEqual(base);
    // an empty merge error is none; a long one is clipped
    expect(parse({ mergeError: "" })).toEqual(base);
    expect(parse({ mergeError: "x".repeat(5000) })).toMatchObject({ mergeError: "x".repeat(4096) });
  });

  it("a background command's exited status and already-exited stop carry its merge report", () => {
    const merge = {
      dropped: ["/w/a\\b/.git", "/w/c/.git", 7],
      droppedCount: 4,
      conflicts: ["rel", "/w/x.txt"],
      conflictCount: "x",
      mergeError: "m".repeat(5000),
    };
    const kept = {
      dropped: ["/w/c/.git"],
      droppedCount: 4,
      conflicts: ["/w/x.txt"],
      conflictCount: 1,
      mergeError: "m".repeat(4096),
    };
    expect(
      parseOperationResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        timedOut: false,
        ...merge,
      }),
    ).toEqual({ state: "exited", exitCode: 0, timedOut: false, ...kept });
    // without a report the status is as before
    expect(
      parseOperationResult("backgroundStatus", { state: "exited", exitCode: 1, timedOut: false }),
    ).toEqual({ state: "exited", exitCode: 1, timedOut: false });
    // a running or lost status reports no merge
    expect(
      parseOperationResult("backgroundStatus", { state: "running", dropped: ["/w/.git"] }),
    ).toEqual({ state: "running" });
    expect(
      parseOperationResult("backgroundStop", {
        outcome: "already-exited",
        exitCode: null,
        timedOut: true,
        ...merge,
      }),
    ).toEqual({ outcome: "already-exited", exitCode: null, timedOut: true, ...kept });
    // a killed command's writes are merged too: its stop carries the report
    expect(parseOperationResult("backgroundStop", { outcome: "stopped", ...merge })).toEqual({
      outcome: "stopped",
      ...kept,
    });
    // no other outcome reports a merge
    expect(
      parseOperationResult("backgroundStop", { outcome: "cancel-pending", mergeError: "x" }),
    ).toEqual({ outcome: "cancel-pending" });
    // a count past the bound is clipped to it (never a provider's 2^53)
    expect(
      parseOperationResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        timedOut: false,
        droppedCount: 2 ** 53 - 1,
      }),
    ).toEqual({
      state: "exited",
      exitCode: 0,
      timedOut: false,
      droppedCount: EXEC_MERGE_COUNT_MAX,
    });
    // any other field is still refused
    expect(() =>
      parseOperationResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        timedOut: false,
        merged: [],
      }),
    ).toThrow(DeviceProtocolError);
  });
});
