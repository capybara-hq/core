import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDeviceServiceUploadAck,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  deviceServiceFilesDigest,
  parseDialInMachineFrame,
  planDeviceServiceUpload,
} from "@capybara-hq/plugin-sdk";
import type { DeviceHello, DeviceResponse } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createStagedSessionState, drainStagedSession, serveStagedSession } from "../src/client.js";
import { createMacOperationBackend } from "../src/exec/mac-operation-backend.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import { NetworkAccessQueue } from "../src/services/network-access.js";
import type { ServiceSupervisor } from "../src/services/supervisor.js";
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
import { commandTag } from "./helpers/command-tag.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
const signal = () => AbortSignal.timeout(10000);
async function fixture(
  negotiate = true,
  opts: {
    state?: ReturnType<typeof createStagedSessionState>;
    /** The effective frame capacity the kernel's `ready` names (default the credential's). */
    readyCap?: number;
    /** The machine lifecycle (`create` / `stop`); absent: unsupported. */
    machine?: StagedMachineControl;
    services?: ServiceSupervisor;
    beforeNextLaunch?: () => Promise<void>;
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
      stateDir: root,
      roots,
      fixed: () => ({
        denyRead: [],
        protectedWrite: [],
        home: "/nonexistent",
        stateDir: "/nonexistent",
      }),
      outsideSandbox: async () => {},
    },
    {
      platform: "darwin",
      restrictedSupported: true,
      now: () => now,
      watch: () => () => {},
      startWorker: async (r) => {
        if (launched.mock.calls.length) await opts.beforeNextLaunch?.();
        await r.beforeLaunch();
        await r.onLaunch({ pid: 123, token: "owned-fixture-worker" });
        launched();
        // the background task runs until finish()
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
  const tag = commandTag("op");
  const args = writeScope(tag);
  await backend.command(
    {
      ...args,
      command: "fixture",
      timeoutMs: 10000,
      maxOutputBytes: 200000,
      background: {
        taskId: "bt_abcdef",
        outputPath: join(roots.tmp, "task.out"),
        retainUntilMs: 2000,
      },
    },
    true,
    1000,
    signal(),
  );
  cleanups.push(async () => {
    finish();
    await backend.kill([tag], signal());
    await backend.lifecycle.settle(signal());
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
  const serviceAnswers = new Map<string, (body: unknown) => void>();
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
      // Service responses use a separate body vocabulary from device operations.
      if (serviceAnswers.size) {
        const frame = parseDialInMachineFrame(raw.toString(), 69632);
        if (frame.type === "res" && serviceAnswers.has(frame.id)) {
          serviceAnswers.get(frame.id)?.(frame.body);
          serviceAnswers.delete(frame.id);
          return;
        }
      }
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
    roots,
    sessionIsolation: false,
    consent: { epoch: "e1", revision: 1, outsideSandbox: false, hostServices: false },
  };
  const hello = stagedHello(body);
  let state = opts.state ?? createStagedSessionState({ graceMs: 10000 });
  let session = serveStagedSession(
    client,
    hello,
    { maxFrameBytes: 69632 },
    backend,
    state,
    {},
    opts.machine,
    opts.services,
  );
  if (negotiate) await expect.poll(() => session.ready()).toBeDefined();
  const request = (op: string, args: unknown, deadlineMs = 10000, key = String(++id)) => {
    const response = new Promise<DeviceResponse>((resolve) => answers.set(key, resolve));
    socket.send(requestFrame(key, op, args, deadlineMs));
    return { key, response };
  };
  return {
    backend,
    tag,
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
        state,
        {},
        opts.machine,
        opts.services,
      );
      await expect.poll(() => session.ready()).toBeDefined();
    },
    request,
    serviceRequest: (body: unknown, key = String(++id)) => {
      const response = new Promise<unknown>((resolve) => serviceAnswers.set(key, resolve));
      socket.send(JSON.stringify({ type: "req", id: key, deadlineMs: 10000, body }));
      return response;
    },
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
  const bytes = Buffer.alloc(150000, 67);
  for (let p = 0; p < bytes.length; p += 65536) await f.emit(bytes.subarray(p, p + 65536));
  const read = async (fromByte: number, tag = f.tag) => {
    const r = await f.request("backgroundTail", { tag, fromByte, maxBytes: 24576 }).response;
    if (!r.ok) throw Error(r.error.message);
    return r.result as { stdout: string; nextByte: number };
  };
  const parts: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const result = await read(offset);
    const chunk = Buffer.from(result.stdout);
    expect(chunk.length).toBeGreaterThan(0);
    expect(result.nextByte).toBe(offset + chunk.length);
    parts.push(chunk);
    offset = result.nextByte;
  }
  expect(parts.length).toBeGreaterThan(2);
  expect(Buffer.concat(parts).equals(bytes)).toBe(true);
  f.finish();
  await expect.poll(() => f.backend.status(f.tag, signal())).toMatchObject({ state: "exited" });
  expect((await read(0)).stdout).toBe("C".repeat(24576));
  expect(await read(0, "other")).toMatchObject({ stdout: "", nextByte: 0 });
  await f.backend.lifecycle.settle(signal());
  f.expire();
  expect(await read(0)).toMatchObject({ stdout: "", nextByte: 0 });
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
  vi.spyOn(f.backend, "tail").mockImplementation(async (_r, opts) => {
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
    "backgroundTail",
    { tag: f.tag, fromByte: 0, maxBytes: 4 },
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
  expect(await f.backend.status(f.tag, signal())).toEqual({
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
  vi.spyOn(f.backend, "tail").mockImplementation(async () => {
    await held;
    return { stdout: "", stderr: "", nextByte: 0, truncated: false };
  });
  const call = f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 }, 100);
  expect(await call.response).toMatchObject({ ok: false, error: { kind: "unknown" } });
  release();
  // the late result is never sent: one answer per request
  await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 }).response;
  expect(f.responses.filter((r) => r.res.id === call.key)).toHaveLength(1);
});
it("an overdue machine create is answered unknown once at its deadline", async () => {
  let resolve!: (value: { roots: { workspace: string; skills: string; tmp: string } }) => void;
  const blocked = new Promise<Parameters<typeof resolve>[0]>((r) => {
    resolve = r;
  });
  const f = await fixture(true, {
    machine: { create: () => blocked, resume: vi.fn(), suspend: vi.fn(), destroy: vi.fn() },
  });
  const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };
  const create = f.request(
    "create",
    { limits, rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" } },
    100,
  );
  expect(await create.response).toMatchObject({
    ok: false,
    error: { kind: "unknown", message: expect.stringMatching(/create within its deadline/) },
  });
  resolve({ roots: f.roots });
  await f.request("backgroundStatus", { tag: f.tag }).response;
  expect(f.responses.filter((r) => r.res.id === create.key)).toHaveLength(1);
});
it("refuses requests before ready and incoming frames above the credential's capacity", async () => {
  const f = await fixture(false);
  const closed = once(f.client, "close");
  f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 });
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
  const fits = await g.request("backgroundTail", { tag: g.tag, fromByte: 0, maxBytes: 4 }).response;
  expect(fits).toMatchObject({ ok: true });
  expect(g.client.readyState).toBe(WebSocket.OPEN);
  const tooBig = once(g.client, "close");
  g.socket.send(padded(69633));
  expect((await tooBig)[0]).toBe(4400);
});
it("frames in both directions obey the effective capacity of ready when the kernel's is lower", async () => {
  const f = await fixture(true, { readyCap: 2048 });
  expect(f.session.ready()).toEqual({ connectionId: "connection-1", maxFrameBytes: 2048 });
  const bytes = Buffer.alloc(3072, 67);
  await f.emit(bytes);
  // an answer above 2048 bytes (but within the credential's 69632) becomes the fitted error
  const big = await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 3072 })
    .response;
  expect(big).toMatchObject({
    ok: false,
    error: { kind: "error", message: expect.stringMatching(/exceeds negotiated capacity/) },
  });
  const small = await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 16 })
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
it("answers a duplicate request id without closing the socket", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend, "status").mockImplementation(async () => {
    await gate;
    return { state: "running" };
  });
  f.request("backgroundStatus", { tag: f.tag }, 10000, "dup");
  await expect.poll(() => f.backend.status).toHaveBeenCalledTimes(1);
  f.request("backgroundStatus", { tag: f.tag }, 10000, "dup");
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
  vi.spyOn(f.backend, "tail").mockImplementation(async (_r, opts) => {
    signals.set("read", opts.signal);
    await new Promise((_resolve, reject) =>
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true }),
    );
    throw Error("unreachable");
  });
  let statusCalls = 0;
  vi.spyOn(f.backend, "status").mockImplementation(async (_r, signal) => {
    const n = ++statusCalls;
    signals.set(`status-${n}`, signal);
    if (n === 1) await gate;
    else
      await new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    return { state: "running" };
  });
  f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 }, 10000, "read");
  f.request("backgroundStatus", { tag: f.tag }, 10000, "status-done");
  f.request("backgroundStatus", { tag: f.tag }, 10000, "status-cancelled");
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

it("fences a queued launch across reconnect and reconciles a pending kill before dispatch", async () => {
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((r) => {
    entered = r;
  });
  const barrier = new Promise<void>((r) => {
    release = r;
  });
  const f = await fixture(true, {
    beforeNextLaunch: async () => {
      entered();
      await barrier;
    },
  });
  const run = (id: string) =>
    f.request("exec", {
      ...writeScope(commandTag(id)),
      command: "true",
      timeoutMs: 1000,
      maxOutputBytes: 10,
    }).response;
  const queued = run("queued");
  await waiting;
  await f.disconnect();
  await f.reconnect();
  release();
  expect(await queued).toMatchObject({ ok: false });
  expect(f.launched).toHaveBeenCalledOnce();
  expect(f.cancelled).not.toHaveBeenCalled();

  const killing = new Promise<void>((r) => {
    entered = r;
  });
  const resume = new Promise<void>((r) => {
    release = r;
  });
  const kill = f.backend.kill.bind(f.backend);
  vi.spyOn(f.backend, "kill").mockImplementationOnce(async (tags, signal) => {
    entered();
    await resume;
    return kill(tags, signal);
  });
  const stop = f.request("kill", { tags: [f.tag] }).response;
  await killing;
  await f.disconnect();
  await f.reconnect();
  expect(await run("reconciling")).toMatchObject({
    ok: false,
    error: { kind: "denied", message: expect.stringMatching(/reconciling/) },
  });
  expect(f.launched).toHaveBeenCalledOnce();
  expect(f.cancelled).not.toHaveBeenCalled();
  release();
  expect(await stop).toMatchObject({ ok: true, result: { stopped: [f.tag] } });
  expect(f.cancelled).toHaveBeenCalledOnce();
});

function serviceFixture() {
  const request = vi.fn(
    async (_name: string, body: Uint8Array, opts: { launchSignal?: AbortSignal }) => {
      opts.launchSignal?.throwIfAborted();
      return body;
    },
  );
  const services = {
    networkAccess: { attach: vi.fn(), detach: vi.fn() },
    setEventSink: vi.fn(),
    clearEventSink: vi.fn(),
    resetNetworks: vi.fn(),
    request,
  } as unknown as ServiceSupervisor;
  return { request, services };
}
function coldService() {
  const files = {
    "main.js": new Uint8Array(3001).fill(91),
    empty: new Uint8Array(),
    "lib/data": new Uint8Array(2002).fill(13),
  };
  const body = {
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    spec: { name: "browser.browser", entry: "main.js", args: [] },
    filesDigest: deviceServiceFilesDigest(files),
  };
  const plan = planDeviceServiceUpload(body, files, randomUUID(), 2048, 10000);
  if (!plan.upload) throw Error("Expected multiple frames");
  return { files, start: { ...body, upload: plan.upload }, chunks: [...plan.chunks] };
}

async function receiving() {
  const { services } = serviceFixture();
  const ensure = vi.fn(async () => ({ state: "running" }));
  Object.assign(services, { ensure });
  return { ...(await fixture(true, { services, readyCap: 2048 })), ensure };
}

it("stages SDK chunks on one socket and consumes verified files once at launch", async () => {
  const f = await receiving();
  const { files, start, chunks } = coldService();
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    const answer = await f.serviceRequest(chunk);
    expect(answer).toMatchObject({ ok: true });
    assertDeviceServiceUploadAck(chunk, (answer as { result: unknown }).result);
  }
  expect(f.ensure).not.toHaveBeenCalled();
  expect(await f.serviceRequest(start)).toMatchObject({ ok: true });
  expect(f.ensure).toHaveBeenCalledWith(
    { ...start.spec, files },
    "open",
    expect.anything(),
    expect.objectContaining({ filesDigest: start.filesDigest }),
  );
  expect(await f.serviceRequest(start)).toMatchObject({ ok: false });
  expect(f.ensure).toHaveBeenCalledOnce();
});

it("rejects invalid ranges, changed bytes, mixed representations and stale connections", async () => {
  const f = await receiving();
  const { chunks, start } = coldService();
  const [first, second] = chunks;
  if (!first || !second) throw Error("Expected at least two chunks");
  const denied = async (body: unknown) =>
    expect(await f.serviceRequest(body)).toMatchObject({ ok: false, error: { kind: "invalid" } });
  await denied(second);
  await denied({ ...first, data: "YR==" });
  await denied({ ...first, total: DEVICE_SERVICE_FILES_MAX_BYTES + 1 });
  expect(await f.serviceRequest(first)).toMatchObject({ ok: true });
  await denied(first);
  await denied({ ...second, offset: second.offset + 1 });
  await denied({ ...second, name: "browser.other" });
  await denied({ ...second, total: first.total + 1 });
  await denied({ ...second, filesDigest: `sha256:${"0".repeat(64)}` });
  await denied(start);
  await f.disconnect();
  await f.reconnect();
  await denied(second);
  const corrupt = coldService();
  for (const chunk of corrupt.chunks) {
    const data = Buffer.from(chunk.data, "base64");
    data[0] = 42;
    expect(await f.serviceRequest({ ...chunk, data: data.toString("base64") })).toMatchObject({
      ok: true,
    });
  }
  await denied(corrupt.start);
  const fresh = coldService();
  for (const chunk of fresh.chunks)
    expect(await f.serviceRequest(chunk)).toMatchObject({ ok: true });
  await denied({ ...fresh.start, spec: { ...fresh.start.spec, files: {} } });
  await denied({ ...fresh.start, ifRunning: true });
  for (const files of [
    [["../main.js", 5003]],
    [
      ["main.js", 4000],
      ["main.js", 1003],
    ],
    [
      ["main.js", 5003],
      ["empty", 0],
    ],
    [["main.js", -1]],
  ]) {
    await denied({ ...fresh.start, upload: { ...fresh.start.upload, files } });
  }
  await f.disconnect();
  await f.reconnect();
  await denied(fresh.start);
  expect(f.ensure).not.toHaveBeenCalled();
});

it("bounds outstanding uploads and expires abandoned bytes on the same connection", async () => {
  const f = await receiving();
  const { chunks } = coldService();
  const first = { ...chunks[0], total: DEVICE_SERVICE_FILES_MAX_BYTES };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(await f.serviceRequest(first)).toMatchObject({ ok: true });
    const next = coldService().chunks[0];
    expect(await f.serviceRequest(next)).toMatchObject({ ok: false });
    vi.advanceTimersByTime(60000);
    expect(await f.serviceRequest(next)).toMatchObject({ ok: true });
    for (let i = 1; i < 4; i++)
      expect(await f.serviceRequest(coldService().chunks[0])).toMatchObject({ ok: true });
    expect(await f.serviceRequest(coldService().chunks[0])).toMatchObject({ ok: false });
    await f.disconnect();
  } finally {
    vi.useRealTimers();
  }
});

const serviceBody = (op: string) => ({
  op: "service.request",
  name: "local-agents.agents",
  timeoutMs: 5000,
  body: Buffer.from(JSON.stringify({ op, conversationId: "c" })).toString("base64"),
});
const notSent = {
  ok: false,
  error: { kind: "answer_not_sent", message: "The answer was cancelled before dispatch." },
};
it("draining admits requests without tree admission but refuses new service work", async () => {
  const { request, services } = serviceFixture();
  const f = await fixture(true, { services });
  const drain = drainStagedSession(f.state, f.backend, signal());
  for (const op of ["answer", "stop", "send", "delete"]) {
    const body = serviceBody(op);
    expect(await f.serviceRequest(body)).toMatchObject({ ok: true, result: { body: body.body } });
  }
  expect(request).toHaveBeenCalledTimes(4);
  expect(await f.serviceRequest(admittedAnswer)).toEqual(notSent);
  expect(
    await f.serviceRequest({
      ...serviceBody("start"),
      admission: {
        ...admittedAnswer.admission,
        action: { kind: "launch", messageId: "m" },
      },
    }),
  ).toMatchObject({
    ok: false,
    error: { kind: "denied" },
  });
  expect(await f.serviceRequest({ op: "service.ensure" })).toMatchObject({
    ok: false,
    error: { kind: "denied" },
  });
  expect(request).toHaveBeenCalledTimes(4);
  f.finish();
  expect(await drain).toEqual({ drained: true });
});

const admittedAnswer = {
  ...serviceBody("answer"),
  admission: {
    service: "local-agents.agents",
    placementId: "p",
    treeId: "tree",
    orgId: "org",
    deviceId: "device",
    accountId: "owner",
    conversationId: "c",
    initiator: "person",
    agent: "claude",
    mode: "auto",
    modeDigest: "a".repeat(64),
    root: "~/project",
    cwd: "~/project/work",
    action: {
      kind: "answer",
      requestId: "pending",
      optionId: "allow",
      turnId: "turn",
      decision: "allow",
      route: "web",
    },
  },
};
it.each([true, false])(
  "certifies a signed answer as unsent during exit without contacting the service (draining=%s)",
  async (draining) => {
    const { request, services } = serviceFixture();
    const f = await fixture(true, { services });
    f.state.draining = draining;
    f.state.exiting = true;
    expect(await f.serviceRequest(admittedAnswer)).toEqual(notSent);
    expect(await f.serviceRequest(serviceBody("answer"))).toMatchObject({
      ok: false,
      error: { kind: "denied" },
    });
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(["settled", "disconnected", "cancelled"])(
  "holds an admitted answer behind a queued reduction (%s)",
  async (mode) => {
    const { request, services } = serviceFixture();
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    services.control = async ({ kind, ...tree }) => {
      await barrier;
      return tree;
    };
    const f = await fixture(true, { services });
    const stop = f.request("stopTree", {
      service: "local-agents.agents",
      placementId: "p",
      treeId: "other",
    }).response;
    const answer = f.serviceRequest(admittedAnswer, "approval");
    // An independent status response proves both preceding frames have arrived.
    await f.request("backgroundStatus", { tag: f.tag }).response;
    expect(request).not.toHaveBeenCalled();
    expect(f.state.running.get("approval")?.op).toBe("service.request");
    if (mode === "disconnected") {
      await f.disconnect();
      await f.reconnect();
    } else if (mode === "cancelled") {
      f.socket.send(cancelFrame("approval"));
      await f.request("backgroundStatus", { tag: f.tag }).response;
    }
    release();
    expect(await stop).toMatchObject({ ok: true });
    if (mode === "settled") {
      expect(await answer).toMatchObject({ ok: true });
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]?.[2]).toMatchObject({ admission: admittedAnswer.admission });
    } else {
      if (mode === "cancelled") expect(await answer).toEqual(notSent);
      else expect(await answer).toMatchObject({ ok: false, error: { kind: "denied" } });
      expect(request).not.toHaveBeenCalled();
    }
  },
);

it("a buffered frame on a closing socket cannot reach a service", async () => {
  const { request, services } = serviceFixture();
  const f = await fixture(true, { services });
  const closed = once(f.client, "close");
  f.client.close();
  f.client.emit(
    "message",
    Buffer.from(
      JSON.stringify({ type: "req", id: "late", deadlineMs: 10000, body: serviceBody("stop") }),
    ),
    false,
  );
  await closed;
  expect(request).not.toHaveBeenCalled();
  expect(f.state.pending.has("late")).toBe(false);
});

it("graceful drain after the start RPC ended refuses new admissions, serves exact controls and waits for the task", async () => {
  const f = await fixture();
  const generation = f.state.launches?.signal;
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  expect(generation?.aborted).toBe(true);
  let done = false;
  void drain.then(() => {
    done = true;
  });
  // a fresh admission is refused by the supervisor (pre-effect, typed)
  const fresh = await f.request("exec", {
    ...writeScope(commandTag("exec-fresh")),
    command: "true",
    timeoutMs: 1000,
    maxOutputBytes: 10,
  }).response;
  expect(fresh).toMatchObject({ ok: false, error: { kind: "denied" } });
  expect(!fresh.ok && fresh.error.message).toMatch(/draining/);
  const status = await f.request("backgroundStatus", { tag: f.tag }).response;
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
  const stop = await f.request("kill", { tags: [f.tag] }).response;
  expect(stop).toMatchObject({ ok: true, result: { killed: [f.tag] } });
  expect(f.state.draining).toBe(true);
});

const writeScope = (operationId: string) => ({
  authoritySource: "auto" as const,
  actor: { accountId: "a", conversationId: "r" },
  tag: operationId,
  rules: {
    writeRoots: [] as string[],
    privateHosts: [] as string[],
    publicNetwork: "open" as const,
    outsideSandbox: true as const,
  },
});

it("a request still in flight when the owned work settles keeps the drain open, not pending (review I2)", async () => {
  const f = await fixture();
  const status = f.backend.status.bind(f.backend);
  let entered!: () => void;
  const inStatus = new Promise<void>((r) => {
    entered = r;
  });
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(f.backend, "status").mockImplementation(async (ref, signal) => {
    entered();
    await released;
    return status(ref, signal);
  });
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  let report: unknown;
  void drain.then((r) => {
    report = r;
  });
  const answer = f.request("backgroundStatus", { tag: f.tag }).response;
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
  vi.spyOn(f.backend, "status").mockImplementation(async () => {
    const key = `s${entered.size + 1}`;
    entered.add(key);
    await new Promise<void>((r) => gates.set(key, r));
    return { state: "running" };
  });
  return {
    start: async (...keys: string[]) => {
      for (const key of keys) f.request("backgroundStatus", { tag: f.tag }, 10000, key);
      await expect.poll(() => keys.every((k) => gates.has(k))).toBe(true);
    },
    release: async (key: string) => {
      gates.get(key)?.();
      await expect.poll(() => f.state.running.has(key)).toBe(false);
    },
  };
}

it("a device that never reconnects holds at most the held-answer limit (rereview N1)", async () => {
  const f = await fixture(true, {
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
  const f = await fixture(true, {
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
      undefined as never,
      {},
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
  const f = await fixture(true, { state: first });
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
      first,
      {},
    ),
  ).toThrow(/session state/);
  await f.reconnect(second);
  const fresh = await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 })
    .response;
  expect(fresh).toMatchObject({ ok: true });
  expect(f.responses.filter((r) => r.connection === 2).map((r) => r.res.id)).toEqual([fresh.id]);
  const back = states.for(cred);
  expect(back).not.toBe(first);
  expect(back.pending.size).toBe(0);
});

it("a draining session refuses resume and still serves status, tail and kill", async () => {
  const f = await fixture();
  const drain = drainStagedSession(f.state, f.backend, new AbortController().signal);
  const refused = await f.request("resume", {
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
  }).response;
  expect(refused).toMatchObject({ ok: false, error: { kind: "denied" } });
  expect(await f.request("backgroundStatus", { tag: f.tag }).response).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  expect(
    await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 }).response,
  ).toMatchObject({ ok: true });
  expect(
    await f.request("backgroundTail", { tag: f.tag, fromByte: 0, maxBytes: 4 }).response,
  ).toMatchObject({
    ok: true,
  });
  expect(await f.request("kill", { tags: [f.tag] }).response).toMatchObject({
    ok: true,
    result: { killed: [f.tag] },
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
  const f = await fixture(true, { state: states.for(cred) });
  const status = vi.spyOn(f.backend, "status");
  states.for({ ...cred, credential: "secret-2" });
  const closed = once(f.client, "close");
  f.request("backgroundStatus", { tag: f.tag });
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

it.each([
  ["linux", "Boot-1", "Boot-1"],
  ["darwin", "ABCDEF01-0000-4000-8000-ABCDEF012345", "abcdef01-0000-4000-8000-abcdef012345"],
])(
  "the hello is the dial-in envelope around the device protocol body on %s",
  async (os, bootId, expected) => {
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
      roots: { workspace: "/w", skills: "/s", tmp: "/t" },
      sessionIsolation: false,
      consent: { epoch: "e1", revision: 1, outsideSandbox: false, hostServices: false },
    } satisfies DeviceHello;
    serveStagedSession(
      client,
      {
        envelope: { program: { version: "1.0.0", os, arch: "x64", bootId } },
        body,
      },
      { maxFrameBytes: 69632 },
      {} as Parameters<typeof serveStagedSession>[3],
      createStagedSessionState({ graceMs: 0 }),
      {},
    );
    const [raw] = (await first) as [Buffer];
    expect(JSON.parse(raw.toString())).toEqual({
      type: "hello",
      protocol: "capybara-device/10",
      programRunId: PROGRAM_RUN_ID,
      program: { version: "1.0.0", os, arch: "x64", bootId: expected },
      transport: { maxFrameBytes: 69632, binaryStreamData: true },
      body,
    });
  },
);

it("refuses obsolete signed control operations", async () => {
  const f = await fixture();
  const closed = once(f.client, "close");
  f.socket.send(requestFrame("gone", "signed", {}, 1000));
  expect((await closed)[0]).toBe(4400);
  f.finish();
});

it("keeps durable stop acknowledgments when both tag lists cannot fit the negotiated frame", async () => {
  const f = await fixture(true, { readyCap: 2048 });
  const tags = Array.from({ length: 36 }, (_, i) => commandTag(`job-${i}`));
  vi.spyOn(f.backend, "kill").mockResolvedValueOnce({ killed: tags, stopped: tags });
  const reply = await f.request("kill", { tags }).response;
  expect(reply).toMatchObject({ ok: true, result: { killed: [], stopped: tags } });
  f.finish();
});
it("machine applies settings frame", async () => {
  const applied: unknown[] = [];
  const machine: StagedMachineControl = {
    create: async () => ({ roots: { workspace: "/w", skills: "/s", tmp: "/t" } }),
    resume: vi.fn(),
    suspend: vi.fn(),
    destroy: vi.fn(),
    settings: (s) => applied.push(s),
  };
  const f = await fixture(true, { machine });
  const ok = await f.request("settings", { keepAwake: "connected" }).response;
  expect(ok).toMatchObject({ ok: true, result: null });
  expect(applied).toEqual([{ keepAwake: "connected" }]);
  // a value the protocol does not define is a protocol error: nothing applied
  const closed = once(f.client, "close");
  f.socket.send(requestFrame("bad", "settings", { keepAwake: "always" }, 1000));
  const [code] = (await closed) as [number];
  expect(code).toBe(4400);
  expect(applied).toHaveLength(1);
  f.finish();
});

it("delivers Browser evidence independently and consumes direct committed receipts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cap-audit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const networkAccess = new NetworkAccessQueue(dir, () => "e1", vi.fn());
  const ack = vi.spyOn(networkAccess, "ack");
  const services = {
    networkAccess,
    resetNetworks: vi.fn(),
    setEventSink: vi.fn(),
    clearEventSink: vi.fn(),
  } as unknown as ServiceSupervisor;
  const { socket } = await fixture(true, { services });
  const message = once(socket, "message");
  const identity = {
    service: "browser.browser",
    epoch: "e1",
    revision: 1,
    scopeId: randomUUID(),
    hostIndex: 0,
  };
  networkAccess.reserve(identity).connected();
  const [raw] = await message;
  const frame = JSON.parse(raw.toString());
  expect(frame).toEqual({
    type: "event",
    body: { ...identity, type: "service.network.access", operationId: expect.any(String) },
  });
  const receipt = { ...frame.body, type: "service.network.access.ack" };
  socket.send(JSON.stringify(receipt));
  await expect.poll(() => ack.mock.calls.length).toBe(1);
  expect(ack).toHaveBeenCalledWith(expect.any(Function), receipt);
});
