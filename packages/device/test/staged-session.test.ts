import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxExecutionRef } from "@capybara-hq/plugin-sdk";
import type { DeviceHello, DeviceResponse } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createStagedSessionState, drainStagedSession, serveStagedSession } from "../src/client.js";
import type { InstanceBinder } from "../src/exec/instance-binding.js";
import { createMacOperationBackend } from "../src/exec/mac-operation-backend.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import {
  PROGRAM_RUN_ID,
  type StagedMachineControl,
  StagedSessionStates,
} from "../src/staged-session.js";
import {
  cancelFrame,
  readMachineFrame,
  readyFrame,
  requestFrame,
  stagedHello,
} from "./dial-in-wire.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
const signal = () => AbortSignal.timeout(10000);
async function fixture(
  negotiate = true,
  bound = true,
  opts: {
    state?: ReturnType<typeof createStagedSessionState>;
    binder?: (b: { backend: unknown; handle: { id: string } }) => InstanceBinder;
    /** The effective frame capacity the kernel's `ready` names (default the credential's). */
    readyCap?: number;
    generation?: string;
    /** The machine lifecycle (`create` / `stop`); absent: unsupported. */
    machine?: StagedMachineControl;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-output-session-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const roots = {
    workspace: join(root, "work"),
    skills: join(root, "skills"),
    tmp: join(root, "tmp"),
  };
  await Promise.all(Object.values(roots).map((p) => mkdir(p)));
  let now = 1,
    emit: MacWorkerRequest["onOutput"],
    finish!: () => void;
  const cancelled = vi.fn(),
    launched = vi.fn();
  const result = { stdout: "", stderr: "", exitCode: 0, timedOut: false, truncated: false };
  const backend = await createMacOperationBackend(
    {
      deviceId: "d",
      instanceGeneration: opts.generation ?? "g",
      stateDir: root,
      roots,
      pythonPath: "/usr/bin/python3",
      readOwnerCeiling: async () => ({
        revision: "r",
        outsideSandbox: true,
        network: "allowlist",
        roots,
        projectReach: "machine",
        allowedDomains: [],
        projectPaths: [],
        secretAndStateDenies: [],
        otherConnectionDenies: [],
        unreadableConnections: [],
        mountReexposedDenies: [],
        mountReexposureProblem: null,
        restrictedDeniedReadRoots: [],
        preparation: {
          skillsRoot: roots.skills,
          attachmentsBase: join(roots.workspace, "attachments"),
        },
      }),
    },
    {
      platform: "darwin",
      restrictedSupported: opts.generation !== undefined,
      now: () => now,
      watch: () => () => {},
      startWorker: async (r) => {
        await r.beforeLaunch();
        await r.onLaunch({ pid: 123, token: "owned-fixture-worker" });
        launched();
        // a native operation completes at once; the background task runs until finish()
        if (r.kind === "native")
          return {
            ready: Promise.resolve(),
            completion: Promise.resolve(null),
            cancel: async () => {},
          };
        emit = r.onOutput;
        return {
          ready: Promise.resolve(),
          completion: new Promise((resolve) => {
            finish = () => resolve(result);
          }),
          cancel: async () => {
            cancelled();
            finish();
          },
        };
      },
    },
  );
  const handle = { id: "d" };
  const scope = {
    operationId: "op",
    admitBeforeMs: 1000,
    deviceId: "d",
    rootConversationId: "r",
    profileRevision: 1,
    ceilingRevision: "c",
    profile: "full-access" as const,
    actor: { accountId: "a", conversationId: "r" },
    tag: "op",
    filesystem: { kind: "device" as const },
    network: { kind: "environment" as const },
  };
  const ref = await backend
    .forExecution({ operationId: "op", orgNetwork: { kind: "open-public", hosts: [] } })
    .background.start(handle, scope, {
      command: "fixture",
      timeoutMs: 10000,
      maxOutputBytes: 4,
      taskId: "task",
      outputPath: join(roots.tmp, "task.out"),
      retainUntilMs: 2000,
      signal: signal(),
    });
  cleanups.push(async () => {
    finish();
    await backend.background.stop(handle, ref, { graceMs: 0, signal: signal() });
  });
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (typeof address === "string" || !address) throw Error();
  cleanups.push(async () => {
    for (const c of server.clients) c.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });
  let id = 0;
  const answers = new Map<string, (r: DeviceResponse) => void>();
  // every response the kernel side received, in order, with the connection it arrived on
  const responses: { connection: number; res: DeviceResponse }[] = [];
  let connections = 0;
  const open = async () => {
    const accepted = once(server, "connection");
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(client, "open");
    const [socket] = (await accepted) as [WebSocket];
    const connection = ++connections;
    socket.on("message", (raw) => {
      const f = readMachineFrame(raw.toString(), 69632);
      if (f.type === "hello" && negotiate)
        socket.send(readyFrame(`connection-${connection}`, opts.readyCap ?? 69632));
      else if (f.type === "res") {
        responses.push({ connection, res: f.res });
        answers.get(f.res.id)?.(f.res);
      }
    });
    return { client, socket };
  };
  let { client, socket } = await open();
  const body: DeviceHello = {
    mode: "os",
    roots,
    sessionIsolation: false,
    permissionSupport: {
      version: 2,
      restricted: null,
      boundary: "operation",
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: false,
      background: false,
    },
    ownerCeiling: {
      version: 3,
      sequence: 0,
      projectReach: "workspace",
      revision: "r",
      outsideSandbox: false,
      network: "allowlist",
      allowedDomains: [],
    },
    instanceGeneration: opts.generation ?? "g",
    ...(opts.generation !== undefined && { features: ["projectReach"] }),
    ...(!bound && {
      instanceGeneration: null,
      permissionSupport: {
        version: 2,
        restricted: null,
        boundary: "operation",
        network: { openPublic: false, allowlist: false, perOperationHosts: false },
        outsideSandbox: false,
        background: false,
        unavailableReason: "Instance binding pending",
      },
    }),
  };
  const hello = stagedHello(body);
  let state = opts.state ?? createStagedSessionState({ graceMs: 10000 });
  const binder = opts.binder?.({ backend, handle });
  let session = serveStagedSession(
    client,
    hello,
    { maxFrameBytes: 69632 },
    backend,
    handle,
    state,
    binder,
    undefined,
    opts.machine,
  );
  if (negotiate) await expect.poll(() => session.ready()).toBeDefined();
  const request = (op: string, args: unknown, deadlineMs = 10000, key = String(++id)) => {
    const response = new Promise<DeviceResponse>((resolve) => answers.set(key, resolve));
    socket.send(requestFrame(key, op, args, deadlineMs));
    return { key, response };
  };
  return {
    backend,
    handle,
    ref,
    roots,
    get state() {
      return state;
    },
    get client() {
      return client;
    },
    get socket() {
      return socket;
    },
    get session() {
      return session;
    },
    responses,
    /** Closes the device's socket (a network blip); the session state survives. */
    disconnect: async () => {
      const closed = once(client, "close");
      client.close();
      await closed;
    },
    /** Opens a new socket served with the same (or the given) session state and waits for ready. */
    reconnect: async (next = state) => {
      state = next;
      ({ client, socket } = await open());
      session = serveStagedSession(
        client,
        hello,
        { maxFrameBytes: 69632 },
        backend,
        handle,
        state,
        binder,
      );
      await expect.poll(() => session.ready()).toBeDefined();
    },
    request,
    cancelled,
    launched,
    emit: async (b: Buffer) => emit?.(b, "stdout"),
    finish: () => finish(),
    expire: () => {
      now = 2001;
    },
  };
}
it("real session dispatch reads adjacent retained ranges, terminal data and expiry without new execution", async () => {
  const f = await fixture();
  for (const method of ["operation", "prepare", "browse"] as const)
    vi.spyOn(f.backend, method).mockImplementation(async () => {
      throw Error("No native/provisioning factory during output reads");
    });
  const bytes = Buffer.alloc(150000, 67);
  for (let p = 0; p < bytes.length; p += 65536) await f.emit(bytes.subarray(p, p + 65536));
  const read = async (offset: number, maxBytes: number, ref: SandboxExecutionRef = f.ref) => {
    const r = await f.request("backgroundReadOutput", { ref, offset, maxBytes }).response;
    if (!r.ok) throw Error(r.error.message);
    return r.result as { dataB64: string; offset: number; nextOffset: number; totalBytes: number };
  };
  expect(await read(0, 0)).toEqual({
    dataB64: "",
    offset: 0,
    nextOffset: 0,
    totalBytes: bytes.length,
  });
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const r = await read(offset, 3072);
    parts.push(Buffer.from(r.dataB64, "base64"));
    expect(r.nextOffset).toBe(offset + (parts.at(-1)?.length ?? 0));
    offset = r.nextOffset;
  }
  expect(Buffer.concat(parts)).toEqual(bytes);
  f.finish();
  await expect
    .poll(() => f.backend.background.status(f.handle, f.ref, signal()))
    .toMatchObject({ state: "exited" });
  expect(await read(0, 2)).toMatchObject({ dataB64: "Q0M=" });
  expect(
    await f.request("backgroundReadOutput", {
      ref: { ...f.ref, instanceGeneration: "wrong" },
      offset: 0,
      maxBytes: 1,
    }).response,
  ).toMatchObject({ ok: false, error: { kind: "denied" } });
  f.expire();
  expect(
    await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 1 }).response,
  ).toMatchObject({ ok: true, result: { unavailable: "expired" } });
  expect(f.launched).toHaveBeenCalledTimes(1);
  expect(f.cancelled).not.toHaveBeenCalled();
});
it.each(["cancel", "deadline"])("%s aborts an in-flight read only", async (mode) => {
  const f = await fixture();
  let entered!: () => void, aborted!: () => void;
  const enteredPromise = new Promise<void>((r) => {
      entered = r;
    }),
    abortedPromise = new Promise<void>((r) => {
      aborted = r;
    });
  vi.spyOn(f.backend.background, "readOutput").mockImplementation(async (_h, _r, opts) => {
    entered();
    await new Promise<void>((_resolve, reject) => {
      opts.signal.addEventListener(
        "abort",
        () => {
          aborted();
          reject(opts.signal.reason);
        },
        { once: true },
      );
    });
    throw Error();
  });
  const call = f.request(
    "backgroundReadOutput",
    { ref: f.ref, offset: 0, maxBytes: 1 },
    mode === "deadline" ? 100 : 10000,
  );
  await enteredPromise;
  if (mode === "cancel") f.socket.send(cancelFrame(call.key));
  await abortedPromise;
  // an elapsed deadline is answered (outcome unknown), never left to the kernel's wait; a
  // cancel is the kernel giving up, so nothing is sent for it
  if (mode === "deadline")
    expect(await call.response).toMatchObject({
      ok: false,
      error: { kind: "unknown", message: expect.stringMatching(/deadline/) },
    });
  expect(await f.backend.background.status(f.handle, f.ref, signal())).toEqual({
    state: "running",
  });
  expect(f.cancelled).not.toHaveBeenCalled();
});
it("an operation that ignores its signal past the deadline is answered at the deadline, its late result dropped", async () => {
  const f = await fixture();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend.background, "readOutput").mockImplementation(async () => {
    await held;
    return { data: new Uint8Array(), offset: 0, nextOffset: 0, totalBytes: 0 };
  });
  const call = f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 1 }, 100);
  expect(await call.response).toMatchObject({ ok: false, error: { kind: "unknown" } });
  release();
  // the late result is never sent: one answer per request
  await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 0 }).response;
  expect(f.responses.filter((r) => r.res.id === call.key)).toHaveLength(1);
});
it("an overdue machine create is answered unknown at its deadline; a machine stop answers only when it ends", async () => {
  let finishCreate!: () => void;
  let finishStop!: () => void;
  let stopDeadline!: () => void;
  const stopDeadlinePassed = new Promise<void>((r) => {
    stopDeadline = r;
  });
  const machine: StagedMachineControl = {
    create: () =>
      new Promise((resolve) => {
        finishCreate = () => resolve({ roots: { workspace: "/w", skills: "/s", tmp: "/t" } });
      }),
    stop: (_reason, signal) =>
      new Promise<void>((resolve) => {
        finishStop = resolve;
        signal.addEventListener("abort", () => stopDeadline(), { once: true });
      }),
    stopped: vi.fn(),
  };
  const f = await fixture(true, true, { machine });
  const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, network: { kind: "allowlist", hosts: [] } };
  const create = f.request("create", { limits }, 100);
  expect(await create.response).toMatchObject({
    ok: false,
    error: { kind: "unknown", message: expect.stringMatching(/create within its deadline/) },
  });
  finishCreate();
  // a stop past its deadline gets no early answer: it is answered once it ends
  const stop = f.request("stop", { reason: "revoked" }, 100);
  await stopDeadlinePassed;
  // frames are ordered on the socket: an early stop answer would arrive before this read's
  await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 0 }).response;
  expect(f.responses.some((r) => r.res.id === stop.key)).toBe(false);
  finishStop();
  expect(await stop.response).toMatchObject({ ok: true });
  expect(f.responses.filter((r) => r.res.id === create.key)).toHaveLength(1);
});
it("refuses requests before ready and incoming frames above the credential's capacity", async () => {
  const f = await fixture(false);
  const closed = once(f.client, "close");
  f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 1 });
  expect((await closed)[0]).toBe(4400);
  expect(f.cancelled).not.toHaveBeenCalled();
  const g = await fixture();
  // valid JSON frames (a cancel padded with whitespace), so only the capacity check differs
  const padded = (bytes: number) => {
    const frame = JSON.stringify({ type: "cancel", id: "unknown" });
    return frame + " ".repeat(bytes - Buffer.byteLength(frame));
  };
  expect(JSON.parse(padded(69633))).toEqual({ type: "cancel", id: "unknown" });
  g.socket.send(padded(69632));
  const fits = await g.request("backgroundReadOutput", { ref: g.ref, offset: 0, maxBytes: 0 })
    .response;
  expect(fits).toMatchObject({ ok: true });
  expect(g.client.readyState).toBe(WebSocket.OPEN);
  const tooBig = once(g.client, "close");
  g.socket.send(padded(69633));
  expect((await tooBig)[0]).toBe(4400);
});
it("frames in both directions obey the effective capacity of ready when the kernel's is lower", async () => {
  const f = await fixture(true, true, { readyCap: 2048 });
  expect(f.session.ready()).toEqual({ connectionId: "connection-1", maxFrameBytes: 2048 });
  const bytes = Buffer.alloc(3072, 67);
  await f.emit(bytes);
  // an answer above 2048 bytes (but within the credential's 69632) becomes the fitted error
  const big = await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 3072 })
    .response;
  expect(big).toMatchObject({
    ok: false,
    error: { kind: "error", message: expect.stringMatching(/exceeds negotiated capacity/) },
  });
  const small = await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 16 })
    .response;
  expect(small).toMatchObject({ ok: true });
  expect(f.client.readyState).toBe(WebSocket.OPEN);
  // an incoming frame above the effective capacity closes the socket
  const frame = JSON.stringify({ type: "cancel", id: "unknown" });
  const closed = once(f.client, "close");
  f.socket.send(frame + " ".repeat(2049 - Buffer.byteLength(frame)));
  expect((await closed)[0]).toBe(4400);
});
it("a ready naming more capacity than this program announced closes the socket", async () => {
  const f = await fixture(false);
  const closed = once(f.client, "close");
  f.socket.send(readyFrame("c", 69633));
  expect((await closed)[0]).toBe(4400);
  expect(f.session.ready()).toBeUndefined();
});
it("answers an unbound instance and a duplicate request id without closing the socket", async () => {
  const unbound = await fixture(true, false);
  expect(
    await unbound.request("backgroundReadOutput", { ref: unbound.ref, offset: 0, maxBytes: 1 })
      .response,
  ).toMatchObject({ ok: false, error: { kind: "unsupported" } });
  expect(unbound.client.readyState).toBe(WebSocket.OPEN);
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend.background, "status").mockImplementation(async () => {
    await gate;
    return { state: "running" };
  });
  f.request("backgroundStatus", { ref: f.ref }, 10000, "dup");
  await expect.poll(() => f.backend.background.status).toHaveBeenCalledTimes(1);
  f.request("backgroundStatus", { ref: f.ref }, 10000, "dup");
  await expect
    .poll(() => f.responses.map((r) => r.res))
    .toEqual([expect.objectContaining({ id: "dup", ok: false, error: expect.anything() })]);
  expect(f.responses[0]?.res).toMatchObject({ error: { kind: "error" } });
  release();
  // the original request still gets its own answer
  await expect.poll(() => f.responses.length).toBe(2);
  expect(f.responses[1]?.res).toMatchObject({ id: "dup", ok: true, result: { state: "running" } });
  expect(f.client.readyState).toBe(WebSocket.OPEN);
});
it("a socket blip aborts in-flight reads only; other operations finish and answer after reconnect", async () => {
  const f = await fixture();
  const signals = new Map<string, AbortSignal>();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend.background, "readOutput").mockImplementation(async (_h, _r, opts) => {
    signals.set("read", opts.signal);
    await new Promise((_resolve, reject) =>
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true }),
    );
    throw Error("unreachable");
  });
  let statusCalls = 0;
  vi.spyOn(f.backend.background, "status").mockImplementation(async (_h, _r, signal) => {
    const n = ++statusCalls;
    signals.set(`status-${n}`, signal);
    if (n === 1) await gate;
    else
      await new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    return { state: "running" };
  });
  f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 1 }, 10000, "read");
  f.request("backgroundStatus", { ref: f.ref }, 10000, "status-done");
  f.request("backgroundStatus", { ref: f.ref }, 10000, "status-cancelled");
  await expect.poll(() => signals.size).toBe(3);
  await f.disconnect();
  // the read was sized for the old connection: aborted; the other operations keep running
  await expect.poll(() => signals.get("read")?.aborted).toBe(true);
  expect(signals.get("status-1")?.aborted).toBe(false);
  expect(signals.get("status-2")?.aborted).toBe(false);
  // finished while no socket is open: held for the grace
  release();
  await f.reconnect();
  await expect
    .poll(() => f.responses.map((r) => [r.connection, r.res.id, r.res.ok]))
    .toEqual([[2, "status-done", true]]);
  // a cancel sent on the new socket reaches the operation started on the old one
  f.socket.send(cancelFrame("status-cancelled"));
  await expect.poll(() => signals.get("status-2")?.aborted).toBe(true);
  expect(f.cancelled).not.toHaveBeenCalled();
});

it("graceful drain after the start RPC ended refuses new admissions, serves exact controls and waits for the task", async () => {
  const f = await fixture();
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  let done = false;
  void drain.then(() => {
    done = true;
  });
  // a fresh admission is refused by the supervisor (pre-effect, typed)
  const fresh = await f.request("writeFile", {
    scope: writeScope("write-fresh"),
    path: join(f.roots.workspace, "fresh.txt"),
    dataB64: "",
  }).response;
  expect(fresh).toMatchObject({ ok: false, error: { kind: "unsupported" } });
  expect(!fresh.ok && fresh.error.message).toMatch(/draining/);
  const status = await f.request("backgroundStatus", { ref: f.ref }).response;
  expect(status).toMatchObject({ ok: true, result: { state: "running" } });
  // the acknowledged task keeps the drain open; its start RPC ended long ago and is not killed
  expect(done).toBe(false);
  expect(f.cancelled).not.toHaveBeenCalled();
  f.finish();
  expect(await drain).toEqual({ drained: true });
});

it("a drain timeout reports the pending owners and the session stays draining", async () => {
  const f = await fixture();
  const giveUp = new AbortController();
  const drain = drainStagedSession(f.state, f.backend, giveUp.signal);
  await new Promise<void>((r) => setImmediate(r));
  giveUp.abort(new Error("drain timeout"));
  expect(await drain).toEqual({
    drained: false,
    pending: { requests: 0, workers: 1, cancellations: 0, collectors: 1, persistence: 0 },
  });
  // a timed-out drain is never reused: new admissions stay refused, exact controls stay served
  const stop = await f.request("backgroundStop", { ref: f.ref, graceMs: 0 }).response;
  expect(stop).toMatchObject({ ok: true, result: { outcome: "stopped" } });
  expect(f.state.draining).toBe(true);
});

const writeScope = (operationId: string) => ({
  operationId,
  admitBeforeMs: 1000,
  deviceId: "d",
  rootConversationId: "r",
  profileRevision: 1,
  ceilingRevision: "c",
  profile: "full-access" as const,
  actor: { accountId: "a", conversationId: "r" },
  tag: operationId,
  filesystem: { kind: "device" as const },
  network: { kind: "environment" as const },
});

it("a dial-in operation acknowledges only the reach grant for its bound generation", async () => {
  const f = await fixture(true, true, { generation: "7" });
  const scope = {
    ...writeScope("reach-ack"),
    filesystem: { kind: "scoped", projectRoot: null, writeRoots: [f.roots.workspace] },
    network: { kind: "none" },
  };
  const path = join(f.roots.workspace, "marker.txt");
  const valid = { ceiling: "workspace", instanceGeneration: "7" };
  const response = await f.request("stat", { scope: { ...scope, projectReach: valid }, path })
    .response;
  expect(response, JSON.stringify(response)).toMatchObject({ ok: true, projectReach: valid });

  const launches = f.launched.mock.calls.length;
  const stale = await f.request("stat", {
    scope: { ...scope, projectReach: { ...valid, instanceGeneration: "6" } },
    path,
  }).response;
  expect(stale).toMatchObject({ ok: false, error: { kind: "denied" } });
  expect(stale).not.toHaveProperty("projectReach");
  expect(f.launched.mock.calls.length).toBe(launches);
});

it("a journaled native write whose answer was lost is recovered by its retry during drain (review I1)", async () => {
  const f = await fixture();
  const args = {
    scope: writeScope("write-1"),
    path: join(f.roots.workspace, "a.txt"),
    dataB64: Buffer.from("x").toString("base64"),
  };
  // the device ran and journalled it; the kernel never received this answer
  expect(await f.request("writeFile", args).response).toMatchObject({ ok: true });
  const launches = f.launched.mock.calls.length;
  void drainStagedSession(f.state, f.backend, new AbortController().signal);
  // the kernel's same-identity retry is recovery, not a new admission
  expect(await f.request("writeFile", args).response).toMatchObject({ ok: true });
  expect(f.launched.mock.calls.length).toBe(launches);
  const fresh = await f.request("writeFile", { ...args, scope: writeScope("write-2") }).response;
  expect(fresh).toMatchObject({ ok: false, error: { kind: "unsupported" } });
  expect(f.launched.mock.calls.length).toBe(launches);
  f.finish();
});

it("a request still in flight when the owned work settles keeps the drain open, not pending (review I2)", async () => {
  const f = await fixture();
  const status = f.backend.background.status.bind(f.backend.background);
  let entered!: () => void;
  const inStatus = new Promise<void>((r) => {
    entered = r;
  });
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend.background, "status").mockImplementation(async (h, ref, signal) => {
    entered();
    await released;
    return status(h, ref, signal);
  });
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  let report: unknown;
  void drain.then((r) => {
    report = r;
  });
  const answer = f.request("backgroundStatus", { ref: f.ref }).response;
  await inStatus;
  f.finish();
  // the backend's ownership settles while the status request is still in flight
  await vi.waitFor(() =>
    expect(f.backend.lifecycle.ownership()).toEqual({
      workers: 0,
      cancellations: 0,
      collectors: 0,
      persistence: 0,
    }),
  );
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  expect(report).toBeUndefined();
  release();
  expect(await answer).toMatchObject({ ok: true });
  expect(await drain).toEqual({ drained: true });
});

/** Status requests that each wait for their own release, so they finish while no socket is open. */
function gatedStatus(f: Awaited<ReturnType<typeof fixture>>) {
  const gates = new Map<string, () => void>();
  const entered = new Set<string>();
  vi.spyOn(f.backend.background, "status").mockImplementation(async () => {
    const key = `s${entered.size + 1}`;
    entered.add(key);
    await new Promise<void>((r) => gates.set(key, r));
    return { state: "running" };
  });
  return {
    start: async (...keys: string[]) => {
      for (const key of keys) f.request("backgroundStatus", { ref: f.ref }, 10000, key);
      await expect.poll(() => keys.every((k) => gates.has(k))).toBe(true);
    },
    release: async (key: string) => {
      gates.get(key)?.();
      await expect.poll(() => f.state.running.has(key)).toBe(false);
    },
  };
}

it("a device that never reconnects holds at most the held-answer limit (rereview N1)", async () => {
  const f = await fixture(true, true, {
    state: createStagedSessionState({ graceMs: 10000, maxPending: 2 }),
  });
  const g = gatedStatus(f);
  await g.start("s1", "s2", "s3");
  await f.disconnect();
  for (const key of ["s1", "s2", "s3"]) await g.release(key);
  // the oldest held answer is dropped first
  expect([...f.state.pending.keys()]).toEqual(["s2", "s3"]);
  await f.reconnect();
  await expect
    .poll(() => f.responses.map((r) => [r.connection, r.res.id]))
    .toEqual([
      [2, "s2"],
      [2, "s3"],
    ]);
});

it("expired held answers are swept when the next one is held (rereview N1)", async () => {
  let now = 0;
  const f = await fixture(true, true, {
    state: createStagedSessionState({ graceMs: 1000, now: () => now }),
  });
  const g = gatedStatus(f);
  await g.start("s1", "s2");
  await f.disconnect();
  await g.release("s1");
  expect([...f.state.pending.keys()]).toEqual(["s1"]);
  now = 5000;
  await g.release("s2");
  expect([...f.state.pending.keys()]).toEqual(["s2"]);
});

it("the reconnect grace is required: no silent default of 0 (B-4)", async () => {
  expect(() => createStagedSessionState({} as never)).toThrow(/grace/);
  expect(() => createStagedSessionState({ graceMs: -1 })).toThrow(/grace/);
  expect(createStagedSessionState({ graceMs: 0 }).graceMs).toBe(0);
  const hello = stagedHello({} as DeviceHello);
  const backend = {} as Parameters<typeof serveStagedSession>[3];
  expect(() =>
    serveStagedSession(
      {} as WebSocket,
      hello,
      { maxFrameBytes: 1 },
      backend,
      { id: "d" },
      undefined as never,
    ),
  ).toThrow(/session state/);
});

it("session states are kept per credential; a change discards held answers (rereview N2)", async () => {
  const states = new StagedSessionStates();
  const cred = {
    url: "https://capybara.test",
    orgId: "o",
    deviceId: "d",
    credential: "secret-1",
    reconnectGraceSeconds: 10,
  };
  const first = states.for(cred);
  // the grace comes from the credential, and the same credential keeps its state
  expect(first.graceMs).toBe(10000);
  expect(states.for({ ...cred })).toBe(first);
  expect(first.identity).not.toContain("secret-1");
  const f = await fixture(true, true, { state: first });
  const g = gatedStatus(f);
  await g.start("s1", "s2");
  await f.disconnect();
  await g.release("s1");
  expect([...first.pending.keys()]).toEqual(["s1"]);
  const second = states.for({ ...cred, credential: "secret-2" });
  expect(second).not.toBe(first);
  expect(first.discarded).toBe(true);
  expect(first.pending.size).toBe(0);
  // an answer of the old credential finishing later is not held either
  await g.release("s2");
  expect(first.pending.size).toBe(0);
  // the old state never serves a socket again; returning to the old credential starts afresh
  expect(() =>
    serveStagedSession(
      f.client,
      stagedHello({} as DeviceHello),
      { maxFrameBytes: 1 },
      f.backend,
      f.handle,
      first,
    ),
  ).toThrow(/session state/);
  await f.reconnect(second);
  const fresh = await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 0 })
    .response;
  expect(fresh).toMatchObject({ ok: true });
  expect(f.responses.filter((r) => r.connection === 2).map((r) => r.res.id)).toEqual([fresh.id]);
  const back = states.for(cred);
  expect(back).not.toBe(first);
  expect(back.pending.size).toBe(0);
});

it("a draining session refuses bindInstance and still serves status, read, tail and stop (B4 M9)", async () => {
  const bind = vi.fn();
  const f = await fixture(true, true, {
    binder: (b) => ({ current: () => b, bind }) as unknown as InstanceBinder,
  });
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  const refused = await f.request("bindInstance", {
    instanceId: "d",
    instanceGeneration: "1700000000001",
    bindingId: "6f1e0a52-8f5b-4d5e-9a1c-1f0e2d3c4b51",
    expectedPreviousGeneration: null,
  }).response;
  expect(refused).toMatchObject({ ok: false, error: { kind: "unsupported" } });
  expect(!refused.ok && refused.error.message).toMatch(/draining/);
  expect(bind).not.toHaveBeenCalled();
  expect(await f.request("backgroundStatus", { ref: f.ref }).response).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  expect(
    await f.request("backgroundReadOutput", { ref: f.ref, offset: 0, maxBytes: 0 }).response,
  ).toMatchObject({ ok: true });
  expect(await f.request("backgroundTail", { ref: f.ref, maxBytes: 1 }).response).toMatchObject({
    ok: true,
  });
  expect(await f.request("backgroundStop", { ref: f.ref, graceMs: 0 }).response).toMatchObject({
    ok: true,
    result: { outcome: "stopped" },
  });
  expect(await drain).toEqual({ drained: true });
});

it("a socket still open when its credential's state is discarded admits nothing more (review I1)", async () => {
  const states = new StagedSessionStates();
  const cred = {
    url: "https://capybara.test",
    orgId: "o",
    deviceId: "d",
    credential: "secret-1",
    reconnectGraceSeconds: 10,
  };
  const f = await fixture(true, true, { state: states.for(cred) });
  const status = vi.spyOn(f.backend.background, "status");
  states.for({ ...cred, credential: "secret-2" });
  const closed = once(f.client, "close");
  f.request("backgroundStatus", { ref: f.ref });
  expect((await closed)[0]).toBe(4401);
  expect(status).not.toHaveBeenCalled();
  expect(f.responses).toEqual([]);
});

it("a request body for a removed policy op closes the socket with 4400 and reaches nothing", async () => {
  const f = await fixture();
  const closed = once(f.client, "close");
  f.request("policy", {
    opId: "op_1",
    remove: ["a.com"],
    source: { accountId: "a", accountName: "A", via: "web" },
  });
  expect((await closed)[0]).toBe(4400);
  expect(f.responses).toEqual([]);
});

it("the hello is the dial-in envelope around the device protocol body", async () => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (typeof address === "string" || !address) throw Error();
  cleanups.push(async () => {
    for (const c of server.clients) c.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const accepted = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const [socket] = (await accepted) as [WebSocket];
  const first = once(socket, "message");
  const body = {
    mode: "os",
    roots: { workspace: "/w", skills: "/s", tmp: "/t" },
    sessionIsolation: false,
    permissionSupport: {
      version: 2,
      restricted: null,
      boundary: "operation",
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: false,
      background: false,
      unavailableReason: "Instance binding pending",
    },
    ownerCeiling: {
      version: 3,
      sequence: 0,
      projectReach: "workspace",
      revision: "r",
      outsideSandbox: false,
      network: "allowlist",
      allowedDomains: [],
    },
    instanceGeneration: null,
  } satisfies DeviceHello;
  serveStagedSession(
    client,
    {
      envelope: { program: { version: "1.0.0", os: "linux", arch: "x64", bootId: "boot-1" } },
      body,
    },
    { maxFrameBytes: 69632 },
    {} as Parameters<typeof serveStagedSession>[3],
    { id: "d" },
    createStagedSessionState({ graceMs: 0 }),
  );
  const [raw] = (await first) as [Buffer];
  expect(JSON.parse(raw.toString())).toEqual({
    type: "hello",
    protocol: "capybara-device/6",
    programRunId: PROGRAM_RUN_ID,
    program: { version: "1.0.0", os: "linux", arch: "x64", bootId: "boot-1" },
    transport: { maxFrameBytes: 69632, binaryStreamData: true },
    body,
  });
});
