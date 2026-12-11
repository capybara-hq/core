import { describe, expect, it } from "vitest";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SERVICE_OPS,
  DeviceProtocolError,
  isDeviceServiceOp,
  parseDeviceFrame,
  parseOpResult,
} from "../src/device-protocol.js";
import { DIAL_IN_PROTOCOL_RE } from "../src/dial-in.js";

const rules = { writeRoots: ["/work"], privateHosts: ["nas.local"], publicNetwork: "open" };
const tag = "0b7c3f9e-4a1d-4c2e-9f00-1234567890ab";
const exec = {
  command: "ls",
  timeoutMs: 1000,
  maxOutputBytes: 100,
  tag,
  actor: { accountId: "a", conversationId: "c" },
  rules,
};
/** A request body (the envelope's `req` carries it with its id and deadline). */
const frame = (op: string, args: unknown) => ({ op, args });
const parse = (op: string, args: unknown) => parseDeviceFrame(frame(op, args), "req");

describe("protocol 8 operations", () => {
  it("speaks protocol 8", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(8);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/8");
    expect(DIAL_IN_PROTOCOL_RE.test(DEVICE_DIAL_IN_PROTOCOL)).toBe(true);
  });

  it("has no scoped operations, no broad kill and no instance binding", () => {
    for (const op of [
      "prepareReadFile",
      "prepareWriteFile",
      "prepareStat",
      "browseStat",
      "browseList",
      "browseScan",
      "backgroundReadOutput",
      "backgroundStop",
      "revokeOperation",
      "bindInstance",
      "killTagged",
      "killAll",
      "stop",
      "policy",
      "policyStatus",
    ])
      expect(() => parse(op, {}), op).toThrow(DeviceProtocolError);
  });

  it("carries the rules on every work operation and refuses a work operation without them", () => {
    const work: [string, Record<string, unknown>][] = [
      ["exec", exec],
      ["backgroundStart", exec],
      ["readFile", { path: "/work/a", maxBytes: 10, rules }],
      ["writeFile", { path: "/work/a", dataB64: "YQ==", rules }],
      ["stat", { path: "/work/a", rules }],
    ];
    for (const [op, args] of work) {
      const parsed = parse(op, args);
      expect(parsed.args.rules, op).toEqual(rules);
      expect(Object.isFrozen(parsed.args.rules), op).toBe(true);
      const { rules: _, ...bare } = args;
      expect(() => parse(op, bare), op).toThrow(/rules/);
      expect(() => parse(op, { ...args, scope: {} }), op).toThrow(DeviceProtocolError);
    }
  });

  it("refuses the rules of a device without an owner on the owner wire", () => {
    const ownerless = [
      [{ ...rules, writeRoots: "instance" }, /never the instance/],
      [{ ...rules, publicNetwork: { allowlist: ["registry.npmjs.org"] } }, /network open/],
    ] as const;
    for (const [bad, message] of ownerless)
      for (const [op, args] of [
        ["exec", exec],
        ["backgroundStart", exec],
        ["writeFile", { path: "/work/a", dataB64: "", rules }],
      ] as const)
        expect(() => parse(op, { ...args, rules: bad }), `${op} ${JSON.stringify(bad)}`).toThrow(
          message,
        );
  });

  it("validates the exec request like the provider contract", () => {
    for (const bad of [
      { ...exec, tag: "Not A Tag" },
      { ...exec, command: "" },
      { ...exec, timeoutMs: 0 },
      { ...exec, maxOutputBytes: 1.5 },
      { ...exec, cwd: "work" },
      { ...exec, env: { A: 1 } },
      { ...exec, background: true },
      { ...exec, actor: { accountId: "a" } },
    ])
      expect(() => parse("exec", bad), JSON.stringify(bad)).toThrow(DeviceProtocolError);
  });

  it("parses the background trio and kill by tag", () => {
    expect(parse("backgroundStatus", { tag }).args).toEqual({ tag });
    expect(parse("backgroundTail", { tag, fromByte: 0, maxBytes: 65536 }).args).toEqual({
      tag,
      fromByte: 0,
      maxBytes: 65536,
    });
    expect(parse("kill", { tags: [tag, "b"] }).args).toEqual({ tags: [tag, "b"] });
    expect(parse("kill", { tags: [] }).args).toEqual({ tags: [] });
    for (const [op, args] of [
      ["backgroundStatus", {}],
      ["backgroundStatus", { tag: "A" }],
      ["backgroundStatus", { tag, rules }],
      ["backgroundTail", { tag, fromByte: -1, maxBytes: 10 }],
      ["backgroundTail", { tag, fromByte: 0, maxBytes: 65537 }],
      // a window must fit one UTF-8 character
      ["backgroundTail", { tag, fromByte: 0, maxBytes: 3 }],
      ["backgroundTail", { tag, fromByte: 0.5, maxBytes: 10 }],
      ["kill", { tags: ["a b"] }],
      ["kill", { tags: "a" }],
      ["kill", {}],
    ] as const)
      expect(() => parse(op, args), `${op} ${JSON.stringify(args)}`).toThrow(DeviceProtocolError);
  });

  it("parses the lifecycle operations", () => {
    const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 600 };
    expect(parse("create", { limits, rules }).args).toEqual({ limits, rules });
    expect(parse("resume", { rules }).args).toEqual({ rules });
    for (const op of ["suspend", "destroy"]) expect(parse(op, {}).args, op).toEqual({});
    for (const [op, args] of [
      ["create", { rules }],
      // the instance's network baseline is required, and an owner device's
      ["create", { limits }],
      ["resume", {}],
      ["resume", { rules: { ...rules, publicNetwork: { allowlist: ["example.com"] } } }],
      ["create", { limits: { ...limits, network: { kind: "open-public", hosts: [] } } }],
      ["create", { limits: { ...limits, maxCommandSeconds: "x" } }],
      ["resume", { reason: "x" }],
      ["destroy", { reason: "deleted" }],
    ] as const)
      expect(() => parse(op, args), `${op} ${JSON.stringify(args)}`).toThrow(DeviceProtocolError);
  });

  it("parses the results of the new operations", () => {
    const ok = { exitCode: 0, timedOut: false, stdout: "", stderr: "", truncated: false };
    expect(parseOpResult("exec", { ...ok, writeRefused: { path: "/etc/x" } })).toEqual({
      ...ok,
      writeRefused: { path: "/etc/x" },
    });
    const asks = Array.from({ length: 25 }, (_, i) => `10.0.0.${i + 1}`);
    expect(() => parseOpResult("exec", { ...ok, network: { asks, privateAccess: [] } })).toThrow(
      DeviceProtocolError,
    );
    expect(parseOpResult("backgroundStart", { startedAt: "2026-12-11T10:00:00.000Z" })).toEqual({
      startedAt: "2026-12-11T10:00:00.000Z",
    });
    expect(() => parseOpResult("backgroundStart", { startedAt: "yesterday" })).toThrow(
      DeviceProtocolError,
    );
    expect(parseOpResult("backgroundStatus", { state: "running" })).toEqual({ state: "running" });
    expect(parseOpResult("backgroundStatus", { state: "unknown" })).toEqual({ state: "unknown" });
    expect(
      parseOpResult("backgroundStatus", {
        state: "exited",
        exitCode: null,
        network: { asks: ["nas.local"], privateAccess: [] },
      }),
    ).toEqual({
      state: "exited",
      exitCode: null,
      network: { asks: ["nas.local"], privateAccess: [] },
    });
    for (const bad of [
      { state: "lost" },
      { state: "exited", exitCode: "1" },
      { state: "running", x: 1 },
    ])
      expect(() => parseOpResult("backgroundStatus", bad), JSON.stringify(bad)).toThrow(
        DeviceProtocolError,
      );
    const tail = { stdout: "a", stderr: "", nextByte: 1, truncated: false };
    expect(parseOpResult("backgroundTail", tail)).toEqual(tail);
    expect(() => parseOpResult("backgroundTail", { ...tail, nextByte: -1 })).toThrow(
      DeviceProtocolError,
    );
    expect(parseOpResult("kill", { killed: [tag] })).toEqual({ killed: [tag] });
    expect(() => parseOpResult("kill", { killed: ["A"] })).toThrow(DeviceProtocolError);
    expect(parseOpResult("resume", { state: "gone" })).toEqual({ state: "gone" });
    expect(() => parseOpResult("resume", { state: "paused" })).toThrow(DeviceProtocolError);
    expect(parseOpResult("readFile", { dataB64: "YQ==", truncated: false })).toEqual({
      dataB64: "YQ==",
      truncated: false,
    });
    expect(parseOpResult("stat", { size: 0, isDir: true })).toEqual({ size: 0, isDir: true });
    for (const [op, bad] of [
      ["readFile", { dataB64: "YQ==", truncated: false, extra: 1 }],
      ["readFile", { dataB64: "not base64!", truncated: false }],
      ["stat", { size: 1, isDir: false, mode: 644 }],
      ["stat", { size: -1, isDir: false }],
      ["stat", { size: 1.5, isDir: false }],
      ["create", { roots: { workspace: "/w", skills: "/s", tmp: "/t" }, extra: 1 }],
    ] as const)
      expect(() => parseOpResult(op, bad), `${op} ${JSON.stringify(bad)}`).toThrow(
        DeviceProtocolError,
      );
    for (const op of ["writeFile", "suspend", "destroy"] as const) {
      expect(parseOpResult(op, null)).toBeNull();
      expect(() => parseOpResult(op, {}), op).toThrow(DeviceProtocolError);
    }
  });

  it("names the service operations, which keep their own flat body", () => {
    expect([...DEVICE_SERVICE_OPS]).toEqual([
      "service.ensure",
      "service.consent",
      "service.stop",
      "service.status",
      "service.request",
      "service.event.ack",
    ]);
    expect(isDeviceServiceOp({ op: "service.ensure", spec: {} })).toBe(true);
    expect(isDeviceServiceOp({ op: "service.unknown" })).toBe(false);
    expect(isDeviceServiceOp({ op: "exec", args: {} })).toBe(false);
    expect(isDeviceServiceOp(null)).toBe(false);
    // the device operation parser never takes a service body
    expect(() => parseDeviceFrame({ op: "service.stop", name: "x.y" }, "req")).toThrow(
      DeviceProtocolError,
    );
  });

  it("carries every typed operation failure", () => {
    for (const kind of ["denied", "unsettled", "unknown", "invalid", "gone", "fs_gone", "policy"]) {
      const res = { ok: false, error: { kind, message: "m" } };
      expect(parseDeviceFrame(res, "res")).toEqual(res);
    }
    expect(parseDeviceFrame({ ok: true, result: null }, "res")).toEqual({ ok: true, result: null });
    for (const bad of [
      { ok: false, error: { kind: "bogus", message: "m" } },
      { ok: false, error: { kind: "unsupported", message: "m" } },
      { ok: true, result: null, id: "r" },
      { type: "res", ok: true, result: null },
      { ok: "yes" },
    ])
      expect(() => parseDeviceFrame(bad, "res"), JSON.stringify(bad)).toThrow(DeviceProtocolError);
  });
});

describe("writeFile payload check", () => {
  const write = (dataB64: string) => () =>
    parseDeviceFrame(frame("writeFile", { rules, path: "/work/f", dataB64 }), "req");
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
