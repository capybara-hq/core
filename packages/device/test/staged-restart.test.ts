import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  decodeLocalRestartMachineFrame,
  offersLocalObservationV1,
  offersLocalRestartV1,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { DebtKeys } from "../src/debt-keys.js";
import type { ServiceSupervisor } from "../src/services/supervisor.js";
import { createStagedSessionState, serveStagedSession } from "../src/staged-session.js";
import { stagedHello } from "./dial-in-wire.js";
import { nextBoot, probeFixture } from "./restart-fixture.js";

class Wire extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  send(text: string) {
    this.sent.push(text);
  }
  close = vi.fn(() => {
    this.readyState = 3;
  });
  receive(frame: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(frame)), false);
  }
}

function setup(enrolled = true, observe = false) {
  const broker = vi.fn(() => ({ close: vi.fn(), challenge: vi.fn() }));
  const {
    source: { stateDir, cred },
    prepare,
  } = probeFixture();
  const keys = new DebtKeys(stateDir, cred, () => nextBoot, vi.fn());
  const { machineId, connectionId, scope } = prepare;
  if (enrolled) keys.open(nextBoot)?.ready(machineId);
  const consent = { epoch: scope.epoch, revision: 1, outsideSandbox: false, hostServices: true };
  const recordRestart = vi.fn<ServiceSupervisor["recordRestart"]>(async (input) => {
    input.recorded?.();
    return true;
  });
  const services = {
    restartHint: async () => ({
      placementId: prepare.work.placementId,
      bootId: prepare.bootId,
      exitIdentity: "private",
    }),
    recordRestart,
    networkAccess: { attach: vi.fn(), detach: vi.fn() },
    resetNetworks: vi.fn(),
    setEventSink: vi.fn(),
    clearEventSink: vi.fn(),
  } as unknown as ServiceSupervisor;
  const state = createStagedSessionState({ graceMs: 1000 });
  function connect(
    socket: WebSocket,
    platform: NodeJS.Platform,
    maxFrameBytes: number,
    padding = "",
  ) {
    const report = stagedHello({
      roots: { workspace: `/w${padding}`, skills: "/s", tmp: "/t" },
      consent,
      sessionIsolation: false,
      features: ["hostServices"],
    });
    report.envelope.program.bootId = nextBoot;
    return serveStagedSession(
      socket,
      report,
      { maxFrameBytes },
      {} as Parameters<typeof serveStagedSession>[3],
      state,
      {},
      undefined,
      services,
      undefined,
      keys,
      observe ? { connect: broker } : undefined,
      platform,
    );
  }
  function open(platform: NodeJS.Platform = "darwin", maxFrameBytes = 8192, padding = "") {
    const wire = new Wire();
    const served = connect(wire as unknown as WebSocket, platform, maxFrameBytes, padding);
    const hello = parseDialInMachineFrame(wire.sent[0] ?? "", maxFrameBytes);
    const ready = (accept = true, id = machineId) =>
      wire.receive({
        type: "ready",
        connectionId,
        machineId: id,
        maxFrameBytes,
        ...(accept && { localRestartV1: true }),
        ...(observe && { localObservationV1: true }),
      });
    const ask = () => {
      const issuedAt = Date.now();
      wire.receive({
        ...prepare,
        attempt: randomUUID(),
        nonce: randomUUID(),
        issuedAt,
        deadline: issuedAt + 15000,
        scope: { ...scope, expiresAt: issuedAt + 7200000 },
      });
    };
    return {
      wire,
      served,
      ready,
      ask,
      hello,
      offered: offersLocalRestartV1("device-local", hello),
    };
  }
  return { open, connect, prepare, state, consent, recordRestart, broker };
}

it("offers restart on a subsequent Mac connection and answers only after negotiated ready", async () => {
  const f = setup(false);
  const first = f.open();
  expect(first.offered).toBe(false);
  first.ready(false);
  const next = f.open();
  expect(next.offered).toBe(true);
  next.ready();
  await vi.waitFor(() => expect(next.wire.sent).toHaveLength(2));
  expect(JSON.parse(next.wire.sent[1] ?? "")).toEqual({
    type: "restart.hint",
    placementId: f.prepare.work.placementId,
    bootId: f.prepare.bootId,
  });
  next.ask();
  await vi.waitFor(() => expect(next.wire.sent).toHaveLength(3));
  expect(f.recordRestart).toHaveBeenCalledOnce();
  expect(decodeLocalRestartMachineFrame(Buffer.from(next.wire.sent[2] ?? ""), 8192)).toMatchObject({
    type: "restart.proof",
    phase: "prepare",
  });
});

it("keeps a legacy ready usable and refuses unnegotiated restart control", () => {
  const f = setup();
  const old = f.open();
  old.ready(false);
  expect(old.served.ready()).toBeDefined();
  old.ask();
  expect(old.wire.close).toHaveBeenCalled();
  expect(f.recordRestart).not.toHaveBeenCalled();
  expect(f.open("linux").offered).toBe(false);
});

it("refuses a mismatched enrollment before admission", () => {
  const f = setup();
  const s = f.open();
  s.ready(true, randomUUID());
  expect(s.wire.close).toHaveBeenCalled();
  expect(f.state.admitted).not.toBe(true);
  expect(s.served.ready()).toBeUndefined();
});

it.each(["stop", "revoke", "replace", "close", "drain"] as const)(
  "discards delayed proof after %s",
  async (reason) => {
    const f = setup();
    const s = f.open();
    s.ready();
    let finish!: () => void;
    f.recordRestart.mockImplementationOnce(async (input) => {
      input.recorded?.();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return true;
    });
    await vi.waitFor(() => expect(s.wire.sent).toHaveLength(2));
    s.ask();
    await vi.waitFor(() => expect(f.recordRestart).toHaveBeenCalledOnce());
    if (reason === "replace") f.open().ready(false);
    if (reason === "close") s.wire.emit("close", 1000, "");
    if (reason === "stop") s.wire.receive({ type: "stop", reason: "stop" });
    if (reason === "drain") f.state.draining = true;
    if (reason === "revoke")
      s.served.event({ type: "consent", consent: { ...f.consent, revision: 2 } });
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(s.wire.sent).toHaveLength(reason === "revoke" ? 3 : 2);
  },
);

it("preserves the unextended hello at its exact byte limit", () => {
  const f = setup();
  const base = f.open("linux", 1024);
  const pad = "x".repeat(1024 - Buffer.byteLength(base.wire.sent[0] ?? ""));
  const tight = f.open("darwin", 1024, pad);
  expect(tight.offered).toBe(false);
  expect(Buffer.byteLength(tight.wire.sent[0] ?? "")).toBe(1024);
  tight.ready(false);
  expect(tight.served.ready()).toBeDefined();
});

it("does not offer without consent or after drain", () => {
  const f = setup();
  f.state.draining = true;
  expect(f.open().offered).toBe(false);
  const other = setup();
  other.consent.hostServices = false;
  expect(other.open().offered).toBe(false);
});

it("sends one private text proof over loopback and rejects replay", async () => {
  const f = setup();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing address");
  const accepted = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  try {
    await once(client, "open");
    const [gateway] = (await accepted) as [WebSocket];
    const hello = once(gateway, "message");
    f.connect(client, "darwin", 8192);
    const [text] = (await hello) as [Buffer];
    expect(
      offersLocalRestartV1("device-local", parseDialInMachineFrame(text.toString(), 8192)),
    ).toBe(true);
    const { machineId, connectionId, scope } = f.prepare;
    const issuedAt = Date.now();
    const challenge = JSON.stringify({
      ...f.prepare,
      issuedAt,
      deadline: issuedAt + 15000,
      scope: { ...scope, expiresAt: issuedAt + 7200000 },
    });
    const hint = once(gateway, "message");
    gateway.send(
      JSON.stringify({
        type: "ready",
        machineId,
        connectionId,
        localRestartV1: true,
        maxFrameBytes: 8192,
      }),
    );
    await hint;
    const response = once(gateway, "message");
    gateway.send(challenge);
    const [bytes, binary] = (await response) as [Buffer, boolean];
    expect(binary).toBe(false);
    expect(decodeLocalRestartMachineFrame(bytes, 8192)).toMatchObject({
      type: "restart.proof",
      machineId,
      connectionId,
    });
    const pong = once(gateway, "pong");
    gateway.send(challenge);
    gateway.ping();
    await pong;
    expect(f.recordRestart).toHaveBeenCalledOnce();
  } finally {
    client.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("negotiates observation and restart together without displacing observation at the limit", async () => {
  const f = setup(true, true);
  const s = f.open();
  expect(s.offered).toBe(true);
  expect(offersLocalObservationV1("device-local", s.hello)).toBe(true);
  s.ready();
  expect(f.broker).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(s.wire.sent).toHaveLength(2));
  s.ask();
  await vi.waitFor(() => expect(s.wire.sent).toHaveLength(3));
  const base = f.open("linux", 1024);
  const pad = "x".repeat(1024 - Buffer.byteLength(base.wire.sent[0] ?? ""));
  const tight = f.open("darwin", 1024, pad);
  expect(tight.offered).toBe(false);
  expect(offersLocalObservationV1("device-local", tight.hello)).toBe(true);
  tight.ready(false);
  expect(f.broker).toHaveBeenCalledTimes(2);
});
