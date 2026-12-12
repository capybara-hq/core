import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type KernelRequest, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCommandLine, USAGE } from "../src/args.js";
import { runCli } from "../src/cli.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { serveOperationV3 } from "../src/server-ops.js";
import { testOwner } from "./helpers/no-widening.js";

/** The widening parts these tests treat as signed (the signatures have their own tests). */
const SIGNED = {};

// The protocol-2 surface is gone (permission activation W5-P1): the only dispatch left is the
// protocol 3 one, and the operations only the old dispatch served are refused there as unknown.

const handle = { id: "d" };
const signal = new AbortController().signal;
const request = (op: string, args: unknown): KernelRequest =>
  ({ type: "req", id: "request", op, args, deadlineMs: 1000 }) as unknown as KernelRequest;

/** A backend whose every member records a call: a removed op must reach none of them. */
function recordingBackend() {
  const touched: string[] = [];
  const backend = new Proxy(
    {},
    {
      get: (_t, key) => {
        touched.push(String(key));
        return vi.fn(async () => {
          throw new Error("the backend must not be reached");
        });
      },
    },
  ) as MacOperationBackend;
  return { backend, touched };
}

/** The removed operations, with the arguments the protocol 2 kernel sent. */
const REMOVED: [op: string, args: unknown][] = [
  ["killTagged", { tags: ["t1"] }],
  ["killAll", {}],
  // the deployment-side policy ops (protocol 5: the owner changes the policy on the machine)
  [
    "policy",
    { opId: "op_1", remove: ["a.com"], source: { accountId: "a", accountName: "A", via: "web" } },
  ],
  ["policyStatus", { opId: "op_1" }],
];

describe("removed protocol 2 operations", () => {
  for (const [op, args] of REMOVED) {
    it(`${op} is refused as an unknown operation by the protocol 3 dispatch`, async () => {
      const { backend, touched } = recordingBackend();
      const binder = { bind: vi.fn() };
      const res = await serveOperationV3(
        backend,
        handle,
        request(op, args),
        signal,
        binder,
        testOwner(SIGNED),
      );
      expect(res).toEqual({
        type: "res",
        id: "request",
        ok: false,
        error: { kind: "error", message: "Unknown operation" },
      });
      expect(touched).toEqual([]);
      expect(binder.bind).not.toHaveBeenCalled();
    });

    it(`${op} is refused as unknown by the session's body parser (the socket closes)`, () => {
      expect(() => parseDeviceFrame({ op, args }, "req")).toThrow("Unknown operation");
    });
  }

  it("no protocol 2 dispatcher or connection is left to serve them", async () => {
    const ops = await import("../src/server-ops.js");
    for (const name of ["serveOp", "runOp", "logEntryFor", "summaryFacts"])
      expect(Object.keys(ops)).not.toContain(name);
    const client = await import("../src/client.js");
    expect(Object.keys(client)).not.toContain("connect");
  });
});

describe("unscoped protocol 2 operation shapes", () => {
  const limits = { mode: "auto" };
  const execLimits = {
    cpu: 1,
    memoryMb: 512,
    diskMb: 1024,
    mode: "auto",
    network: { kind: "open-public", hosts: [] },
  };
  const SHAPES: [op: string, args: unknown][] = [
    [
      "exec",
      {
        command: "id",
        timeoutMs: 100,
        maxOutputBytes: 100,
        tag: "t1",
        actor: { accountId: "a", conversationId: "c" },
        limits: execLimits,
      },
    ],
    ["readFile", { path: "/etc/hosts", maxBytes: 10, limits }],
    ["writeFile", { path: "/tmp/x", dataB64: "QQ==" }],
    ["stat", { path: "/etc/hosts", limits }],
    ["list", { path: "/", limit: 10, limits }],
    ["scan", { base: "/", limits }],
  ];
  for (const [op, args] of SHAPES) {
    it(`an unscoped ${op} is refused before the backend`, async () => {
      const { backend, touched } = recordingBackend();
      const res = await serveOperationV3(
        backend,
        handle,
        request(op, args),
        signal,
        undefined,
        testOwner(SIGNED),
      );
      expect(res).toMatchObject({ ok: false });
      expect(touched).toEqual([]);
    });
  }
});

describe("startup", () => {
  it("the program's start path builds no protocol 2 executor and so runs no marker reaper", () => {
    // the OS executor kills marked leftovers when it is built; nothing on the start path builds it
    for (const file of [
      "cli.ts",
      "commands/start.ts",
      "staged-connect.ts",
      "staged-device.ts",
      "staged-session.ts",
    ]) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/exec\/(os|reap|procs|host|switch)\.js/);
      expect(source, file).not.toMatch(/killLeftovers|Reaper/);
    }
  });
});

describe("removed commands", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "device-legacy-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("mode, ceiling, policy and keep-awake print unknown command", async () => {
    for (const name of ["mode", "ceiling", "policy", "keep-awake"]) {
      expect(() => parseCommandLine([name])).toThrow(`unknown command ${name}`);
      expect(USAGE).not.toMatch(new RegExp(`capybara-device ${name}\\b`));
      const err: string[] = [];
      const code = await runCli([name, "show"], {
        home: dir,
        platform: "linux",
        out: () => {},
        err: (l) => err.push(l),
      });
      expect(code).toBe(2);
      expect(err.join("\n")).toMatch(`unknown command ${name}`);
    }
  });
});
