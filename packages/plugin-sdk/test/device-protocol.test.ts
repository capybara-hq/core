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
 * optional fields), exercised through the protocol 8 bodies (`parseDeviceFrame`) that use them.
 */

const roots = { workspace: "/w", skills: "/s", tmp: "/t" };
const consent = {
  epoch: "e1",
  revision: 4,
  outsideSandbox: "off",
  hostServices: "never",
  services: [],
};
/** A protocol 8 hello body of a bound instance. */
const hello = {
  roots,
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
  keysRevision: { epoch: "e1", revision: 0 },
};
const parseHello = (o: unknown) => parseDeviceFrame(o, "hello");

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
  rules: { writeRoots: ["/w"], privateHosts: [], publicNetwork: "open" },
};
/** A request body: a native operation carries its admitted scope, a lifecycle one does not. */
const req = (op: string, args: unknown) => ({
  op,
  args:
    op === "create" || op === "stop" || typeof args !== "object" || args === null
      ? args
      : { ...args, scope },
});
const parse = (op: string, args: unknown) => () => parseDeviceFrame(req(op, args), "req");

const limits = {
  cpu: 1,
  memoryMb: 512,
  diskMb: 1024,
  network: { kind: "allowlist", hosts: [] },
};
const exec = { command: "ls", timeoutMs: 1000, maxOutputBytes: 100 };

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
      // the operation's rules replace the exec limits and grants of protocol 6
      ["exec", { ...exec, limits }],
      [
        "exec",
        { ...exec, grants: { hosts: [], source: { kind: "run", id: "r", accountId: "a" } } },
      ],
      // the mode tier is gone: unknown limits keys are refused, not ignored
      ["create", { limits: { ...limits, mode: "auto" } }],
      ["create", { limits: { ...limits, network: { ...limits.network, hosts: ["10.0.0.1"] } } }],
      ["exec", { ...exec, cwd: 1 }],
      ["exec", { ...exec, env: { A: 1 } }],
      ["readFile", { path: "/a", maxBytes: -1 }],
      ["readFile", { path: 1, maxBytes: 1 }],
      ["writeFile", { path: "/a" }],
      ["stat", {}],
      ["create", {}],
      ["stop", { reason: "x" }],
      ["killTagged", { tags: ["a"] }],
      ["killAll", {}],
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
      ["create", { limits: { ...limits, network: { kind: "open-public", hosts: [] } } }],
      ["stop", { reason: "deleted" }],
    ];
    for (const [op, args] of goods) expect(parse(op, args)().op, op).toBe(op);
  });

  it("names the nested path when network.hosts is malformed", () => {
    const bad = { limits: { ...limits, network: { ...limits.network, hosts: [1] } } };
    expect(parse("create", bad)).toThrow('field "network.hosts" must be an array of strings');
  });

  it("refuses an operation scope without the operation's rules", () => {
    const { rules: _, ...bare } = scope;
    const legacy = {
      ...bare,
      filesystem: { kind: "scoped", projectRoot: "/w", writeRoots: ["/w"] },
      network: { kind: "none" },
    };
    for (const op of ["exec", "readFile"]) {
      const args = op === "exec" ? exec : { path: "/w/a", maxBytes: 1 };
      expect(() => parseDeviceFrame({ op, args: { ...args, scope: legacy } }, "req")).toThrow(
        /rules/,
      );
    }
    const badRules = { ...scope, rules: { ...scope.rules, writeRoots: ["w"] } };
    expect(() =>
      parseDeviceFrame({ op: "exec", args: { ...exec, scope: badRules } }, "req"),
    ).toThrow(/writeRoots\[0\] must be absolute/);
  });

  it("refuses the rules of a device without an owner on the owner wire", () => {
    const ownerless = [
      [{ ...scope.rules, writeRoots: "instance" }, /never the instance/],
      [{ ...scope.rules, publicNetwork: { allowlist: ["registry.npmjs.org"] } }, /network open/],
    ] as const;
    for (const [rules, message] of ownerless)
      for (const [op, args] of [
        ["exec", exec],
        ["writeFile", { path: "/w/a", dataB64: "" }],
        ["backgroundStart", { ...exec, taskId: "t", outputPath: "/w/out", retainUntilMs: 2000 }],
      ] as const)
        expect(
          () => parseDeviceFrame({ op, args: { ...args, scope: { ...scope, rules } } }, "req"),
          `${op} ${JSON.stringify(rules)}`,
        ).toThrow(message);
  });

  it("parseOpResult validates results per op", () => {
    const execRes = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: true };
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
    for (const op of ["writeFile", "killTagged", "killAll", "stop"] as const) {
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
    const base = { exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false };

    it("works without network and keeps a valid report", () => {
      expect(parseOpResult("exec", base)).toEqual(base);
      const network = { asks: ["nas.local", "10.0.0.5:22"], privateAccess: ["[fd00::1]:443"] };
      expect(parseOpResult("exec", { ...base, network })).toEqual({ ...base, network });
    });

    it("drops a malformed or oversized report without failing the result", () => {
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
        const r = parseOpResult("exec", { ...base, network });
        expect(r, JSON.stringify(network)).toEqual(base);
        expect("network" in r).toBe(false);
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
        { ...hello, consent: { ...consent, hostServices: "maybe" } },
        { ...hello, consent: { ...consent, extra: true } },
      ])
        expect(() => parseHello(bad), JSON.stringify(bad.consent)).toThrow(DeviceProtocolError);
    });

    it("refuses a hello with an owner ceiling: unknown keys are refused", () => {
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
    });

    it("keeps known features and drops the removed ones like any unknown one", () => {
      const h = parseHello({
        ...hello,
        features: ["networkReport", "loopbackPorts", "projectReach", "projects", "hostServices", 3],
      });
      expect(h.features).toEqual(["networkReport", "projects", "hostServices"]);
      expect(parseHello({ ...hello, features: "networkReport" }).features).toBeUndefined();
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

  it("the protocol version is the one this phase speaks; capybara-device/7 is refused", () => {
    expect(DEVICE_PROTOCOL_VERSION).toBe(8);
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/8");
    // the kernel admits a machine only when its protocol equals the provider's declared one
    expect(DEVICE_DIAL_IN_PROTOCOL as string).not.toBe("capybara-device/7");
  });
});
