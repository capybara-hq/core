import {
  DEFAULT_SANDBOX_ROOTS,
  isDeviceProjectName,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
  MAX_DEVICE_SCAN_RESULTS,
  rootsOf,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
  DeviceProtocolError,
  isDeviceBootId,
  parseDeviceFrame,
  parseOpResult,
} from "../src/device-protocol.js";

/*
 * The value guards of the device protocol (per-operation arguments and results, the hello's
 * optional fields), exercised through the protocol 10 bodies (`parseDeviceFrame`) that use them.
 */

const roots = { workspace: "/w", skills: "/s", tmp: "/t" };
const consent = {
  epoch: "e1",
  revision: 4,
  outsideSandbox: false,
  hostServices: false,
};
/** A protocol 10 hello body. */
const hello = { roots, sessionIsolation: true, consent };
const parseHello = (o: unknown) => parseDeviceFrame(o, "hello");

const rules = { writeRoots: ["/w"], privateHosts: [], publicNetwork: "open" };
/** The operations that carry rules. */
const WORK = ["exec", "backgroundStart", "readFile", "writeFile", "stat", "create", "resume"];
/** A request body: a work operation carries its rules, the others do not. */
const req = (op: string, args: unknown) => ({
  op,
  args: !WORK.includes(op) || typeof args !== "object" || args === null ? args : { ...args, rules },
});
const parse = (op: string, args: unknown) => () => parseDeviceFrame(req(op, args), "req");

const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 600 };
const exec = {
  authoritySource: "auto",
  command: "ls",
  timeoutMs: 1000,
  maxOutputBytes: 100,
  tag: "019abcde-3456-7c2e-9f00-1234567890ab",
  actor: { accountId: "a", conversationId: "r" },
};

describe("device protocol value guards", () => {
  it("rootsOf falls back to DEFAULT_SANDBOX_ROOTS", () => {
    expect(rootsOf({ id: "a" })).toEqual(DEFAULT_SANDBOX_ROOTS);
    expect(rootsOf({ id: "a", roots })).toBe(roots);
  });

  it("rejects roots that are relative, end in a slash, have empty or .. segments or control characters", () => {
    for (const workspace of ["workspace", "/w/", "/", "/a//w", "/a/../w", "/a/..", "/a/\u0001w"]) {
      const bad = { ...roots, workspace };
      expect(() => parseHello({ ...hello, roots: bad }), workspace).toThrow(DeviceProtocolError);
      expect(() => parseOpResult("create", { roots: bad }), workspace).toThrow(DeviceProtocolError);
    }
    for (const tmp of ["C:\\w", "C:/w"]) {
      expect(() => parseHello({ ...hello, roots: { ...roots, tmp } }), tmp).toThrow(
        DeviceProtocolError,
      );
    }
    const ok = { workspace: "/Users/u/capybara-device/e1/workspace", skills: "/s", tmp: "/t" };
    expect(parseOpResult("create", { roots: ok }).roots).toEqual(ok);
  });

  it("rejects obsolete signing fields and events", () => {
    const keysRevision = { epoch: "e", revision: 1 };
    for (const fields of [{ keys: [] }, { keysRevision }, { keys: [], keysRevision }])
      expect(() => parseHello({ ...hello, ...fields })).toThrow(DeviceProtocolError);
    for (const event of [
      { type: "keys", keys: [], keysRevision },
      { type: "signature.refused", kind: "directory", reason: "bad_signature" },
      { type: "consent", consent, keysRevision },
    ])
      expect(() => parseDeviceFrame(event, "event")).toThrow(DeviceProtocolError);
  });

  it("rejects bad hello fields", () => {
    for (const bad of [{ mode: "os" }, { sessionIsolation: "yes" }, { policy: {} }]) {
      expect(() => parseHello({ ...hello, ...bad }), JSON.stringify(bad)).toThrow(
        DeviceProtocolError,
      );
    }
  });

  it("rejects bad args per op", () => {
    const bads: [string, unknown][] = [
      ["exec", "x"],
      ["exec", { ...exec, command: 1 }],
      ["exec", { ...exec, timeoutMs: 0 }],
      ["exec", { ...exec, maxOutputBytes: 1.5 }],
      // the operation's rules replace the exec limits and grants of earlier protocols
      ["exec", { ...exec, limits }],
      [
        "exec",
        { ...exec, grants: { hosts: [], source: { kind: "run", id: "r", accountId: "a" } } },
      ],
      // the network left the limits: unknown limits keys are refused, not ignored
      ["create", { limits: { ...limits, mode: "auto" } }],
      ["create", { limits: { ...limits, network: { kind: "allowlist", hosts: [] } } }],
      ["exec", { ...exec, cwd: 1 }],
      ["exec", { ...exec, env: { A: 1 } }],
      ["readFile", { path: "/a", maxBytes: -1 }],
      ["readFile", { path: 1, maxBytes: 1 }],
      ["writeFile", { path: "/a" }],
      ["stat", {}],
      ["create", {}],
      ["kill", { tags: [1] }],
    ];
    for (const [op, args] of bads) {
      expect(parse(op, args), `${op} ${JSON.stringify(args)}`).toThrow(DeviceProtocolError);
    }
    const goods: [string, unknown][] = [
      ["exec", { ...exec, cwd: "/w", env: { A: "b" } }],
      ["readFile", { path: "/a", maxBytes: 0 }],
      ["writeFile", { path: "/a", dataB64: "" }],
      ["stat", { path: "/a" }],
      ["create", { limits }],
      ["kill", { tags: ["a"] }],
      ["destroy", {}],
    ];
    for (const [op, args] of goods) expect(parse(op, args)().op, op).toBe(op);
  });

  it("names the field when the rules are malformed", () => {
    expect(() =>
      parseDeviceFrame(
        { op: "exec", args: { ...exec, rules: { ...rules, writeRoots: ["w"] } } },
        "req",
      ),
    ).toThrow(/writeRoots\[0\] must be absolute/);
  });

  it("parseOpResult validates results per op", () => {
    const execRes = { exitCode: null, timedOut: true, stdout: "", stderr: "", truncated: false };
    expect(parseOpResult("exec", execRes)).toEqual(execRes);
    expect(parseOpResult("exec", { ...execRes, exitCode: 0 }).exitCode).toBe(0);
    expect(() => parseOpResult("exec", { ...execRes, stdout: 1 })).toThrow(DeviceProtocolError);
    expect(() => parseOpResult("exec", { ...execRes, exitCode: "0" })).toThrow(DeviceProtocolError);
    expect(parseOpResult("readFile", null)).toBeNull();
    expect(parseOpResult("readFile", { dataB64: "", truncated: false })).toEqual({
      dataB64: "",
      truncated: false,
    });
    expect(() => parseOpResult("readFile", { dataB64: "" })).toThrow(DeviceProtocolError);
    expect(parseOpResult("stat", null)).toBeNull();
    expect(parseOpResult("stat", { size: 1, isDir: false })).toEqual({ size: 1, isDir: false });
    expect(() => parseOpResult("stat", { size: 1 })).toThrow(DeviceProtocolError);
    for (const op of ["writeFile", "suspend", "destroy"] as const) {
      expect(parseOpResult(op, null)).toBeNull();
      expect(() => parseOpResult(op, {})).toThrow(DeviceProtocolError);
    }
    expect(parseOpResult("create", { roots }).roots).toEqual(roots);
    expect(() => parseOpResult("create", { roots: { ...roots, tmp: "t" } })).toThrow(
      DeviceProtocolError,
    );
    expect(() => parseOpResult("create", null)).toThrow(DeviceProtocolError);
  });

  describe("network reports (exec result)", () => {
    const base = { exitCode: 1, timedOut: false, stdout: "", stderr: "", truncated: false };

    it("works without network and keeps a valid report", () => {
      expect(parseOpResult("exec", base)).toEqual(base);
      const network = { asks: ["nas.local", "10.0.0.5:22"], privateAccess: ["[fd00::1]:443"] };
      expect(parseOpResult("exec", { ...base, network })).toEqual({ ...base, network });
    });

    it("refuses a malformed or oversized report", () => {
      const tooMany = Array.from({ length: 21 }, (_, i) => `h${i}.lan`);
      for (const network of [
        "x",
        null,
        [],
        { blocked: [] },
        { asks: [], privateAccess: [], blocked: [] },
        { asks: ["169.254.169.254"], privateAccess: [] },
        { asks: tooMany, privateAccess: [] },
      ]) {
        expect(() => parseOpResult("exec", { ...base, network }), JSON.stringify(network)).toThrow(
          DeviceProtocolError,
        );
      }
    });
  });

  describe("hello features and consent", () => {
    it("hello carries consent", () => {
      const h = parseHello(hello);
      expect(h.consent.revision).toBe(4);
      expect(h.consent).toEqual(consent);
      expect(h.features).toBeUndefined();
      for (const bad of [
        { ...hello, consent: undefined },
        { ...hello, consent: { ...consent, services: [] } },
        { ...hello, consent: { ...consent, hostServices: "never" } },
        { ...hello, consent: { ...consent, hostServices: "maybe" } },
        { ...hello, consent: { ...consent, extra: true } },
      ])
        expect(() => parseHello(bad), JSON.stringify(bad.consent)).toThrow(DeviceProtocolError);
    });

    it("refuses a hello with an owner ceiling or permission support: unknown keys are refused", () => {
      const ownerCeiling = {
        version: 3,
        sequence: 0,
        revision: "r",
        outsideSandbox: false,
        network: "allowlist",
        allowedDomains: [],
        projectReach: "workspace",
      };
      expect(() => parseHello({ ...hello, ownerCeiling })).toThrow(DeviceProtocolError);
      for (const removed of [
        { permissionSupport: { version: 2 } },
        { instanceGeneration: "1" },
        { runtimeIdentity: {} },
      ])
        expect(() => parseHello({ ...hello, ...removed }), JSON.stringify(removed)).toThrow(
          DeviceProtocolError,
        );
    });

    it("keeps known features and drops the removed ones like any unknown one", () => {
      const h = parseHello({
        ...hello,
        features: ["networkReport", "loopbackPorts", "projectReach", "projects", "hostServices", 3],
      });
      expect(h.features).toEqual(["networkReport", "projects", "hostServices"]);
      expect(parseHello({ ...hello, features: "networkReport" }).features).toBeUndefined();
    });

    it("accepts only a process-group downgrade as a live containment event", () => {
      const body = { type: "containment", containment: "process-group" };
      const event = parseDeviceFrame(body, "event");
      expect(event).toEqual(body);
      expect(Object.isFrozen(event)).toBe(true);
      for (const bad of [
        { type: "containment" },
        { ...body, containment: "cgroup" },
        { ...body, containment: "other" },
        { ...body, containment: null },
        { ...body, consent },
        { ...body, extra: true },
      ]) {
        expect(() => parseDeviceFrame(bad, "event")).toThrow(DeviceProtocolError);
      }
    });

    it("a consent event carries the consent; the policy event is gone", () => {
      const event = parseDeviceFrame({ type: "consent", consent }, "event");
      expect(event).toEqual({ type: "consent", consent });
      for (const bad of [
        { type: "consent" },
        { type: "consent", consent, extra: 1 },
        { type: "policy", policy: { allowedDomains: [] } },
      ])
        expect(() => parseDeviceFrame(bad, "event"), JSON.stringify(bad)).toThrow(
          DeviceProtocolError,
        );
    });

    it("a successful reply carries no reach acknowledgement", () => {
      expect(parseDeviceFrame({ ok: true, result: null }, "res")).toEqual({
        ok: true,
        result: null,
      });
      const ack = { ceiling: "workspace", instanceGeneration: "1" };
      expect(() => parseDeviceFrame({ ok: true, result: null, projectReach: ack }, "res")).toThrow(
        DeviceProtocolError,
      );
    });
  });

  describe("the hello's home", () => {
    it("keeps an absolute home and drops a malformed one", () => {
      expect(parseHello({ ...hello, home: "/Users/ann" }).home).toBe("/Users/ann");
      expect(parseHello(hello).home).toBeUndefined();
      for (const home of ["Users/ann", "", "/Users/../ann", "/Users/a\nn", 1, null]) {
        expect(parseHello({ ...hello, home }).home, JSON.stringify(home)).toBeUndefined();
      }
    });
  });

  it("isDeviceBootId accepts a well-formed boot or run identity only", () => {
    for (const id of ["0f2a9c1e-7b1d-4b8e-9d5e-1c2b3a4d5e6f", "boottime-1763370000.123456"])
      expect(isDeviceBootId(id)).toBe(true);
    for (const id of ["", "-x", "a b", "a\nb", "x".repeat(129), 1, null])
      expect(isDeviceBootId(id), JSON.stringify(id)).toBe(false);
  });

  describe("project names", () => {
    it("bounds a name: at most 64 code units, not . or .., no /, control characters or edge spaces", () => {
      expect(MAX_DEVICE_PROJECT_NAME_LENGTH).toBe(64);
      for (const v of ["core", "my project", ".dotfiles", "..x", "x".repeat(64), "核心"]) {
        expect(isDeviceProjectName(v), JSON.stringify(v)).toBe(true);
      }
      for (const v of [
        "",
        ".",
        "..",
        " core",
        "core ",
        " core",
        "a/b",
        "a\u007fb",
        "a\tb",
        "x".repeat(MAX_DEVICE_PROJECT_NAME_LENGTH + 1),
        1,
      ]) {
        expect(isDeviceProjectName(v), JSON.stringify(v)).toBe(false);
      }
    });
  });

  describe("the list op", () => {
    it("parses the request", () => {
      const args = { path: "/w/core/.agents/skills", limit: 200 };
      expect(parse("list", args)()).toMatchObject({ op: "list", args });
      expect(parse("list", { path: "/w", limit: MAX_DEVICE_LIST_ENTRIES })()).toMatchObject({
        op: "list",
      });
    });

    it("rejects malformed args", () => {
      for (const args of [
        {},
        { path: "/w" },
        { limit: 10 },
        { path: "w", limit: 10 },
        { path: "/w/../etc", limit: 10 },
        { path: "/w//a", limit: 10 },
        { path: "/w", limit: 0 },
        { path: "/w", limit: 1.5 },
        { path: "/w", limit: MAX_DEVICE_LIST_ENTRIES + 1 },
      ]) {
        expect(parse("list", args), JSON.stringify(args)).toThrow(DeviceProtocolError);
      }
    });

    it("parses the result: entries and truncated, or null for a missing path", () => {
      const r = {
        entries: [
          { name: "a", isDir: true },
          { name: "b.md", isDir: false, later: 1 },
        ],
        truncated: false,
      };
      expect(parseOpResult("list", r)).toEqual({
        entries: [
          { name: "a", isDir: true },
          { name: "b.md", isDir: false },
        ],
        truncated: false,
      });
      expect(parseOpResult("list", null)).toBeNull();
      for (const bad of [
        [],
        {},
        { entries: [] },
        { entries: [], truncated: "no" },
        { entries: [{ name: "", isDir: true }], truncated: false },
        { entries: [{ name: "a/b", isDir: true }], truncated: false },
        { entries: [{ name: ".", isDir: true }], truncated: false },
        { entries: [{ name: "..", isDir: true }], truncated: false },
        { entries: [{ name: "a" }], truncated: false },
        {
          entries: Array.from({ length: MAX_DEVICE_LIST_ENTRIES + 1 }, (_, i) => ({
            name: `e${i}`,
            isDir: false,
          })),
          truncated: true,
        },
      ]) {
        expect(() => parseOpResult("list", bad), JSON.stringify(bad).slice(0, 80)).toThrow(
          DeviceProtocolError,
        );
      }
      // a dotfile is an ordinary entry
      expect(
        parseOpResult("list", { entries: [{ name: ".git", isDir: true }], truncated: false }),
      ).toEqual({ entries: [{ name: ".git", isDir: true }], truncated: false });
    });
  });

  describe("the scan op", () => {
    it("parses the request", () => {
      const args = { base: "/Users/ann" };
      expect(parse("scan", args)()).toMatchObject({ op: "scan", args });
    });

    it("rejects malformed args", () => {
      for (const args of [
        {},
        { base: "" },
        { base: "Users/ann" },
        { base: "/Users/../ann" },
        { base: "/Users/a\nn" },
      ]) {
        expect(parse("scan", args), JSON.stringify(args)).toThrow(DeviceProtocolError);
      }
    });

    it("parses the result: at most 50 candidates with absolute paths and usable names", () => {
      expect(MAX_DEVICE_SCAN_RESULTS).toBe(50);
      const candidate = { path: "/Users/ann/code/core", suggestedName: "core" };
      expect(parseOpResult("scan", [])).toEqual([]);
      expect(parseOpResult("scan", [{ ...candidate, later: 1 }])).toEqual([candidate]);
      const full = Array.from({ length: MAX_DEVICE_SCAN_RESULTS }, (_, i) => ({
        path: `/w/p${i}`,
        suggestedName: `p${i}`,
      }));
      expect(parseOpResult("scan", full)).toEqual(full);
      for (const bad of [
        null,
        {},
        [1],
        [{ path: "/w/core" }],
        [{ suggestedName: "core" }],
        [{ path: "w/core", suggestedName: "core" }],
        [{ path: "/w/../core", suggestedName: "core" }],
        [{ path: "/w/co\nre", suggestedName: "core" }],
        [{ path: "/w/core", suggestedName: "" }],
        [{ path: "/w/core", suggestedName: "a/b" }],
        [{ path: "/w/core", suggestedName: "co\tre" }],
        // a name that breaks the rule is a provider bug: such a directory is skipped, never sent
        [{ path: "/w/..", suggestedName: ".." }],
        [{ path: "/w/core ", suggestedName: "core " }],
        [{ path: "/w/core", suggestedName: "x".repeat(MAX_DEVICE_PROJECT_NAME_LENGTH + 1) }],
        [...full, { path: "/w/one-more", suggestedName: "one-more" }],
      ]) {
        expect(() => parseOpResult("scan", bad), JSON.stringify(bad).slice(0, 80)).toThrow(
          DeviceProtocolError,
        );
      }
    });
  });
});

describe("project refusals", () => {
  const res = (error: Record<string, unknown>) => ({ ok: false, error });
  it("a project_refused outcome carries a refusal code", () => {
    for (const refusal of ["other-connection", "denied"]) {
      const parsed = parseDeviceFrame(
        res({ kind: "project_refused", message: "x", refusal }),
        "res",
      );
      expect(parsed).toMatchObject({ ok: false, error: { kind: "project_refused", refusal } });
    }
    for (const bad of [
      { kind: "project_refused", message: "x", refusal: "nope" },
      // the reach tiers are gone: no outside-reach refusal any more
      { kind: "project_refused", message: "x", refusal: "outside-reach" },
      { kind: "project_refused", message: "x" },
      { kind: "denied", message: "x", refusal: "denied" },
    ])
      expect(() => parseDeviceFrame(res(bad), "res")).toThrow(DeviceProtocolError);
  });

  it("the protocol version is the one this phase speaks; capybara-device/8 is refused", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(10);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/10");
    // the kernel admits a machine only when its protocol equals the provider's declared one
    expect(DEVICE_DIAL_IN_PROTOCOL as string).not.toBe("capybara-device/8");
  });
});
