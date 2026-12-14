import { describe, expect, it } from "vitest";
import {
  deadlineBudgetMs,
  parseDeadline,
  parseHostServiceStop,
  parseRefreshAck,
  parseTreeStop,
} from "../src/device-controls.js";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SERVICE_OPS,
  DeviceProtocolError,
  isDeviceServiceOp,
  parseDeviceFrame,
  parseDeviceServiceRules,
  parseOpResult,
} from "../src/device-protocol.js";
import { EXEC_MERGE_COUNT_MAX } from "../src/device-provider.js";
import { DIAL_IN_PROTOCOL_RE } from "../src/dial-in.js";

const rules = { writeRoots: ["/work"], privateHosts: ["nas.local"], publicNetwork: "open" };
const tag = "019abcde-3456-7c2e-9f00-1234567890ab";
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

describe("protocol 9 operations", () => {
  it("speaks protocol 9", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(9);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/9");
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

  it("rejects the signed operation, its result and approval fields on every work call", () => {
    expect(() => parse("signed", { revoke: [] })).toThrow(/Unknown operation/);
    expect(() => parseOpResult("signed" as "exec", { applied: true })).toThrow(/Unknown operation/);
    for (const approvals of [[], [{}]]) {
      const obsolete = { ...rules, approvals };
      for (const op of ["exec", "backgroundStart"])
        expect(() => parse(op, { ...exec, rules: obsolete })).toThrow(/approvals/);
    }
  });

  it("refuses outside execution and approvals on files and baselines", () => {
    const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 600 };
    for (const readRules of [
      (rules: unknown) => parse("readFile", { path: "/work/a", maxBytes: 10, rules }).args.rules,
      (rules: unknown) => parse("writeFile", { path: "/work/a", dataB64: "", rules }).args.rules,
      (rules: unknown) => parse("stat", { path: "/work/a", rules }).args.rules,
      (rules: unknown) => parse("create", { limits, rules }).args.rules,
      (rules: unknown) => parse("resume", { rules }).args.rules,
      parseDeviceServiceRules,
    ]) {
      expect(readRules(rules)).toEqual(rules);
      for (const extra of [
        { outsideSandbox: true },
        { approvals: [] },
        { approvals: [{}] },
        { writeRoots: "instance" },
        { publicNetwork: { allowlist: [] } },
      ])
        expect(() => readRules({ ...rules, ...extra })).toThrow(DeviceProtocolError);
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

  it("requires UUIDv7 for new commands but keeps control labels intact", () => {
    for (const label of ["op", "0b7c3f9e-4a1d-4c2e-9f00-1234567890ab"]) {
      for (const op of ["exec", "backgroundStart"])
        expect(() => parse(op, { ...exec, tag: label })).toThrow(DeviceProtocolError);
      expect(parse("backgroundStatus", { tag: label }).args.tag).toBe(label);
      expect(parse("backgroundTail", { tag: label, fromByte: 0, maxBytes: 8 }).args.tag).toBe(
        label,
      );
      expect(parse("kill", { tags: [label] }).args.tags).toEqual([label]);
    }
    expect(parseOpResult("backgroundStatus", { state: "too_old" })).toEqual({ state: "too_old" });
    expect(() => parseOpResult("backgroundStatus", { state: "too_old", exitCode: 0 })).toThrow(
      DeviceProtocolError,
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

  it("accepts managed output and retention fields only on background starts", () => {
    const background = {
      taskId: "bt_abcd23",
      outputPath: "/work/tasks/out",
      retainUntilMs: 1_800_000_000_000,
    };
    const args = { ...exec, rules: { ...rules, outsideSandbox: true } };
    expect(parse("backgroundStart", args).args).toEqual(args);
    const parsed = parse("backgroundStart", { ...args, background }).args;
    expect(parsed.background).toEqual(background);
    expect(Object.isFrozen(parsed.background)).toBe(true);
    expect(() => parse("exec", { ...args, background })).toThrow(DeviceProtocolError);
    for (const bad of [
      null,
      { ...background, extra: true },
      { ...background, taskId: "" },
      { ...background, taskId: "../../x" },
      { ...background, taskId: "bt_abcdefg" },
      { ...background, taskId: "bt_000000" },
      { ...background, taskId: "x".repeat(129) },
      { ...background, outputPath: "relative" },
      { ...background, retainUntilMs: -1 },
      { ...background, retainUntilMs: 2 ** 53 },
    ])
      expect(() => parse("backgroundStart", { ...args, background: bad })).toThrow(
        DeviceProtocolError,
      );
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

  it("requires bounded live kills and durable stop acknowledgements", () => {
    const tags = Array.from({ length: 1000 }, (_, i) => String(i));
    const tooMany = [...tags, "more"];
    expect(parse("kill", { tags }).args).toEqual({ tags });
    expect(() => parse("kill", { tags: tooMany })).toThrow(DeviceProtocolError);
    for (const reply of [
      { killed: tags, stopped: tags },
      { killed: [tag], stopped: [tag, "unseen"] },
      { killed: [], stopped: [tag, "unseen"] },
      { killed: [], stopped: [] },
    ])
      expect(parseOpResult("kill", reply)).toEqual(reply);
    for (const bad of [
      { killed: [tag] },
      { stopped: [tag] },
      { killed: ["A"], stopped: [] },
      { killed: [], stopped: ["a b"] },
      { killed: tooMany, stopped: [] },
      { killed: [], stopped: tooMany },
      { killed: [], stopped: [], extra: true },
    ])
      expect(() => parseOpResult("kill", bad)).toThrow(DeviceProtocolError);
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
      "service.stop",
      "service.stopHost",
      "service.status",
      "service.request",
      "service.event.ack",
      "service.network",
    ]);
    expect(isDeviceServiceOp({ op: "service.ensure", spec: {} })).toBe(true);
    expect(isDeviceServiceOp({ op: "service.network" })).toBe(true);
    expect(isDeviceServiceOp({ op: "service.consent" })).toBe(false);
    expect(isDeviceServiceOp({ op: "service.unknown" })).toBe(false);
    expect(isDeviceServiceOp({ op: "exec", args: {} })).toBe(false);
    expect(isDeviceServiceOp(null)).toBe(false);
    // the device operation parser never takes a service body
    expect(() => parseDeviceFrame({ op: "service.stop", name: "x.y" }, "req")).toThrow(
      DeviceProtocolError,
    );
  });

  it("rejects removed result operations and malformed requests", () => {
    expect(() => parseOpResult("policy" as "exec", null)).toThrow(DeviceProtocolError);
    expect(() => parseDeviceFrame(undefined, "req")).toThrow("not JSON data");
    expect(() => parseDeviceFrame({ op: "stat", args: {}, id: "r" }, "req")).toThrow(
      "Unknown field",
    );
    expect(() => parseDeviceFrame({}, "nope" as "req")).toThrow(DeviceProtocolError);
  });

  it("carries every typed operation failure", () => {
    for (const kind of ["denied", "unsettled", "unknown", "invalid", "gone", "fs_gone", "policy"]) {
      const res = { ok: false, error: { kind, message: "m" } };
      expect(parseDeviceFrame(res, "res")).toEqual(res);
    }
    expect(parseDeviceFrame({ ok: true, result: null }, "res")).toEqual({ ok: true, result: null });
    for (const bad of [
      { ok: true },
      { ok: false, error: { kind: ["denied"], message: "m" } },
      { ok: false, error: { kind: "project_refused", refusal: ["denied"], message: "m" } },
      { ok: false, error: { kind: "bogus", message: "m" } },
      { ok: false, error: { kind: "unsupported", message: "m" } },
      { ok: true, result: null, id: "r" },
      { type: "res", ok: true, result: null },
      { ok: "yes" },
    ])
      expect(() => parseDeviceFrame(bad, "res"), JSON.stringify(bad)).toThrow(DeviceProtocolError);
  });
});

describe("binding controls", () => {
  const deadline = {
    lineageId: "lineage",
    revision: 2,
    expiresAt: 1800000000000,
    remainingMs: 5000,
  };
  const tree = { service: "local-agents.agents", placementId: "p", treeId: "t" };

  it("carries a deadline beside the rules and never as a plugin field", () => {
    for (const op of ["exec", "backgroundStart"]) {
      const parsed = parse(op, { ...exec, deadline });
      expect(parsed.args.deadline).toEqual(deadline);
      expect(Object.isFrozen(parsed.args.deadline)).toBe(true);
      expect(() => parse(op, { ...exec, rules: { ...rules, deadline } })).toThrow(
        DeviceProtocolError,
      );
      expect(() => parse(op, { ...exec, transportBoundMs: 1 })).toThrow(DeviceProtocolError);
      expect(() => parse(op, { ...exec, deadline: { ...deadline, revision: 0 } })).toThrow(
        DeviceProtocolError,
      );
    }
    expect(() => parse("stat", { path: "/w/file", rules, deadline })).toThrow(DeviceProtocolError);
  });

  it("bounds revisions, identifiers and expiry", () => {
    expect(
      parseDeadline({ ...deadline, revision: 2 ** 31 - 1, remainingMs: 2592000000 }),
    ).toMatchObject({ revision: 2 ** 31 - 1 });
    for (const bad of [
      { lineageId: "" },
      { lineageId: "x".repeat(129) },
      { lineageId: "a/b" },
      { revision: 0 },
      { revision: 1.2 },
      { revision: 2 ** 31 },
      { expiresAt: -1 },
      { expiresAt: 2 ** 53 },
      { remainingMs: 0 },
      { remainingMs: 0.2 },
      { remainingMs: 2592000001 },
      { expiresAt: 100 },
      { extra: true },
    ])
      expect(() => parseDeadline({ ...deadline, ...bad })).toThrow(TypeError);
  });

  it("uses the earlier wall or monotonic budget and refuses missing or exhausted bounds", () => {
    const now = deadline.expiresAt - 10000;
    expect(deadlineBudgetMs(deadline, 300, now)).toBe(4700);
    expect(deadlineBudgetMs(deadline, 300, deadline.expiresAt - 50)).toBe(50);
    for (const bound of [undefined, 0, -1, 1.25, 5000, 5001, NaN])
      expect(() => deadlineBudgetMs(deadline, bound, now)).toThrow(TypeError);
    expect(() => deadlineBudgetMs(deadline, 1, deadline.expiresAt)).toThrow(TypeError);
    expect(() => deadlineBudgetMs(deadline, 1, NaN)).toThrow(TypeError);
  });

  it("refreshes exactly the issued command or tree at the installed binding revision", () => {
    for (const work of [{ tag }, tree]) {
      const refresh = { work, deadline };
      const ack = { work, lineageId: deadline.lineageId, revision: deadline.revision };
      expect(parse("refreshDeadline", refresh).args).toEqual(refresh);
      expect(parseOpResult("refreshDeadline", ack)).toEqual(ack);
      expect(parseRefreshAck(ack, refresh)).toEqual(ack);
      for (const bad of [
        { work: { ...tree, treeId: "other" } },
        { work: { tag: `${tag.slice(0, -1)}f` } },
        { lineageId: "other" },
        { revision: 1 },
        { revision: 3 },
      ]) {
        expect(() => parseRefreshAck({ ...ack, ...bad }, refresh)).toThrow(/match/);
      }
      for (const bad of [
        { revision: 0 },
        { work: { ...tree, tag } },
        { deadline },
        { lineageId: undefined },
      ])
        expect(() => parseOpResult("refreshDeadline", { ...ack, ...bad })).toThrow(
          DeviceProtocolError,
        );
    }
    for (const work of [
      { tag: "label" },
      { ...tree, tag },
      { ...tree, placementId: "" },
      { ...tree, service: "agents" },
      { ...tree, treeId: "t/x" },
    ])
      expect(() => parse("refreshDeadline", { work, deadline })).toThrow(DeviceProtocolError);
  });

  it("binds host retirement to the original machine, service and placement", () => {
    const stop = {
      service: tree.service,
      placementId: tree.placementId,
      machineId: "80000000-0000-4000-8000-000000000001",
    };
    expect(isDeviceServiceOp({ op: "service.stopHost", ...stop })).toBe(true);
    expect(parseHostServiceStop(stop, stop)).toEqual(stop);
    for (const bad of [
      { service: "other.service" },
      { placementId: "other" },
      { machineId: "80000000-0000-4000-8000-000000000002" },
    ])
      expect(() => parseHostServiceStop({ ...stop, ...bad }, stop)).toThrow(/match/);
    for (const bad of [
      { service: "bare" },
      { placementId: "" },
      { machineId: "machine" },
      { machineId: undefined },
      { generation: 1 },
      { host: true },
      { name: tree.service },
    ])
      expect(() => parseHostServiceStop({ ...stop, ...bad })).toThrow();
  });

  it("requires an exact stop echo, never a service-level acknowledgement", () => {
    expect(parse("stopTree", tree).args).toEqual(tree);
    expect(parseOpResult("stopTree", tree)).toEqual(tree);
    expect(parseTreeStop(tree, tree)).toEqual(tree);
    for (const bad of [{ treeId: "other" }, { placementId: "other" }, { service: "other.service" }])
      expect(() => parseTreeStop({ ...tree, ...bad }, tree)).toThrow(/match/);
    for (const args of [
      { service: tree.service },
      { ...tree, tag },
      { ...tree, deadline },
      { ...tree, placementId: 3 },
    ]) {
      expect(() => parse("stopTree", args)).toThrow(DeviceProtocolError);
      expect(() => parseOpResult("stopTree", args)).toThrow(DeviceProtocolError);
    }
  });

  it("can lower either ceiling or both, and requires a full state acknowledgement", () => {
    const version = { epoch: "enrollment", revision: 2 };
    const reduction = { ...version, hostServices: false };
    for (const patch of [
      { hostServices: false },
      { outsideSandbox: false },
      { outsideSandbox: false, hostServices: false },
    ]) {
      const command = { ...version, ...patch };
      expect(parse("lowerCeiling", command).args).toEqual(command);
    }
    const report = { ...reduction, outsideSandbox: true };
    expect(parseOpResult("lowerCeiling", report)).toEqual(report);
    expect(() => parseOpResult("lowerCeiling", reduction)).toThrow(DeviceProtocolError);
    for (const bad of [
      version,
      report,
      { ...version, hostServices: true },
      { ...reduction, revision: 0 },
      { ...reduction, epoch: "" },
      { ...reduction, services: [] },
      { ...reduction, prompt: "yes" },
    ])
      expect(() => parse("lowerCeiling", bad)).toThrow(DeviceProtocolError);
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

describe("settings and dropped paths", () => {
  it("a settings request carries only keepAwake and answers null", () => {
    for (const keepAwake of ["off", "while-busy", "connected"])
      expect(parseDeviceFrame(frame("settings", { keepAwake }), "req")).toEqual({
        op: "settings",
        args: { keepAwake },
      });
    for (const bad of [{ keepAwake: "always" }, { keepAwake: "off", extra: 1 }, {}])
      expect(() => parseDeviceFrame(frame("settings", bad), "req")).toThrow(DeviceProtocolError);
    expect(parseOpResult("settings", null)).toBeNull();
    expect(() => parseOpResult("settings", {})).toThrow(DeviceProtocolError);
  });

  it("an exec result carries dropped paths, their count and an incomplete check", () => {
    const base = { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    expect(
      parseOpResult("exec", {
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
    expect(parseOpResult("exec", { ...base, dropped: [] })).not.toHaveProperty("dropped");
  });

  it("one bad reported path never fails an exec result: it is dropped, the counts stay", () => {
    const base = { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    const parse = (extra: object) => parseOpResult("exec", { ...base, ...extra });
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

  it("accepts a confirmed timeout only for an exited command with no exit code", () => {
    const timeout = { state: "exited", exitCode: null, timedOut: true };
    expect(parseOpResult("backgroundStatus", timeout)).toEqual(timeout);
    for (const bad of [
      { ...timeout, timedOut: false },
      { ...timeout, timedOut: 1 },
      { ...timeout, exitCode: 124 },
      { state: "exited", timedOut: true },
      { state: "unknown", timedOut: true },
      { state: "too_old", timedOut: true },
      { state: "running", timedOut: true },
    ])
      expect(() => parseOpResult("backgroundStatus", bad)).toThrow(DeviceProtocolError);
  });

  it("a background command's exited status carries its merge report", () => {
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
      parseOpResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        ...merge,
      }),
    ).toEqual({ state: "exited", exitCode: 0, ...kept });
    // without a report the status is as before
    expect(parseOpResult("backgroundStatus", { state: "exited", exitCode: 1 })).toEqual({
      state: "exited",
      exitCode: 1,
    });
    // a running or unknown status reports no merge
    expect(parseOpResult("backgroundStatus", { state: "running", dropped: ["/w/.git"] })).toEqual({
      state: "running",
    });
    // a count past the bound is clipped to it (never a provider's 2^53)
    expect(
      parseOpResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        droppedCount: 2 ** 53 - 1,
      }),
    ).toEqual({
      state: "exited",
      exitCode: 0,
      droppedCount: EXEC_MERGE_COUNT_MAX,
    });
    // any other field is still refused
    expect(() =>
      parseOpResult("backgroundStatus", {
        state: "exited",
        exitCode: 0,
        merged: [],
      }),
    ).toThrow(DeviceProtocolError);
  });
});
