import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  decodeLocalObservationKernelFrame,
  decodeLocalObservationMachineFrame,
  encodeDialInStreamData,
  encodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
  offersLocalObservationV1,
  offersLocalRestartV1,
  offersLocalSessionReadV1,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import type { DeviceHello } from "@capybara-hq/plugin-sdk/device-protocol";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  createStagedSessionState,
  drainStagedSession,
  type StagedMachineControl,
  StagedSessionStates,
  serveStagedSession,
} from "../src/staged-session.js";
import { stagedHello } from "./dial-in-wire.js";

const cap = 4096;
const service = { generation: 1, incarnation: randomUUID() };
const challenge = randomUUID();
const treeId = randomUUID();
const ask = encodeLocalObservationKernelFrame(
  {
    ...service,
    type: "challenge",
    challenge,
    treeIds: [treeId],
    index: 0,
    total: 1,
  },
  cap,
);
const register = encodeLocalObservationMachineFrame(
  {
    ...service,
    type: "register",
    digest: `sha256:${"1".repeat(64)}`,
    placementId: randomUUID(),
  },
  cap,
);
const report = encodeLocalObservationMachineFrame(
  {
    ...service,
    type: "report",
    challenge,
    seq: 1,
    rows: [{ treeId, state: "idle" }],
  },
  cap,
);
const stream = encodeDialInStreamData("s", Uint8Array.of(1));
const body: DeviceHello = {
  roots: { workspace: "/w", skills: "/s", tmp: "/t" },
  sessionIsolation: false,
  consent: { epoch: "e1", revision: 1, outsideSandbox: false, hostServices: true },
  features: ["hostServices"],
};

class Wire extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  send = (value: string | Uint8Array) => {
    this.sent.push(value);
  };
  close = vi.fn(() => {
    this.readyState = 3;
  });
  receive(frame: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(frame)), false);
  }
  ready(extra: Record<string, unknown> = { localObservationV1: true }) {
    this.receive({ type: "ready", connectionId: "c1", maxFrameBytes: 1024, ...extra });
  }
  binary(bytes: Uint8Array) {
    this.emit("message", Buffer.from(bytes), true);
  }
}

const state = () => createStagedSessionState({ graceMs: 1000 });
function open(
  opts: {
    session?: ReturnType<typeof state>;
    hello?: DeviceHello;
    disabled?: boolean;
    connectError?: boolean;
    maxFrameBytes?: number;
  } = {},
) {
  const wire = new Wire();
  const session = opts.session ?? state();
  const close = vi.fn();
  const receive = vi.fn();
  const stop = vi.fn();
  const connect = vi.fn(
    ({ trySend }: { maxBytes: number; trySend: (bytes: Uint8Array) => boolean }) => {
      if (opts.connectError) throw new Error("unavailable");
      trySend(register);
      return { close, challenge: receive };
    },
  );
  const served = serveStagedSession(
    wire as unknown as WebSocket,
    stagedHello(opts.hello ?? body),
    { maxFrameBytes: opts.maxFrameBytes ?? cap },
    {} as Parameters<typeof serveStagedSession>[3],
    session,
    {},
    { kernelStop: stop } as unknown as StagedMachineControl,
    undefined,
    undefined,
    undefined,
    opts.disabled ? undefined : { connect },
  );
  const hello = parseDialInMachineFrame(String(wire.sent[0]), cap);
  if (hello.type !== "hello") throw Error("missing hello");
  return {
    wire,
    hello,
    served,
    session,
    connect,
    close,
    receive,
    stop,
    send: (bytes: Uint8Array) => connect.mock.calls[0]?.[0].trySend(bytes),
  };
}

it.each([true, false])(
  "strips stale restart offers before negotiation (broker disabled %s)",
  (disabled) => {
    const report: DeviceHello = { ...body };
    const features = ["hostServices", "localRestartV1", "localSessionReadV1", "localObservationV1"];
    Reflect.set(report, "features", [...features]);
    const { hello } = open({ hello: report, disabled });
    expect(offersLocalRestartV1("device-local", hello)).toBe(false);
    expect(hello.body).toMatchObject({
      features: disabled ? ["hostServices"] : ["hostServices", "localObservationV1"],
    });
    expect(report.features).toEqual(features);
  },
);

it("removes repeated reserved restart flags before fitting a legacy hello", () => {
  const legacy = open({ disabled: true });
  const home = `/${"d".repeat(1024 - Buffer.byteLength(String(legacy.wire.sent[0])) - 11)}`;
  const report: DeviceHello = { ...body, home };
  Reflect.set(report, "features", ["localRestartV1", "hostServices", "localRestartV1Placement"]);
  const { wire, hello } = open({ hello: report, maxFrameBytes: 1024 });
  expect(Buffer.byteLength(String(wire.sent[0]))).toBe(1024);
  expect(hello.body).toMatchObject({ features: ["hostServices"] });
});

it("rejects unsolicited restart acceptance before admitting any broker", () => {
  const { wire, served, session, connect } = open();
  wire.ready({
    machineId: "00000000-0000-4000-8000-000000000001",
    connectionId: "00000000-0000-4000-8000-000000000002",
    localRestartV1: true,
    localObservationV1: true,
  });
  expect(wire.close).toHaveBeenCalledWith(4400, expect.any(String));
  expect(served.ready()).toBeUndefined();
  expect(session.admitted).toBeFalsy();
  expect(connect).not.toHaveBeenCalled();
});

it("never inherits a session read offer from a report", () => {
  const hello: DeviceHello = { ...body };
  // Simulate a runtime report carrying a transport flag outside the DeviceFeature union.
  Reflect.set(hello, "features", ["hostServices", "localSessionReadV1"]);
  const opened = open({ hello });
  expect(offersLocalSessionReadV1("device-local", opened.hello)).toBe(false);
  expect(offersLocalObservationV1("device-local", opened.hello)).toBe(true);
  expect(hello.features).toContain("localSessionReadV1");
});

it("refuses unsolicited session read acceptance before admission", () => {
  const { wire, served, session, connect } = open();
  wire.ready({ localSessionReadV1: true, localObservationV1: true });
  expect(wire.close).toHaveBeenCalledWith(4400, expect.any(String));
  expect(served.ready()).toBeUndefined();
  expect(session.admitted).toBeFalsy();
  expect(connect).not.toHaveBeenCalled();
});

it("does not dispatch session reads on an observation-only connection", () => {
  const { wire, receive } = open();
  wire.ready();
  const frame = {
    type: "local-session-read",
    body: {
      kind: "read",
      requestId: randomUUID(),
      method: "readLocalGoal",
      launchId: randomUUID(),
      readConnectionId: randomUUID(),
      placementId: randomUUID(),
      digest: `sha256:${"a".repeat(64)}`,
      orgId: "org",
      accountId: "account",
      deviceId: "device",
      conversationId: "conversation",
      treeId,
      turnId: null,
      agent: "codex",
      mode: "read-only",
      modeDigest: "b".repeat(64),
      root: "/work",
      cwd: "/work",
      model: null,
      effort: null,
      expiresAt: Date.now() + 5000,
      remainingMs: 5000,
    },
  };
  expect(parseDialInKernelFrame(JSON.stringify(frame), 1024)).toEqual(frame);
  wire.receive(frame);
  expect(wire.close).toHaveBeenCalledWith(4400, "Error: Session reads not negotiated");
  expect(receive).not.toHaveBeenCalled();
  expect(wire.sent).toHaveLength(2);
});

it("offers on a copy and negotiates independently of binary stream data", () => {
  const { wire, hello, connect, receive, send } = open();
  expect(offersLocalObservationV1("device-local", hello)).toBe(true);
  expect(body.features).toEqual(["hostServices"]);
  expect(hello.transport).toEqual({ maxFrameBytes: cap, binaryStreamData: true });
  expect(connect).not.toHaveBeenCalled();
  wire.ready();
  expect(connect.mock.calls[0]?.[0].maxBytes).toBe(1024);
  expect(wire.sent[1]).toEqual(register);
  wire.binary(ask);
  expect(receive).toHaveBeenCalledWith(new Uint8Array(ask));
  expect(send(report)).toBe(true);
  expect(wire.sent[2]).toEqual(report);
  wire.binary(stream);
  expect(wire.close).toHaveBeenCalledWith(4400, expect.any(String));
});

it("keeps opt-in off for absent broker, absent feature, denied host consent and drains", () => {
  for (const options of [
    { disabled: true },
    { hello: { ...body, features: [] } },
    { hello: { ...body, consent: { ...body.consent, hostServices: false } } },
    { session: { ...state(), draining: true } },
  ]) {
    const { wire, hello, connect } = open(options);
    expect(offersLocalObservationV1("device-local", hello)).toBe(false);
    wire.ready();
    expect(connect).not.toHaveBeenCalled();
    expect(wire.sent).toHaveLength(1);
  }
});

it("prefers a fitting legacy hello over the extra feature", () => {
  const legacy = open({ disabled: true });
  const home = `/${"d".repeat(1024 - Buffer.byteLength(String(legacy.wire.sent[0])) - 11)}`;
  const { wire, hello } = open({ maxFrameBytes: 1024, hello: { ...body, home } });
  expect(Buffer.byteLength(String(wire.sent[0]))).toBe(1024);
  expect(offersLocalObservationV1("device-local", hello)).toBe(false);
});

it("rejects unnegotiated tag 2 and preserves other binary protocol errors", () => {
  for (const agreed of [undefined, {}, { binaryStreamData: true }]) {
    const { wire, connect } = open();
    if (agreed) wire.ready(agreed);
    wire.binary(ask);
    expect(connect).not.toHaveBeenCalled();
    expect(wire.close).toHaveBeenCalledWith(4400, expect.any(String));
  }
  const { wire, receive } = open();
  wire.ready({ localObservationV1: true, binaryStreamData: true });
  wire.binary(stream);
  expect(receive).not.toHaveBeenCalled();
  expect(wire.close).not.toHaveBeenCalled();
  wire.binary(Uint8Array.of(3));
  expect(wire.close).toHaveBeenCalledWith(4400, expect.any(String));
});

it("retires the exact previous socket even when its replacement cannot observe", () => {
  const one = open();
  one.wire.ready();
  const two = open({ session: one.session });
  two.wire.ready({});
  expect(one.close).toHaveBeenCalledTimes(1);
  expect(one.send(report)).toBe(false);
  one.wire.binary(ask);
  expect(one.receive).not.toHaveBeenCalled();
  const three = open({ session: one.session });
  three.wire.ready();
  one.wire.emit("close", 1000);
  two.wire.emit("close", 1000);
  expect(one.close).toHaveBeenCalledTimes(1);
  expect(three.send(report)).toBe(true);
  three.wire.emit("close", 1000);
  expect(three.close).toHaveBeenCalledTimes(1);
  expect(three.send(report)).toBe(false);
});

it("withdraws the optional connection synchronously on drain", async () => {
  const { wire, session, close, send, receive } = open();
  wire.ready();
  const drained = drainStagedSession(
    session,
    {
      lifecycle: {
        beginDrain() {},
        async settle() {},
        ownership: () => ({ workers: 0, cancellations: 0, collectors: 0, persistence: 0 }),
      },
    } as unknown as Parameters<typeof drainStagedSession>[1],
    new AbortController().signal,
  );
  expect(close).toHaveBeenCalledTimes(1);
  expect(send(report)).toBe(false);
  wire.binary(ask);
  expect(receive).not.toHaveBeenCalled();
  expect(wire.close).not.toHaveBeenCalled();
  await drained;
});

it("drops invalid or saturated observations without blocking stops or durable answers", () => {
  const session = state();
  session.pending.set("held", {
    res: { type: "res", id: "held", ok: true, result: null },
    expires: Infinity,
  });
  const { wire, connect, receive, send, stop } = open({ session });
  wire.ready();
  expect(JSON.parse(String(wire.sent[1]))).toMatchObject({ type: "res", id: "held" });
  expect(wire.sent[2]).toEqual(register);
  expect(send(ask)).toBe(false);
  expect(send(stream)).toBe(false);
  expect(send(new Uint8Array(1025).fill(2))).toBe(false);
  wire.bufferedAmount = 1;
  expect(send(report)).toBe(false);
  expect(send(register)).toBe(true);
  wire.bufferedAmount = 1024;
  expect(send(register)).toBe(false);
  wire.binary(new Uint8Array(1025).fill(2));
  wire.binary(report);
  for (let i = 0; i < 128; i++) wire.binary(Uint8Array.of(2));
  wire.binary(ask);
  expect(receive).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledOnce();
  wire.receive({ type: "stop", reason: "stop" });
  expect(stop).toHaveBeenCalledWith("stop");
  expect(wire.close).not.toHaveBeenCalled();
  expect(session.pending.size).toBe(0);
});

it("isolates broker failures from control traffic", () => {
  for (const connectError of [true, false]) {
    const { wire, receive, close, stop } = open({ connectError });
    receive.mockImplementation(() => {
      throw Error("bad fragment");
    });
    close.mockImplementation(() => {
      throw Error("channel gone");
    });
    wire.ready();
    wire.binary(ask);
    wire.receive({ type: "stop", reason: "drain" });
    expect(stop).toHaveBeenCalledWith("drain");
    expect(wire.close).not.toHaveBeenCalled();
    wire.emit("close", 1000);
  }
});

it("cannot inherit a transport offer from an old device report", () => {
  const hello = { ...body, features: ["localObservationV1", "hostServices"] } as DeviceHello;
  const old = open({ disabled: true, hello });
  expect(offersLocalObservationV1("device-local", old.hello)).toBe(false);
  const active = open({ hello });
  expect(active.hello.body).toMatchObject({ features: ["hostServices", "localObservationV1"] });
  expect(hello.features).toEqual(["localObservationV1", "hostServices"]);
});

it("stops reading and sending immediately on credential replacement", () => {
  const states = new StagedSessionStates();
  const credential = {
    url: "http://localhost",
    orgId: "org",
    deviceId: "machine",
    credential: "fixture",
    reconnectGraceSeconds: 15,
  };
  const { wire, close, send } = open({ session: states.for(credential) });
  wire.ready();
  states.for({ ...credential, credential: "next" });
  expect(close).toHaveBeenCalledOnce();
  expect(send(report)).toBe(false);
  expect(wire.close).toHaveBeenCalledWith(4401, expect.any(String));
});

it("withdraws on loss of host consent or replacement of its epoch without suppressing consent events", () => {
  for (const change of [{ hostServices: false }, { epoch: "e2" }]) {
    const { wire, served, close, send, receive } = open();
    wire.ready();
    const consent = { ...body.consent, revision: 2, ...change };
    expect(served.event({ type: "consent", consent })).toBe(true);
    expect(JSON.parse(String(wire.sent.at(-1)))).toMatchObject({
      type: "event",
      body: { type: "consent", consent },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(send(report)).toBe(false);
    wire.binary(ask);
    expect(receive).not.toHaveBeenCalled();
    expect(wire.close).not.toHaveBeenCalled();
  }
});

it("bounds valid bursts and rate limits malformed traffic before decoding", () => {
  const { wire, receive, connect } = open({ maxFrameBytes: 65536 });
  wire.ready({ maxFrameBytes: 65536, localObservationV1: true });
  expect(connect.mock.calls[0]?.[0].maxBytes).toBe(8192);
  const start = performance.now();
  const now = vi.spyOn(performance, "now").mockReturnValue(start);
  try {
    wire.emit(
      "message",
      [Buffer.alloc(0), Buffer.from(ask.slice(0, 2)), Buffer.from(ask.slice(2))],
      true,
    );
    wire.emit("message", new Uint8Array(ask).buffer, true);
    for (let i = 0; i < 15; i++) wire.binary(ask);
    expect(receive).toHaveBeenCalledTimes(16);
    now.mockReturnValue(start + 1000);
    wire.binary(Uint8Array.of(2));
    wire.binary(ask);
    expect(receive).toHaveBeenCalledTimes(16);
    now.mockReturnValue(start + 21000);
    wire.binary(ask);
    expect(receive).toHaveBeenCalledTimes(17);
  } finally {
    now.mockRestore();
  }
});

async function loopback(run: (client: WebSocket, gateway: WebSocket) => Promise<void>) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing port");
  const accepted = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  try {
    await once(client, "open");
    const [gateway] = (await accepted) as [WebSocket];
    await run(client, gateway);
  } finally {
    client.terminate();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it("rejects invalid UTF-8 text before the device receives a message", async () => {
  await loopback(async (client, gateway) => {
    const message = vi.fn();
    client.on("message", message);
    const error = once(client, "error");
    const closed = once(gateway, "close");
    gateway.send(Buffer.from([0xff]), { binary: false });
    expect((await error)[0]).toMatchObject({ code: "WS_ERR_INVALID_UTF8" });
    expect((await closed)[0]).toBe(1007);
    expect(message).not.toHaveBeenCalled();
  });
});

it("round trips eight challenge fragments and a stop over a real loopback socket", async () => {
  await loopback(async (client, gateway) => {
    const hello = once(gateway, "message");
    const stop = vi.fn(() => client.close());
    const closed = once(gateway, "close");
    const selected = Array.from({ length: 512 }, () => randomUUID());
    const reports: Buffer[] = [];
    const sent: boolean[] = [];
    const session = state();
    serveStagedSession(
      client,
      stagedHello(body),
      { maxFrameBytes: cap },
      {} as Parameters<typeof serveStagedSession>[3],
      session,
      {},
      { kernelStop: stop } as unknown as StagedMachineControl,
      undefined,
      undefined,
      undefined,
      {
        connect({ trySend }) {
          trySend(register);
          return {
            close() {},
            challenge(bytes) {
              const fragment = decodeLocalObservationKernelFrame(bytes, cap);
              sent.push(
                trySend(
                  encodeLocalObservationMachineFrame(
                    {
                      ...service,
                      type: "report",
                      challenge,
                      seq: fragment.index + 1,
                      rows: fragment.treeIds.map((treeId) => ({ treeId, state: "idle" })),
                    },
                    cap,
                  ),
                ),
              );
            },
          };
        },
      },
    );
    const [raw] = await hello;
    expect(
      offersLocalObservationV1("device-local", parseDialInMachineFrame(String(raw), cap)),
    ).toBe(true);
    const registration = once(gateway, "message");
    gateway.send(
      JSON.stringify({
        type: "ready",
        connectionId: "wire",
        maxFrameBytes: cap,
        localObservationV1: true,
      }),
    );
    const [registered, binary] = await registration;
    expect(binary).toBe(true);
    expect(registered).toEqual(register);
    gateway.on("message", (data) => {
      reports.push(Buffer.from(data as Buffer));
    });
    for (let index = 0; index < 8; index++)
      gateway.send(
        encodeLocalObservationKernelFrame(
          {
            ...service,
            type: "challenge",
            challenge,
            index,
            total: 8,
            treeIds: selected.slice(index * 64, (index + 1) * 64),
          },
          cap,
        ),
      );
    gateway.send(JSON.stringify({ type: "stop", reason: "stop" }));
    await closed;
    expect(stop).toHaveBeenCalledWith("stop");
    expect(sent).toEqual(Array(8).fill(true));
    const returned = reports.flatMap((raw, index) => {
      const message = decodeLocalObservationMachineFrame(raw, cap);
      if (message.type !== "report") throw Error("expected report");
      expect(message.seq).toBe(index + 1);
      return message.rows.map((row) => row.treeId);
    });
    expect(returned).toEqual(selected);
    expect(session.pending.size).toBe(0);
  });
});

vi.mock("../src/boot-id.js", async (original) => ({
  ...(await original<typeof import("../src/boot-id.js")>()),
  currentBootId: () => "bafbdedc-3743-4eee-8000-4237be6f70ec",
}));
