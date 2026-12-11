import { getEventListeners } from "node:events";
import {
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  guardProviderConnection,
  providerConnectionFailure,
  SandboxProviderUnreachableError,
} from "../../src/sandbox/unreachable.js";

describe("nested operation boundaries", () => {
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  it("wraps operation, preparation, browse and background transport failures", async () => {
    const native = {
      async stat() {
        throw refused;
      },
    };
    const p = guardProviderConnection({
      async operation() {
        return native;
      },
      async prepare() {
        return native;
      },
      async browse() {
        return native;
      },
      background: {
        async stop() {
          throw refused;
        },
      },
    });
    for (const factory of [p.operation, p.prepare, p.browse]) {
      await expect((await factory()).stat()).rejects.toBeInstanceOf(
        SandboxProviderUnreachableError,
      );
    }
    await expect(p.background.stop()).rejects.toBeInstanceOf(SandboxProviderUnreachableError);
  });
  it("keeps permission and unknown-outcome verdicts distinct from connectivity", () => {
    for (const error of [
      new SandboxScopeDeniedError("denied", { cause: refused }),
      new SandboxPermissionUnsupportedError("unsupported", { cause: refused }),
      new SandboxOperationOutcomeUnknownError("unknown", { cause: refused }),
    ]) {
      expect(providerConnectionFailure(error)).toBeUndefined();
    }
  });
});

import type { DeviceProvider, SandboxOperationScope } from "@capybara-hq/plugin-sdk";
import { createHeldOperations, withKernelGeneration } from "../../src/sandbox/held-operations.js";
import { intersectPermissionScope } from "../../src/sandbox/operation-authority.js";
import { fileScopeOf } from "../helpers/scopes.js";

describe("the filesystem of an operation scope", () => {
  const facts = {
    deviceId: "device",
    rootConversationId: "root",
    profileRevision: 1,
    ceilingRevision: "epoch",
    operationId: "operation",
    admitBeforeMs: 1000,
    profile: "approve-for-me" as const,
    actor: { accountId: "owner", conversationId: "root" },
    tag: "operation",
    workingRoot: "/u/repo",
    projectRoot: "/u/repo" as string | null,
    writeRoots: ["/u/repo", "/tmp/out", "/u/repo"],
    allowedHosts: [],
    network: "none" as const,
    boundary: "operation" as const,
    outsideSandboxCeiling: false,
  };
  it("a scoped operation carries projectRoot and writeRoots and no read roots", () => {
    const fs = fileScopeOf(intersectPermissionScope(facts));
    expect(fs).toEqual({
      kind: "scoped",
      projectRoot: "/u/repo",
      writeRoots: ["/tmp/out", "/u/repo"],
    });
    expect(Object.keys(fs).sort()).toEqual(["kind", "projectRoot", "writeRoots"]);
  });
  it("an operation scope names the project root and the write roots; free mode has projectRoot null", () => {
    expect(intersectPermissionScope({ ...facts, writeRoots: ["/u/repo"] }).filesystem).toEqual({
      kind: "scoped",
      projectRoot: "/u/repo",
      writeRoots: ["/u/repo"],
    });
    expect(
      intersectPermissionScope({
        ...facts,
        workingRoot: "/u/.capybara/workspace",
        projectRoot: null,
        writeRoots: ["/u/.capybara/workspace"],
      }).filesystem,
    ).toEqual({ kind: "scoped", projectRoot: null, writeRoots: ["/u/.capybara/workspace"] });
  });
  it("an instance-boundary scope keeps writeRoots [/, workingRoot]", () => {
    for (const projectRoot of ["/workspace/app", null])
      expect(
        intersectPermissionScope({
          ...facts,
          boundary: "instance",
          workingRoot: "/workspace/app",
          projectRoot,
          writeRoots: ["/workspace/app"],
        }).filesystem,
      ).toEqual({ kind: "scoped", projectRoot, writeRoots: ["/", "/workspace/app"] });
  });
});

const scope = (revision: number): SandboxOperationScope => ({
  operationId: `op-${revision}`,
  admitBeforeMs: Date.now() + 30000,
  deviceId: "device",
  rootConversationId: "root",
  profileRevision: revision,
  ceilingRevision: `ceiling-${revision}`,
  profile: "approve-for-me",
  actor: { accountId: "owner", conversationId: "root" },
  tag: `op-${revision}`,
  filesystem: {
    kind: "scoped",
    projectRoot: `/root-${revision}`,
    writeRoots: [`/root-${revision}`],
  },
  network: { kind: "none" },
});
it("resolves once per actual native method and exposes no lifecycle or authority surface", async () => {
  const scopes: SandboxOperationScope[] = [];
  let revision = 1;
  const handle = { id: "device" };
  const signal = new AbortController().signal;
  const provider = {
    async permissionSupport() {
      return {
        version: 2,
        restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
        boundary: "operation",
        network: { openPublic: false, allowlist: true, perOperationHosts: true },
        outsideSandbox: false,
        background: false,
      };
    },
    async revokeOperation() {},
    async operation(_h: unknown, s: SandboxOperationScope, sig: AbortSignal) {
      expect(sig).toBe(signal);
      scopes.push(s);
      return {
        async stat() {
          return { size: 1, isDir: false };
        },
        async readFile() {
          return { data: new Uint8Array([revision]), truncated: false };
        },
      };
    },
  } as unknown as DeviceProvider;
  const held = createHeldOperations(provider, handle, signal, async (_method, _input, invoke) =>
    invoke(scope(revision), signal),
  );
  expect(Object.keys(held).sort()).toEqual(["exec", "readFile", "stat", "writeFile"]);
  await held.stat(handle, "/root-1/file", signal);
  revision = 2;
  await held.readFile(handle, "/root-2/file", { maxBytes: 10, signal });
  expect(scopes.map((s) => s.profileRevision)).toEqual([1, 2]);
});
it("a held call follows the run and the hold only while it runs (plan 2.7a-4)", async () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  const handle = { id: "device" };
  const hold = new AbortController();
  const run = new AbortController();
  let seen: AbortSignal | undefined;
  let release = () => {};
  const provider = {
    async permissionSupport() {
      return {
        version: 2,
        restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
        boundary: "operation",
        network: { openPublic: false, allowlist: true, perOperationHosts: true },
        outsideSandbox: false,
        background: false,
      };
    },
    async revokeOperation() {},
    async operation() {
      return {
        async stat(_path: string, sig: AbortSignal) {
          seen = sig;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { size: 1, isDir: false };
        },
      };
    },
  } as unknown as DeviceProvider;
  const held = createHeldOperations(provider, handle, hold.signal, async (_m, _i, invoke) =>
    invoke(scope(1), new AbortController().signal),
  );
  for (let i = 0; i < 3; i++) {
    const call = held.stat(handle, "/root-1/file", run.signal);
    await vi.waitFor(() => expect(seen).toBeDefined());
    release();
    await call;
    seen = undefined;
  }
  expect([listeners(run.signal), listeners(hold.signal)]).toEqual([0, 0]);
  // the hold's loss still reaches a call in flight at once
  const inFlight = held.stat(handle, "/root-1/file", run.signal);
  await vi.waitFor(() => expect(seen).toBeDefined());
  hold.abort(new Error("hold lost"));
  expect(seen?.reason).toMatchObject({ message: "hold lost" });
  release();
  await inFlight.catch(() => {});
});

it("a background start lets the run and the hold go once the start settles (plan 2.7a-4)", async () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  const handle = { id: "device" };
  const hold = new AbortController();
  const run = new AbortController();
  let startSignal: AbortSignal | undefined;
  const provider = {
    async permissionSupport() {
      return {
        version: 2,
        restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
        boundary: "operation",
        network: { openPublic: false, allowlist: true, perOperationHosts: true },
        outsideSandbox: false,
        background: true,
      };
    },
    async revokeOperation() {},
    async operation() {
      return {};
    },
    background: {
      async start(_h: unknown, _scope: unknown, args: { signal: AbortSignal }) {
        startSignal = args.signal;
        return { taskId: "t", executionId: "e", generation: "1" };
      },
    },
  } as unknown as DeviceProvider;
  const held = createHeldOperations(provider, handle, hold.signal, async (_m, _i, invoke) =>
    invoke(scope(1), new AbortController().signal),
  );
  await held.backgroundStart?.(handle, {
    command: "sleep 100",
    taskId: "t",
    outputPath: "/root-1/out.log",
    retainUntilMs: Date.now() + 60_000,
    signal: run.signal,
  } as never);
  expect(startSignal?.aborted).toBe(false);
  expect([listeners(run.signal), listeners(hold.signal)]).toEqual([0, 0]);
});

it("missing factories and unsupported runtime never fall back to raw exec", async () => {
  let rawCalls = 0;
  const signal = new AbortController().signal;
  for (const extra of [
    {},
    {
      async operation() {
        throw new Error("factory must not run");
      },
      async revokeOperation() {},
      async permissionSupport() {
        return {
          version: 2,
          restricted: null,
          boundary: "operation",
          network: { openPublic: false, allowlist: false, perOperationHosts: false },
          outsideSandbox: true,
          background: false,
        };
      },
    },
  ]) {
    const provider = {
      async exec() {
        rawCalls++;
      },
      ...extra,
    } as unknown as DeviceProvider;
    const held = createHeldOperations(
      provider,
      { id: "device" },
      signal,
      async (_method, _input, invoke) => invoke(scope(1), signal),
    );
    await expect(
      held.exec({ id: "device" }, { command: "true", timeoutMs: 100, maxOutputBytes: 100, signal }),
    ).rejects.toBeInstanceOf(SandboxPermissionUnsupportedError);
  }
  expect(rawCalls).toBe(0);
});

it("an instance report naming why it is unavailable refuses a network-none native call", async () => {
  const signal = new AbortController().signal;
  const instance = {
    version: 2,
    boundary: "instance",
    restricted: null,
    network: { openPublic: false, allowlist: false, perOperationHosts: false },
    outsideSandbox: false,
    background: false,
  };
  let opened = 0;
  const heldFor = (report: object) =>
    createHeldOperations(
      {
        async permissionSupport() {
          return report;
        },
        async revokeOperation() {},
        async operation() {
          opened++;
          return { readFile: async () => ({ data: new Uint8Array([1]), truncated: false }) };
        },
      } as unknown as DeviceProvider,
      { id: "device" },
      signal,
      async (_method, _input, invoke) => invoke(scope(1), signal),
    );
  const read = (report: object) =>
    heldFor(report).readFile({ id: "device" }, "/root-1/file", { maxBytes: 10, signal });
  // a stale image or a digest mismatch: the provider names the reason and claims nothing
  await expect(
    read({ ...instance, unavailableReason: "The instance runs a stale image" }),
  ).rejects.toThrow("The instance runs a stale image");
  expect(opened).toBe(0);
  // the same instance without a reason is the sandbox: the call goes on
  await expect(read(instance)).resolves.toMatchObject({ truncated: false });
  expect(opened).toBe(1);
});

// final review m4: a cloud provider's background start is told the kernel's generation of the
// held instance; nothing else about the provider changes
describe("withKernelGeneration", () => {
  const ref = {
    executionId: "x",
    operationId: "op-1",
    instanceId: "i",
    instanceGeneration: "1700000000000",
  };
  it("adds instanceGeneration to start only; the other methods are the provider's own, bound to it", async () => {
    const seen: { self: unknown; args: unknown }[] = [];
    const background = {
      async start(this: unknown, _h: unknown, _s: unknown, args: unknown) {
        seen.push({ self: this, args });
        return ref;
      },
      async status(this: unknown) {
        seen.push({ self: this, args: "status" });
        return { state: "running" as const };
      },
      async stop(this: unknown) {
        seen.push({ self: this, args: "stop" });
        return { outcome: "stopped" as const };
      },
    };
    const provider = { concurrentExec: true, background } as unknown as DeviceProvider;
    const wrapped = withKernelGeneration(provider, "1700000000000");
    const signal = new AbortController().signal;
    const args = { command: "sleep 1", timeoutMs: 1000, signal } as never;
    expect(await wrapped.background?.start({ id: "i" }, scope(1), args)).toBe(ref);
    await wrapped.background?.status({ id: "i" }, ref, { signal } as never);
    await wrapped.background?.stop({ id: "i" }, ref, { graceMs: 5000, signal });
    expect(seen).toEqual([
      {
        self: background,
        args: { command: "sleep 1", timeoutMs: 1000, signal, instanceGeneration: "1700000000000" },
      },
      { self: background, args: "status" },
      { self: background, args: "stop" },
    ]);
    // the caller's input is not changed, nor is the provider
    expect(args).not.toHaveProperty("instanceGeneration");
    expect(provider.background).toBe(background);
    // every other member reads through to the provider
    expect(wrapped.concurrentExec).toBe(true);
  });
  it("a provider without background tasks is returned as it is", () => {
    const provider = { concurrentExec: true } as unknown as DeviceProvider;
    expect(withKernelGeneration(provider, "1")).toBe(provider);
  });
});
