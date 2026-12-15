import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEVICE_SERVICE_SOCKET_ENV,
  encodeServiceMessage,
  encodeServiceNetworkAck,
  parseServiceNetworkEnvelope,
  parseServiceRequestEnvelope,
  ServiceMessageDecoder,
  type ServiceNetworkEnvelope,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { DeliveryProofs } from "../src/deadlines.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import * as runtime from "../src/exec/runtime-source.js";
import { parseServiceOpBody, serveServiceOp } from "../src/services/ops.js";
import { type ServiceLauncher, ServiceSupervisor } from "../src/services/supervisor.js";
import { createStagedSessionState, serveStagedSession } from "../src/staged-session.js";
import { readyFrame, stagedHello } from "./dial-in-wire.js";

const service = "browser.browser";
const route = { conversationId: "a", scopeId: "44ff9411-743e-4e40-b648-493cad44a26b" };
const ack = { service, epoch: "login", revision: 1 };
const snapshot = () => ({
  op: "service.network",
  ...ack,
  expiresAt: Date.now() + 30000,
  scopes: [{ ...route, idleExpiresAt: Date.now() + 1800000, hosts: ["nas:443"] }],
});
const request = { op: "service.request", name: service, timeoutMs: 1000, body: "e30=", route };
const signal = () => new AbortController().signal;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0)) await f();
  vi.restoreAllMocks();
});
async function fixture(beforeAck?: (rev: number) => Promise<void>) {
  const deviceDir = await realpath(await mkdtemp(join(tmpdir(), "net-")));
  const workspace = join(deviceDir, "workspace");
  await mkdir(workspace);
  const root = dirname(
    createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime/package.json"),
  );
  vi.spyOn(runtime, "acquireSealedRuntime").mockResolvedValue({
    entry: "",
    stagedFile: (file) => join(root, file),
    release() {},
  });
  const frames: ServiceNetworkEnvelope[] = [];
  const routes: unknown[] = [];
  const stop = vi.fn();
  const launcher: ServiceLauncher = {
    async launch(req) {
      const sockets = new Set<Socket>();
      const server = createServer((c) => {
        sockets.add(c);
        c.on("close", () => sockets.delete(c));
        c.on("error", () => {});
        const decoder = new ServiceMessageDecoder();
        c.on("data", async (data: Buffer) => {
          for (const frame of decoder.push(data)) {
            const control = parseServiceNetworkEnvelope(frame);
            if (control) {
              frames.push(control);
              await beforeAck?.(control.revision);
              c.end(
                encodeServiceMessage(
                  encodeServiceNetworkAck({ ...ack, revision: control.revision }),
                ),
              );
            } else {
              const first = parseServiceRequestEnvelope(frame);
              if (first) routes.push(first.route);
              else c.end(encodeServiceMessage(frame));
            }
          }
        });
      });
      server.listen(req.env[DEVICE_SERVICE_SOCKET_ENV]);
      await once(server, "listening");
      return {
        exited: once(server, "close").then(() => ({ code: null })),
        stop: async () => {
          stop();
          for (const s of sockets) s.destroy();
          server.close();
        },
        output: () => "",
      };
    },
  };
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace,
    launcher: () => launcher,
    networkEpoch: () => ack.epoch,
    runtimeHash: () => "verified",
    socketAliasRoot: join(deviceDir, "a"),
  });
  cleanups.push(async () => {
    await supervisor.stopAll({ includeHost: true, signal: signal() });
    await rm(deviceDir, { recursive: true, force: true });
  });
  const send = (body: unknown) =>
    serveServiceOp(supervisor, body, signal(), {
      timing: { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
    });
  const ensure = () =>
    send({
      op: "service.ensure",
      spec: { name: service, args: [], entry: "main.js", files: { "main.js": "Ly8=" } },
      rules: { publicNetwork: "open", privateHosts: [], writeRoots: [] },
    });
  expect(await ensure()).toMatchObject({ ok: true });
  return { send, frames, routes, supervisor, stop, ensure };
}
it("separates network control, request route and host admission", () => {
  expect(parseServiceOpBody(request)).toMatchObject({ route });
  expect(() => parseServiceOpBody({ ...request, admission: {} })).toThrow();
  expect(() => parseServiceOpBody({ ...snapshot(), route })).toThrow();
});
it("publishes credentials only on a dedicated first frame and fences requests", async () => {
  const { send, frames, routes, supervisor } = await fixture();
  expect(await serveServiceOp(supervisor, snapshot(), signal())).toMatchObject({ ok: false });
  expect(await send(request)).toMatchObject({ ok: false });
  expect(await send(snapshot())).toEqual({ ok: true, result: ack });
  expect(frames).toHaveLength(1);
  expect(frames[0]?.scopes[0]).not.toHaveProperty("hosts");
  expect(await send({ ...request, route: { ...route, conversationId: "b" } })).toMatchObject({
    ok: false,
  });
  expect(await send(request)).toEqual({ ok: true, result: { body: "e30=" } });
  expect(routes).toEqual([route]);
  expect(await send({ ...snapshot(), revision: 2, scopes: [] })).toEqual({
    ok: true,
    result: { ...ack, revision: 2 },
  });
  expect(await send(request)).toMatchObject({ ok: false });
  expect(routes).toEqual([route]);
});
it("closes endpoints before retiring the affected generation on loss", async () => {
  const { send, frames, supervisor, stop, ensure } = await fixture();
  const state = snapshot();
  expect(await send(state)).toMatchObject({ ok: true });
  const server = frames[0]?.scopes[0]?.proxy.server;
  if (!server) throw Error();
  supervisor.resetNetworks();
  const socket = connect(Number(new URL(server).port), "127.0.0.1");
  await expect(once(socket, "connect")).rejects.toThrow();
  await supervisor.exited(service);
  expect(stop).toHaveBeenCalledOnce();
  expect(await ensure()).toMatchObject({ ok: true });
  expect(await send(state)).toMatchObject({ ok: false });
  expect(await send({ ...state, revision: 2 })).toMatchObject({ ok: true });
});

it("requires a fresh delivery proof and fences the live generation on socket loss", async () => {
  const { supervisor, stop, frames } = await fixture();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  cleanups.unshift(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const accepted = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const [socket] = (await accepted) as [WebSocket];
  const hello = once(socket, "message");
  const proofs = new DeliveryProofs();
  client.on("ping", (data) => proofs.ping(data));
  const state = createStagedSessionState({ graceMs: 10000 });
  serveStagedSession(
    client,
    stagedHello({
      roots: { workspace: "/w", skills: "/s", tmp: "/t" },
      sessionIsolation: false,
      consent: { epoch: ack.epoch, revision: 1, hostServices: false, outsideSandbox: false },
    }),
    { maxFrameBytes: 69632 },
    {} as MacOperationBackend,
    state,
    {},
    undefined,
    supervisor,
    proofs,
  );
  await hello;
  socket.send(readyFrame("connection"));
  const sync = async (id: string, proof: boolean) => {
    const response = once(socket, "message");
    if (proof) socket.ping(`cp10:${createHash("sha256").update(id).digest("hex")}`);
    socket.send(
      JSON.stringify({
        type: "req",
        id,
        deadlineMs: 10000,
        transportBoundMs: 5000,
        body: snapshot(),
      }),
    );
    const [data] = await response;
    return JSON.parse(data.toString()).body;
  };
  expect(await sync("missing", false)).toMatchObject({ ok: false });
  expect(frames).toHaveLength(0);
  expect(await sync("network", true)).toEqual({ ok: true, result: ack });
  const closed = once(client, "close");
  socket.close();
  await closed;
  expect(stop).toHaveBeenCalledOnce();
  expect(state.pending.size).toBe(0);
});

it("serves confirmed routes while the daemon is acknowledging an unchanged renewal", async () => {
  let entered!: () => void, release!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { send } = await fixture(async (revision) => {
    if (revision === 2) {
      entered();
      await hold;
    }
  });
  expect(await send(snapshot())).toMatchObject({ ok: true });
  const renewal = send({ ...snapshot(), revision: 2 });
  await pending;
  try {
    expect(await send(request)).toMatchObject({ ok: true });
  } finally {
    release();
  }
  expect(await renewal).toMatchObject({ ok: true });
});

it("closes the proxy and refuses an expired ID without an operation receipt", async () => {
  const { send, frames } = await fixture();
  const state = snapshot();
  const idleExpiresAt = Date.now() + 12000;
  const original = { ...state, scopes: state.scopes.map((s) => ({ ...s, idleExpiresAt })) };
  expect(await send(original)).toMatchObject({ ok: true });
  const first = frames[0]?.scopes[0];
  if (!first) throw Error();
  expect(first.idleExpiresAt).toBe(idleExpiresAt);
  const socket = connect(Number(new URL(first.proxy.server).port), "127.0.0.1");
  await once(socket, "connect");
  socket.resume();
  // Immediate revocation can reset an accepted TCP connection. Wait for actual
  // closure in either case, and still fail on any other transport error.
  let socketError: NodeJS.ErrnoException | undefined;
  socket.on("error", (error) => {
    socketError = error;
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const clock = vi.spyOn(Date, "now").mockReturnValue(idleExpiresAt);
  expect(await send(request)).toMatchObject({ ok: false });
  await closed;
  clock.mockRestore();
  expect(socket.destroyed).toBe(true);
  if (socketError) expect(socketError.code).toBe("ECONNRESET");
  expect(await send({ ...state, revision: 2 })).toMatchObject({
    ok: false,
    error: { kind: "error" },
  });
  expect(frames).toHaveLength(1);
  const fresh = { ...route, scopeId: "4eff9411-743e-4e40-b648-493cad44a26c" };
  expect(
    await send({ ...state, revision: 3, scopes: state.scopes.map((s) => ({ ...s, ...fresh })) }),
  ).toMatchObject({ ok: true });
  expect(frames[1]?.scopes[0]?.proxy.password).not.toEqual(first.proxy.password);
  expect(await send(request)).toMatchObject({ ok: false });
  expect(await send({ ...request, route: fresh })).toMatchObject({ ok: true });
});
