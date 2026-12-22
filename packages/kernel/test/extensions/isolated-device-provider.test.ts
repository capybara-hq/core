import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DeviceOfflineError,
  type DeviceProvider,
  DeviceRequestNotSentError,
  type DeviceStream,
  DialInAnswerTimeoutError,
  DialInStreamElsewhereError,
  SandboxOperationOutcomeUnknownError,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { type IsolatedCapacity, STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import * as codec from "../../src/extensions/isolated/codecs/device-provider.js";
import * as failures from "../../src/extensions/isolated/codecs/device-provider-errors.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import * as steps from "../../src/extensions/isolated/device-provider-broker.js";
import {
  heldDeviceStreams,
  reserveOrgStream,
} from "../../src/extensions/isolated/device-provider-stream.js";
import { IsolatedExtensionQuota, type IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import {
  invokeDeviceFixture,
  invokeIsolatedDevice,
  isolatedRevision,
} from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { linkSignals } from "../../src/linked-signal.js";
import { createLogger } from "../../src/log.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import {
  BOUND_STREAM_MARKER_MARGIN_MS,
  mintStreamBinding,
} from "../../src/sandbox/stream-binding.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";
import fixture from "../fixtures/plugins/isolated-device-provider/index.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() {}
      async query() {}
      async end() {}
    },
  },
}));
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock(import("../../src/db/migrator.js"), async (original) => ({
  ...(await original()),
  assertSameMigrationDatabase: async () => {},
}));
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "test",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  sweepExtensionSandboxOrphans: async () => {},
  readNodeBudget: async () => ({
    budgetBytes: 2 ** 30,
    reservedBytes: 0,
    sandboxes: 0,
    maxSandboxes: 10,
    admits: { standard: true, stream: true, control: true },
  }),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
  startExtensionSandbox: vi.fn(),
}));

it("registers a dial-in device child without a fixture grant", async () => {
  const root = await mkdtemp(join(tmpdir(), "device-child-"));
  const source = await readFile(
    new URL("../fixtures/plugins/isolated-device-provider/index.ts", import.meta.url),
    "utf8",
  );
  await writeFile(join(root, "index.mjs"), stripTypeScriptTypes(source));
  const missingRoot = await mkdtemp(join(tmpdir(), "device-missing-suspend-"));
  const children = new Set<ReturnType<typeof spawn>>();
  const launches = vi.mocked(startExtensionSandbox).mockImplementation(async ({ packageRoot }) => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: packageRoot,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw Error("Missing pipes");
    children.add(worker);
    const exited = once(worker, "exit").then(() => {
      children.delete(worker);
    });
    await Promise.race([
      once(worker, "message"),
      exited.then(() => {
        throw Error("Child exited before setup");
      }),
    ]);
    return {
      input: worker.stdin,
      output: worker.stdout,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });
  const controller = new AbortController();
  let lanes!: IsolatedLanes;
  let active = true;
  const authority = new AbortController();
  const projection = vi.spyOn(failures, "encodeDeviceBrokerError");
  const stepsSeen = vi.spyOn(steps, "dispatchDeviceStep");
  const effective = vi.fn(async () => ({ ok: true as const, config: { token: "host-only" } }));
  // Read at every admission: a case may lower a limit for one call.
  let capacity: IsolatedCapacity = STANDARD_CAPACITY;
  const options: Parameters<typeof isolatedRevision>[0] = {
    onLanes(instance) {
      lanes = instance;
      vi.spyOn(instance, "invoke");
    },
    manifest: fixture,
    section: { entry: "./index.mjs", manifest: staticManifestOf(fixture) },
    revision: "rev",
    identity: {
      login: "extension_login",
      url: "postgresql://extension_login:dedicated-password@localhost/db",
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: root }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    // a mocked sandbox stages nothing
    package: { root: root, files: new Map() },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    session: "test-host",
    socketDir: root,
    signal: controller.signal,
    codecSinkBudget: new CodecSinkBudget(),
    quota: new IsolatedExtensionQuota(() => capacity),
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    roles: ["worker", "gateway"],
    effective,
    authorize: async () => ({
      signal: controller.signal,
      authoritySignal: authority.signal,
      release() {},
      confirm: async () => active,
    }),
    broker: {
      plugin: fixture.name,
      current: () => true,
      network: async () => false,
      effects: () => {
        throw Error("unexpected effect");
      },
      keys: () => {
        throw Error("unexpected key");
      },
    },
  };
  let adapter: Awaited<ReturnType<typeof isolatedRevision>> | undefined;
  let provider: DeviceProvider | undefined;
  const ctx = {
    signal: controller.signal,
    draining: controller.signal,
    log: createLogger("error"),
    ledger: { add() {} },
    provide(point: string, p: DeviceProvider) {
      expect(point).toBe("device-provider@2");
      provider = p;
    },
  } as unknown as KernelExtensionContext;
  try {
    expect(children.size).toBe(0);
    await expect(
      isolatedRevision({
        ...options,
        manifest: { ...fixture, version: "other" },
      }),
    ).rejects.toThrow();
    // A runtime declaration cannot introduce an Engine alongside reviewed dial-in.
    await expect(
      isolatedRevision({
        ...options,
        manifest: {
          ...fixture,
          permissions: {
            ...fixture.permissions,
            net: {
              deviceEngine: [{ name: "docker", purpose: { en: "Run", zh: "运行" } }],
            } as never,
          },
        },
      }),
    ).rejects.toThrow();
    // A real child that advertises dial-in cannot bind against a non-dial-in manifest.
    const noDial = { ...fixture, permissions: {} };
    const beforeRefusal = launches.mock.calls.length;
    await expect(
      isolatedRevision({
        ...options,
        manifest: noDial,
        section: { ...options.section, manifest: staticManifestOf(noDial) },
      }),
    ).rejects.toThrow();
    expect(launches.mock.calls).toHaveLength(beforeRefusal);
    expect(provider).toBeUndefined();
    // Remove the property entirely. An enumerable undefined would fail inside the child.
    const line = "  suspend: refused,\n";
    expect(source.split(line)).toHaveLength(2);
    await writeFile(join(missingRoot, "index.mjs"), stripTypeScriptTypes(source.replace(line, "")));
    const parse = vi.spyOn(codec, "parseDeviceDescriptor");
    const provide = vi.spyOn(ctx, "provide");
    const before = launches.mock.calls.length;
    adapter = await isolatedRevision({
      ...options,
      backend: testEngineBackend({ image: "sandbox", socketDir: missingRoot }),
      package: { ...options.package, root: missingRoot },
      session: "test-host",
      socketDir: missingRoot,
      quota: new IsolatedExtensionQuota(),
    });
    await expect(adapter.setup(ctx)).rejects.toThrow();
    expect(launches).toHaveBeenCalledTimes(before + 1);
    expect(children.size).toBe(0);
    expect(parse).toHaveBeenCalledOnce();
    expect(parse.mock.results[0]).toMatchObject({
      type: "throw",
      value: { message: "plugin device-local: device-provider@2 requires suspend" },
    });
    expect(provide).not.toHaveBeenCalled();
    expect(stepsSeen).not.toHaveBeenCalled();
    const missing = parse.mock.calls[0];
    await adapter.dispose?.(ctx);
    parse.mockClear();
    adapter = await isolatedRevision(options);
    await adapter.setup(ctx);
    expect(launches).toHaveBeenCalledTimes(before + 2);
    expect(children.size).toBe(0);
    expect(provide).toHaveBeenCalledOnce();
    expect(parse).toHaveBeenCalledTimes(2);
    const secondCall = parse.mock.calls[1];
    if (!secondCall) throw Error("Missing second descriptor parse");
    expect(parse.mock.calls[0]).toEqual(secondCall);
    const [name, rawDescriptor, protocol] = secondCall;
    expect(name).toBe("device-local");
    expect(protocol).toEqual({ protocol: "capybara-device/10" });
    const { methods, declarations } = rawDescriptor as { methods: string[]; declarations: unknown };
    expect(methods).toContain("dialIn.onHello");
    expect(methods.filter((m) => m === "suspend")).toHaveLength(1);
    expect(missing).toEqual([
      name,
      { declarations, methods: methods.filter((m) => m !== "suspend") },
      protocol,
    ]);
    const second = parse.mock.results[1];
    if (second?.type !== "return") throw Error("Missing validated descriptor");
    const descriptor = second.value;
    const suspend = { method: "suspend", args: { h: { id: "i7" } } };
    expect(codec.parseDeviceCall(suspend, { descriptor })).toEqual(suspend);
    expect(() =>
      codec.parseDeviceCall({ method: "suspend", args: { h: {} } }, { descriptor }),
    ).toThrow();
    if (!provider) throw new Error("No device provider");
    const invoke = vi.mocked(lanes.invoke);
    const point = provider;
    expect(point.declarations).toEqual(fixtureProviderFlags());
    expect(point.list).toBeUndefined();
    const device = { orgId: "o7", deviceId: "d7", handle: { id: "i7" } };
    const connection = {
      machineId: "00000000-0000-4000-8000-000000000007",
      connectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
      leaseGeneration: "lease7",
    };
    const dialIn = point.dialIn;
    if (!dialIn?.onFrame || !dialIn.onClose) throw Error("Missing declared dial-in callbacks");
    const info = { orgId: device.orgId, ...connection };
    async function expectRefused(denied: Promise<unknown>) {
      await expect(denied).rejects.toBeInstanceOf(IsolatedRpcError);
      await expect(denied).rejects.toMatchObject({ code: "refused" });
      expect(invoke).not.toHaveBeenCalled();
    }
    await expectRefused(dialIn.onHello(device.deviceId, {}, new AbortController().signal, info));
    await expectRefused(dialIn.onFrame(device.deviceId, {}, info));
    await expectRefused(dialIn.onClose(device.deviceId, "offline", info));
    const route = {
      orgId: "o7",
      accountId: "a7",
      deviceId: "d7",
      instanceId: "i7",
      generation: "7",
      ...connection,
      epoch: "e7",
      maxFrameBytes: 65536,
    };
    const holder = new AbortController();
    const caller = new AbortController();
    function released(call: BoundDeviceCall) {
      expect(call.dispose).toHaveBeenCalledOnce();
      for (const source of [caller, holder])
        expect(getEventListeners(source.signal, "abort")).toHaveLength(0);
    }
    // A stream binding with its own caller signal, apart from the shared sources.
    function detached() {
      const base = bound("openStream");
      base.dispose();
      return base;
    }
    function bound(method: BoundDeviceCall["method"]): BoundDeviceCall {
      const link = linkSignals([caller.signal, holder.signal]);
      return {
        ...route,
        connection,
        method,
        provider: fixture.name,
        revision: "rev",
        point: "device-provider@2",
        holder: "holder",
        signal: link.signal,
        // The device owner: services, requests and streams act for the owner.
        principal: { kind: "account", accountId: "a7", conversationId: null },
        parentDeadline: performance.now() + 30000,
        check: async () => {},
        dispose: vi.fn(() => link.abort()),
      };
    }
    const read = bound("report");
    const report = await withOrgScope("o7", () => invokeDeviceFixture(point, read, device));
    released(read);
    expect(report).toMatchObject({ description: { en: "d7" } });
    if (!report || !("revision" in report)) throw Error("Missing report");
    const pid = Number(report.revision);
    expect(pid).not.toBe(process.pid);
    expect(effective).toHaveBeenCalled();
    expect(await effective.mock.results.at(-1)?.value).toMatchObject({
      config: { token: "host-only" },
    });
    console.info("Device fixture transport", {
      mode: "private pipes, simulated sandbox",
      host: process.pid,
      child: pid,
    });
    expect(invoke.mock.calls.map(([id]) => id)).toEqual(["device-provider.report"]);
    const invalidReport = { ...bound("report"), deviceId: "invalid-report" };
    await expect(
      withOrgScope("o7", () =>
        invokeDeviceFixture(point, invalidReport, { ...device, deviceId: invalidReport.deviceId }),
      ),
    ).rejects.toThrow();
    released(invalidReport);
    expect([...children].some((child) => child.pid === pid)).toBe(true);
    // suspend always refuses on the host. Neither a ticket lookup nor a recipient is involved.
    expect(point.suspend).toBeTypeOf("function");
    expect(controller.signal.aborted).toBe(false);
    const laneCount = invoke.mock.calls.length;
    const stepCount = stepsSeen.mock.calls.length;
    const denied = withOrgScope("o7", () => point.suspend(device.handle, controller.signal));
    await expect(denied).rejects.toBeInstanceOf(IsolatedRpcError);
    await expect(denied).rejects.toMatchObject({ code: "refused" });
    expect(invoke).toHaveBeenCalledTimes(laneCount);
    expect(stepsSeen).toHaveBeenCalledTimes(stepCount);
    await expect(
      lanes.invoke("device-provider.list", [], {
        mode: "org",
        role: "worker",
        orgId: "o7",
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    const reread = bound("report");
    expect(await withOrgScope("o7", () => invokeDeviceFixture(point, reread, device))).toEqual(
      report,
    );
    released(reread);
    expect([...children].some((child) => child.pid === pid)).toBe(true);
    await expect(point.report(device, controller.signal)).rejects.toThrow();
    const lower = { epoch: "e7", revision: 2, outsideSandbox: false, hostServices: false } as const;
    const receiver = capture("local", ["lowerCeiling"]);
    const gateway = {
      ...route,
      requestId: () => "r15",
      answerMarginMs: 1000,
      queuedAt: 1999999984900,
      now: () => 1999999985000,
      current: async () => route,
      send: vi.fn(async (wire: string, _signal: AbortSignal) => receiver.receiveJson(wire)),
    };
    const io = { ceiling: lower, gateway, timeoutMs: 10000 };
    const call = bound("lowerCeiling");
    const beforeLower = invoke.mock.calls.length;
    const ack = await withOrgScope("o7", () =>
      invokeDeviceFixture(point, call, device, { lower, io }),
    );
    expect(ack).toEqual(lower);
    expect(gateway.send).toHaveBeenCalledOnce();
    released(call);
    expect(stepsSeen).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.slice(beforeLower).map(([id]) => id)).toEqual([
      "device-provider.lowerCeiling",
    ]);
    receiver.done();
    // Services: an advertised method is one broker step, a stop takes the control path.
    // An optional method the child does not advertise stays absent on the host.
    for (const absent of ["stopHostService"] as const) expect(point[absent]).toBeUndefined();
    const service = { h: device.handle, name: "demo.echo" };
    async function serviceCall(
      method: "serviceStatus" | "stopService",
      step: "status" | "stopService",
      id: string,
    ) {
      const machine = capture("local", [step]);
      const route = {
        ...gateway,
        requestId: () => id,
        send: vi.fn(async (wire: string, _signal: AbortSignal) => machine.receiveJson(wire)),
      };
      const attempt = bound(method);
      const before = stepsSeen.mock.calls.length;
      const value = await withOrgScope("o7", () =>
        invokeIsolatedDevice(point, attempt, { method, args: service } as never, {
          gateway: route,
          timeoutMs: 10000,
        }),
      );
      released(attempt);
      machine.done();
      expect(route.send).toHaveBeenCalledOnce();
      return { value, brokered: stepsSeen.mock.calls.slice(before).map(([m]) => m) };
    }
    // Only the kernel method can select a control slot. A service named demo.kill is still ordinary.
    const releases: (() => void)[] = [];
    try {
      while (options.quota.hasCall("unary", "standard"))
        releases.push(options.quota.call("unary", "standard"));
      const ordinary = vi.spyOn(options.quota, "call");
      const disguised = bound("serviceStatus");
      const fakeSend = vi.fn();
      await expect(
        withOrgScope("o7", () =>
          invokeIsolatedDevice(
            point,
            disguised,
            { method: "serviceStatus", args: { ...service, name: "demo.kill" } },
            { gateway: { ...gateway, send: fakeSend }, timeoutMs: 10000 },
          ),
        ),
      ).rejects.toThrow("Device provider failed");
      expect(ordinary.mock.results).toMatchObject([
        { type: "throw", value: { reason: "call_limit" } },
      ]);
      ordinary.mockRestore();
      expect(fakeSend).not.toHaveBeenCalled();
      released(disguised);

      const tag = "01d1a949-e568-7000-8000-000000000008";
      const target = capture("local", ["kill"]);
      const kill = bound("kill");
      // Hold every ordinary org preflight as well, independently of unary saturation.
      for (let i = 0; i < options.quota.limits().preflightsPerOrg; i++) {
        const slot = options.quota.admitPreflight(
          "o7",
          "gateway",
          false,
          `ordinary-${i}`,
          undefined,
          undefined,
          false,
        );
        if (typeof slot !== "function") throw Error("Expected an immediate ordinary preflight");
        releases.push(slot);
      }
      // A single serving lane still has room for another org's control preflight.
      capacity = { ...STANDARD_CAPACITY, servingLanes: 1 };
      const flood = () =>
        options.quota.admitDevicePreflight("device-provider.stopTree", "stopTree", "rev", "other");
      releases.push(flood());
      // Keep any incorrectly admitted excess work live so the other org must compete with it.
      try {
        releases.push(flood());
      } catch (error) {
        expect(error).toMatchObject({ reason: "preflight_limit", limit: "org" });
      }
      const beforeControls = stepsSeen.mock.calls.length;
      const receipt = await withOrgScope("o7", () =>
        invokeIsolatedDevice(
          point,
          kill,
          { method: "kill", args: { h: device.handle, tags: [tag] } },
          {
            gateway: {
              ...gateway,
              requestId: () => "r9",
              send: async (wire) => target.receiveJson(wire),
            },
            timeoutMs: 10000,
          },
        ),
      );
      expect(receipt).toMatchObject({ killed: [tag], stopped: [tag] });
      expect((await serviceCall("stopService", "stopService", "r21")).value).toBeNull();
      expect(stepsSeen.mock.calls.slice(beforeControls).map(([m]) => m)).toEqual([
        "broker.device.control",
        "broker.device.control",
      ]);
      target.done();
      released(kill);
    } finally {
      capacity = STANDARD_CAPACITY;
      for (const release of releases) release();
    }
    expect(await serviceCall("serviceStatus", "status", "r22")).toEqual({
      value: {
        name: "demo.echo",
        state: "stopped",
        startedAt: null,
        stateDir: "/state",
        codeDir: "/code",
      },
      brokered: ["broker.device.step"],
    });
    expect(await serviceCall("stopService", "stopService", "r21")).toEqual({
      value: null,
      brokered: ["broker.device.control"],
    });
    // Refused before any lane call: no bound call, a call for another method, another handle.
    const serviceLanes = invoke.mock.calls.length;
    const unbound = withOrgScope("o7", () =>
      point.serviceStatus?.(device.handle, "demo.echo", controller.signal),
    );
    await expect(unbound).rejects.toMatchObject({ code: "refused" });
    for (const [method, args] of [
      ["stopService", service],
      ["serviceStatus", { ...service, h: { id: "other" } }],
    ] as const) {
      const attempt = bound("serviceStatus");
      await expect(
        withOrgScope("o7", () =>
          invokeIsolatedDevice(point, attempt, { method, args } as never, {
            gateway,
            timeoutMs: 10000,
          }),
        ),
      ).rejects.toMatchObject({ code: "refused" });
      released(attempt);
    }
    expect(invoke).toHaveBeenCalledTimes(serviceLanes);
    // Streams: the child relays the open step only; the host holds the stream afterwards.
    const target = { h: device.handle, target: { service: "demo.echo" } };
    const opened: ReturnType<typeof machineStream>[] = [];
    const streamRoute = {
      ...gateway,
      openStream: vi.fn(async (_id: string, _target: unknown, opts: { signal: AbortSignal }) => {
        if (pendingOpen) {
          // Never ready: the open waits until it is cancelled.
          await new Promise((resolve) => opts.signal.addEventListener("abort", resolve));
          throw opts.signal.reason;
        }
        const m = machineStream();
        opened.push(m);
        return m.stream;
      }),
    };
    let pendingOpen = false;
    const streamIo = { gateway: streamRoute, timeoutMs: 10000 };
    const held = () => heldDeviceStreams(options.quota);
    async function openStream(attempt = bound("openStream")) {
      return withOrgScope("o7", () =>
        invokeIsolatedDevice(
          point,
          attempt,
          { method: "openStream", args: target } as never,
          streamIo,
        ),
      ) as Promise<DeviceStream>;
    }
    const stepsBefore = stepsSeen.mock.calls.length;
    const streamCall = bound("openStream");
    const stream = await openStream(streamCall);
    expect(stepsSeen.mock.calls.slice(stepsBefore).map(([m]) => m)).toEqual(["broker.device.step"]);
    // The open released its child slot; the stream is counted for its lane and org instead.
    expect(options.quota.admission.reserved("stream")).toBe(0);
    expect(held()).toEqual({ lanes: 1, orgs: 1 });
    expect(streamCall.dispose).not.toHaveBeenCalled();
    const [machine] = opened;
    if (!machine) throw Error("No machine stream");
    await stream.send(Uint8Array.of(1, 2));
    expect(machine.sent).toEqual([Uint8Array.of(1, 2)]);
    machine.push(Uint8Array.of(3));
    const reader = stream.messages[Symbol.asyncIterator]();
    expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(3) });
    stream.close("done");
    expect(await stream.closed).toEqual({ reason: "done" });
    expect(machine.stream.close).toHaveBeenCalledOnce();
    released(streamCall);
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    // A changed grant epoch fails the next step's authority check and closes the stream.
    const epochCall = bound("openStream");
    const changed = await openStream(epochCall);
    active = false;
    await expect(changed.send(Uint8Array.of(1))).rejects.toThrow();
    await changed.closed;
    active = true;
    released(epochCall);
    // A caller abort closes the stream and its machine side.
    const own = new AbortController();
    const ownLink = linkSignals([own.signal]);
    const aborting = {
      ...detached(),
      signal: ownLink.signal,
      dispose: vi.fn(() => ownLink.abort()),
    };
    const cancelled = await openStream(aborting);
    own.abort();
    await cancelled.closed;
    expect(opened.at(-1)?.stream.close).toHaveBeenCalledOnce();
    expect(aborting.dispose).toHaveBeenCalledOnce();
    expect(getEventListeners(own.signal, "abort")).toHaveLength(0);
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    // Closed before ready: the cancelled open leaves no stream, slot or reservation.
    pendingOpen = true;
    const early = new AbortController();
    const earlyLink = linkSignals([early.signal]);
    const unready = {
      ...detached(),
      signal: earlyLink.signal,
      dispose: vi.fn(() => earlyLink.abort()),
    };
    const pendingStream = openStream(unready);
    await vi.waitFor(() => expect(streamRoute.openStream).toHaveBeenCalledTimes(opened.length + 1));
    early.abort();
    await expect(pendingStream).rejects.toThrow();
    pendingOpen = false;
    expect(unready.dispose).toHaveBeenCalledOnce();
    expect(getEventListeners(early.signal, "abort")).toHaveLength(0);
    // The child's lane call unwinds after the caller stopped waiting.
    await vi.waitFor(() => expect(options.quota.admission.reserved("stream")).toBe(0));
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    // The org cap refuses before any lane call or machine open.
    const limits = options.quota.limits();
    const full = Array.from(
      { length: limits.maxLanesPerGroup * limits.standardStreamsPerLane },
      () => reserveOrgStream(options.quota, limits, "o7"),
    );
    const capped = bound("openStream");
    const lanesBefore = invoke.mock.calls.length;
    const opensBefore = streamRoute.openStream.mock.calls.length;
    await expect(openStream(capped)).rejects.toThrow();
    released(capped);
    expect(invoke).toHaveBeenCalledTimes(lanesBefore);
    expect(streamRoute.openStream).toHaveBeenCalledTimes(opensBefore);
    for (const free of full) free();
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    // The lane cap is reserved before the open step too: an open over it never reaches the
    // machine, and the stream already held keeps its slot.
    const keep = linkSignals([new AbortController().signal]);
    const first = { ...detached(), signal: keep.signal, dispose: vi.fn(() => keep.abort()) };
    const holding = await openStream(first);
    capacity = { ...STANDARD_CAPACITY, standardStreamsPerLane: 1 };
    const overLane = bound("openStream");
    const opensAtCap = streamRoute.openStream.mock.calls.length;
    await expect(openStream(overLane)).rejects.toThrow();
    capacity = STANDARD_CAPACITY;
    released(overLane);
    expect(streamRoute.openStream).toHaveBeenCalledTimes(opensAtCap);
    expect(held()).toEqual({ lanes: 1, orgs: 1 });
    // A machine that ends the stream on its own releases both slots without any read.
    opened.at(-1)?.end("exited");
    expect(await holding.closed).toEqual({ reason: "closed" });
    released(first);
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    // A stream may not outlive the unary call budget: refused before any lane call or open.
    const long = { ...bound("openStream"), parentDeadline: performance.now() + 120_000 };
    const lanesBeforeLong = invoke.mock.calls.length;
    const opensBeforeLong = streamRoute.openStream.mock.calls.length;
    await expect(openStream(long)).rejects.toThrow();
    released(long);
    expect(invoke).toHaveBeenCalledTimes(lanesBeforeLong);
    expect(streamRoute.openStream).toHaveBeenCalledTimes(opensBeforeLong);
    // A bound stream (a minted viewer binding) lives to its binding's expiry and the marker
    // margin: past the unary budget is admitted, past the binding is refused before any lane call.
    const viewerBinding = (expiresAt: number) =>
      mintStreamBinding({
        ticketHash: "t".repeat(64),
        orgId: "o7",
        accountId: "a7",
        conversationId: "c7",
        rootConversationId: "c7",
        deviceId: "d7",
        provider: fixture.name,
        service: "demo.echo",
        holdToken: "holder",
        connectionId: "conn-7",
        expiresAt,
        maxBytes: 1 << 20,
        holdLive: async () => true,
        connectionLive: () => true,
      });
    const within = viewerBinding(performance.now() + 120_000);
    const boundLong = {
      ...bound("openStream"),
      stream: within,
      parentDeadline: within.expiresAt + BOUND_STREAM_MARKER_MARGIN_MS / 2,
    };
    const admitted = await openStream(boundLong);
    admitted.close("done");
    await admitted.closed;
    released(boundLong);
    expect(held()).toEqual({ lanes: 0, orgs: 0 });
    const lapsed = viewerBinding(performance.now() + 120_000);
    const pastBinding = {
      ...bound("openStream"),
      stream: lapsed,
      parentDeadline: lapsed.expiresAt + BOUND_STREAM_MARKER_MARGIN_MS + 1000,
    };
    const lanesBeforeBound = invoke.mock.calls.length;
    const opensBeforeBound = streamRoute.openStream.mock.calls.length;
    await expect(openStream(pastBinding)).rejects.toThrow();
    released(pastBinding);
    expect(invoke).toHaveBeenCalledTimes(lanesBeforeBound);
    expect(streamRoute.openStream).toHaveBeenCalledTimes(opensBeforeBound);
    // A withheld or tampered open receipt leaves the outcome unknown: the machine stream is
    // closed and nothing is held.
    const relay = lanes.invoke.bind(lanes);
    for (const reply of [undefined, { method: "openStream", receipt: "tampered" }]) {
      invoke.mockImplementationOnce(async (id, args, scope) => {
        await relay(id, args, scope);
        return reply;
      });
      const attempt = bound("openStream");
      const opensBefore = opened.length;
      await expect(openStream(attempt)).rejects.toBeInstanceOf(SandboxOperationOutcomeUnknownError);
      released(attempt);
      expect(opened).toHaveLength(opensBefore + 1);
      expect(opened.at(-1)?.stream.close).toHaveBeenCalledOnce();
      expect(held()).toEqual({ lanes: 0, orgs: 0 });
    }
    // A failed open keeps its kind: offline and elsewhere are definite, a lost answer stays
    // unknown. None of them holds anything.
    for (const [failure, kind] of [
      [new DeviceOfflineError("d7"), DeviceOfflineError],
      [new DialInStreamElsewhereError("d7"), DialInStreamElsewhereError],
      [new DialInAnswerTimeoutError(10000), DialInAnswerTimeoutError],
    ] as const) {
      streamRoute.openStream.mockRejectedValueOnce(failure);
      const attempt = bound("openStream");
      await expect(openStream(attempt)).rejects.toBeInstanceOf(kind);
      released(attempt);
      expect(held()).toEqual({ lanes: 0, orgs: 0 });
      expect(options.quota.admission.reserved("stream")).toBe(0);
    }
    invoke.mockClear();
    for (const method of Object.keys(point).filter(
      (key) => !["declarations", "dialIn", "report", "lowerCeiling"].includes(key),
    )) {
      await expect(Reflect.apply(Reflect.get(point, method), point, [])).rejects.toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(gateway.send).toHaveBeenCalledOnce();
    const badCall = async (overrides: Partial<BoundDeviceCall>) => {
      const invalid = { ...bound("report"), ...overrides };
      await expect(
        withOrgScope("o7", () => invokeDeviceFixture(point, invalid, device)),
      ).rejects.toThrow();
      released(invalid);
    };
    for (const wrong of [
      { orgId: "other" },
      { provider: "other" },
      { instanceId: "other" },
      { revision: "old" },
      { parentDeadline: NaN },
    ])
      await badCall(wrong);
    active = false;
    await badCall({});
    active = true;
    expect(invoke).not.toHaveBeenCalled();
    const fail = async () => {
      const attempt = bound("lowerCeiling");
      await expect(
        withOrgScope("o7", () => invokeDeviceFixture(point, attempt, device, { lower, io })),
      ).rejects.toThrow();
      released(attempt);
    };
    async function projected() {
      const reply = await stepsSeen.mock.results.at(-1)?.value;
      expect(reply).toMatchObject({ ok: false });
      expect(projection.mock.results.some((r) => r.value === reply.error)).toBe(true);
      expect(JSON.stringify(reply)).not.toContain("HOST_SENTINEL");
    }
    const actual = lanes.invoke.bind(lanes);
    for (const index of [0, 1]) {
      invoke.mockImplementationOnce((id, args, scope) =>
        actual(
          id,
          () => {
            const payload = [...(typeof args === "function" ? args() : args)];
            payload[index] = index === 0 ? "wrong-ticket" : { method: "exec" };
            return payload;
          },
          scope,
        ),
      );
      const before = stepsSeen.mock.calls.length;
      await fail();
      expect(stepsSeen.mock.calls.length).toBe(before + 1);
      await projected();
    }
    expect(gateway.send).toHaveBeenCalledOnce();
    for (const invalid of [
      { epoch: "e8" },
      { revision: 1 },
      { outsideSandbox: true },
      { hostServices: true },
    ]) {
      gateway.send.mockImplementationOnce(async (wire) => {
        const receipt = capture("local", ["lowerCeiling"]).receiveJson(wire);
        return { ...(receipt as object), body: { ok: true, result: { ...lower, ...invalid } } };
      });
      await fail();
    }
    const notSent = bound("lowerCeiling");
    gateway.send.mockRejectedValueOnce(new DeviceRequestNotSentError("HOST_SENTINEL"));
    await expect(
      withOrgScope("o7", () => invokeDeviceFixture(point, notSent, device, { lower, io })),
    ).rejects.toBeInstanceOf(DeviceRequestNotSentError);
    released(notSent);
    const projectedResult = await stepsSeen.mock.results.at(-1)?.value;
    expect(projectedResult).toMatchObject({
      ok: true,
      value: { ok: false, error: { kind: "notSent" } },
    });
    expect(JSON.stringify(projectedResult)).not.toContain("HOST_SENTINEL");
    if (projectedResult?.ok)
      expect(
        projection.mock.results.some(
          (r) => r.value === (projectedResult.value as { error: unknown }).error,
        ),
      ).toBe(true);
    // Even a plausible child response must match the exact independent receipt.
    invoke.mockImplementationOnce(async (id, args, scope) => {
      await actual(id, args, scope);
      return { method: "lowerCeiling", ok: true, value: { ...lower, revision: 3 } };
    });
    gateway.send.mockImplementationOnce(async (wire) =>
      capture("local", ["lowerCeiling"]).receiveJson(wire),
    );
    await fail();
    expect(await stepsSeen.mock.results.at(-1)?.value).toMatchObject({
      ok: true,
      value: { ok: true, value: lower },
    });
    const raw = Error("HOST_SENTINEL_MESSAGE", { cause: Error("HOST_SENTINEL_CAUSE") });
    raw.stack = "HOST_SENTINEL_STACK";
    gateway.send.mockRejectedValueOnce(raw);
    await fail();
    await projected();
    const sent = deferred<AbortSignal>();
    const wait = deferred<unknown>();
    gateway.send.mockImplementationOnce(async (_wire, signal) => {
      sent.resolve(signal);
      return wait.promise;
    });
    const pending = fail();
    const transport = await sent.promise;
    authority.abort();
    await pending;
    expect(transport.aborted).toBe(true);
    wait.resolve(undefined);
    expect(report).toMatchObject({ description: { en: "d7" }, revision: String(pid) });
  } finally {
    vi.restoreAllMocks();
    controller.abort();
    await adapter?.dispose?.(ctx);
    for (const child of children) child.kill();
    await rm(root, { recursive: true, force: true });
    await rm(missingRoot, { recursive: true, force: true });
  }
});
function fixtureProviderFlags() {
  return {
    owner: true,
    outsideSandbox: true,
    privateHosts: true,
    egressAllowlist: false,
    hostServices: false,
  };
}

function machineStream() {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let settle!: (value: { reason: string }) => void;
  const closed = new Promise<{ reason: string }>((resolve) => {
    settle = resolve;
  });
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    settle({ reason });
    wake?.();
  };
  const sent: Uint8Array[] = [];
  const stream: DeviceStream = {
    send: vi.fn(async (message: Uint8Array) => {
      sent.push(Uint8Array.from(message));
    }),
    close: vi.fn((reason?: string) => end(reason ?? "closed")),
    closed,
    messages: (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift() as Uint8Array;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
  };
  return {
    stream,
    sent,
    push(message: Uint8Array) {
      queue.push(message);
      wake?.();
    },
    /** The machine side closes the stream (the service exited). */
    end,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
