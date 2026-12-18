import { randomUUID } from "node:crypto";
import { parseDialInKernelFrame, parseDialInMachineFrame } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  cleanupBody,
  decodeIsolated,
  dispatchPair,
  encodeIsolated,
  GATEWAY_NOT_SENT,
  isolatedFrame,
  isolatedKeys,
  readStoredResult,
  sameSocket,
  storedResult,
  timedBody,
  timedFrame,
  transitClock,
  wireFrameOf,
} from "../../src/dial-in/envelope.js";

const conn = { connectionId: "c-1", maxFrameBytes: 4096 };
const machine = { ...conn, machineId: "m-1" };

describe("the dial-in envelope between the relay and the gateway", () => {
  it("the gateway envelope strips kernel-internal fields before the provider sees a body", () => {
    // what the machine sent, validated strictly (a machine cannot add kernel fields)
    const res = parseDialInMachineFrame(
      JSON.stringify({ type: "res", id: "r-1", body: { op: "x", connectionId: "forged" } }),
      4096,
    );
    expect(res.type).toBe("res");
    const stored = storedResult(res as { id: string; body: unknown }, conn);
    expect(stored).toEqual({
      type: "res",
      id: "r-1",
      body: { op: "x", connectionId: "forged" },
      connectionId: "c-1",
      maxFrameBytes: 4096,
    });
    // as stored and as published on the bus
    for (const raw of [JSON.stringify(stored), stored]) {
      const read = readStoredResult(raw);
      expect(read).toEqual({
        id: "r-1",
        body: { op: "x", connectionId: "forged" },
        connection: conn,
      });
    }
    expect(() =>
      parseDialInMachineFrame(
        JSON.stringify({ type: "res", id: "r-1", body: {}, [GATEWAY_NOT_SENT]: "x" }),
        4096,
      ),
    ).toThrow();
  });

  it("a request goes out without its connection fence, only on that connection", () => {
    const queued = JSON.stringify({
      type: "req",
      id: "q-1",
      deadlineMs: 1000,
      body: { a: 1 },
      ...conn,
    });
    const sent = wireFrameOf(queued, machine);
    expect(sent).toEqual({
      send: { type: "req", id: "q-1", deadlineMs: 1000, body: { a: 1 } },
      text: JSON.stringify({ type: "req", id: "q-1", deadlineMs: 1000, body: { a: 1 } }),
    });
    expect(wireFrameOf(queued, { ...machine, connectionId: "c-2" })).toEqual({
      refuse: expect.stringContaining("connection changed"),
      id: "q-1",
    });
    expect(wireFrameOf(queued, { ...machine, maxFrameBytes: 8192 })).toMatchObject({ id: "q-1" });
  });

  it("dispatches a host stop only to its authenticated enrollment on its pinned socket", () => {
    const machineId = "80000000-0000-4000-8000-000000000001";
    const body = { op: "service.stopHost", service: "ext.agent", machineId, placementId: "p1" };
    const queued = (fields: unknown) =>
      JSON.stringify({ ...conn, type: "req", id: "q", deadlineMs: 500, body: fields });
    const target = { ...conn, machineId };
    expect(cleanupBody(body)).toBe(true);
    expect(timedBody(body)).toBe(false);
    expect(wireFrameOf(queued(body), target)).toMatchObject({ send: { body } });
    expect(wireFrameOf(queued(body), machine)).toHaveProperty("refuse");
    expect(wireFrameOf(queued(body), { ...target, connectionId: "new" })).toHaveProperty("refuse");
    for (const bad of [
      { name: body.service },
      { placementId: undefined },
      { machineId: undefined },
    ]) {
      expect(wireFrameOf(queued({ ...body, ...bad }), target)).toHaveProperty("refuse");
    }
  });

  it("a cancel always goes out; a stop only to the machine it names", () => {
    expect(wireFrameOf(JSON.stringify({ type: "cancel", id: "q-1" }), machine)).toMatchObject({
      send: { type: "cancel", id: "q-1" },
    });
    expect(
      wireFrameOf(JSON.stringify({ type: "stop", reason: "stop", machineId: "m-1" }), machine),
    ).toEqual({
      send: { type: "stop", reason: "stop" },
      text: JSON.stringify({ type: "stop", reason: "stop" }),
    });
    expect(
      wireFrameOf(JSON.stringify({ type: "stop", reason: "stop", machineId: "m-0" }), machine),
    ).toMatchObject({ drop: expect.stringContaining("another machine") });
    expect(wireFrameOf(JSON.stringify({ type: "stop", reason: "drain" }), machine)).toMatchObject({
      send: { type: "stop", reason: "drain" },
    });
    expect(wireFrameOf("not json", machine)).toMatchObject({ drop: expect.any(String) });
    expect(wireFrameOf(JSON.stringify({ type: "res", id: "x" }), machine)).toMatchObject({
      drop: expect.any(String),
    });
  });

  it("the gateway's own refusal carries no body and a stored result needs its connection", () => {
    const refused = storedResult({ id: "q-1" }, conn, "not sent");
    expect(refused).not.toHaveProperty("body");
    expect(readStoredResult(refused)).toEqual({
      id: "q-1",
      body: undefined,
      connection: conn,
      notSent: "not sent",
    });
    expect(() => readStoredResult({ type: "res", id: "q-1", body: 1 })).toThrow("connection");
    expect(() => readStoredResult({ type: "res", id: "q-1", ...conn })).toThrow("body");
  });
});

describe("protocol 10 network lease timing", () => {
  it("charges ten seconds of transit despite an eight second replica offset", async () => {
    const wall = vi.spyOn(Date, "now");
    try {
      wall.mockReturnValue(10000);
      const queued = (await transitClock(async () => [10, 0]))("start");
      wall.mockReturnValue(12000);
      const now = (await transitClock(async () => [20, 0]))("end");
      for (const body of [
        {
          op: "exec",
          args: {
            deadline: { lineageId: "grant", revision: 1, remainingMs: 12000, expiresAt: 22000 },
          },
        },
        { op: "service.network", expiresAt: 22000 },
      ]) {
        expect(() =>
          timedFrame({ id: "q", type: "req", deadlineMs: 30000, body }, queued, now),
        ).toThrow();
      }
      const end = await transitClock(async () => [20, 0]);
      wall.mockReturnValue(11999);
      expect(() => end("end")).toThrow();
    } finally {
      wall.mockRestore();
    }
  });
  const deadline = { lineageId: "lineage", revision: 1, remainingMs: 12000, expiresAt: 20000 };
  it.each(["exec", "backgroundStart", "refreshDeadline", "service.request"])(
    "does not apply lease timing to %s",
    (op) => {
      const key = op === "service.request" ? "admission" : "args";
      const req = {
        type: "req" as const,
        id: "r",
        deadlineMs: 9000,
        body: { op, [key]: { deadline } },
      };
      expect(timedBody(req.body)).toBe(false);
      expect(() => timedFrame(req, 9000, 10000)).toThrow();
    },
  );
  it("times service.network without extending its absolute lease and leaves stops alone", () => {
    const req = {
      type: "req" as const,
      id: "r",
      deadlineMs: 9000,
      body: { op: "service.network", expiresAt: 20000 },
    };
    expect(timedBody(req.body)).toBe(true);
    expect(timedFrame(req, 9000, 10000)).toEqual({ ...req, transportBoundMs: 5000 });
    expect(() => timedFrame(req, 9000, 15000)).toThrow();
    for (const op of ["kill", "service.stop", "stopTree", "lowerCeiling"])
      expect(timedBody({ op, args: { deadline } })).toBe(false);
    expect(timedBody({ op: "service.request", body: { admission: { deadline } } })).toBe(false);
  });
});

it("drops the isolated queue tag even though ordinary requests ignore extra fields", () => {
  const body = { op: "lowerCeiling" };
  const ordinary = { ...conn, type: "req", id: "r", deadlineMs: 1000, body };
  const tagged = {
    type: "isolated.req.v1",
    id: "r",
    pin: conn,
    request: { deadlineMs: 1000, body },
  };
  expect(
    wireFrameOf(JSON.stringify({ ...ordinary, pin: { connectionId: "other" } }), machine),
  ).toMatchObject({ send: { type: "req", id: "r", deadlineMs: 1000, body } });
  const legacy = wireFrameOf(JSON.stringify(tagged), machine);
  expect(legacy).toEqual({ drop: "a queued item has an unknown type" });
  expect(legacy).not.toHaveProperty("send");
});

describe("isolated queue v1", () => {
  const deviceId = randomUUID(),
    connectionId = randomUUID(),
    epoch = randomUUID();
  const pin = {
    role: "gateway",
    deviceId,
    connectionId,
    epoch,
    machineId: randomUUID(),
    orgId: randomUUID(),
    accountId: randomUUID(),
    instanceId: deviceId,
    createdAt: "1760000000.123456",
    programRunId: randomUUID(),
    maxFrameBytes: 4096,
    dispatchGeneration: "[null,2]",
    targetDigest: "b".repeat(64),
    leaseGeneration: "a".repeat(64),
  };
  const body = { op: "lowerCeiling", args: { epoch, revision: 2, outsideSandbox: false } };
  const item = {
    type: "isolated.req.v1",
    id: randomUUID(),
    queuedAt: 1000,
    expiresAt: 3000,
    pin,
    request: { deadlineMs: 2000, body },
  };
  const list = isolatedKeys(deviceId, connectionId).list;
  it("projects exactly the SDK frame and authenticates the original bytes and list", () => {
    const { raw, digest } = encodeIsolated(item);
    const read = (s = raw, d = digest, l = list, now = 1200) => decodeIsolated(s, d, l, 4096, now);
    const verified = read();
    expect(parseDialInKernelFrame(JSON.stringify(isolatedFrame(verified)), 4096)).toStrictEqual({
      type: "req",
      id: item.id,
      ...item.request,
    });
    expect(wireFrameOf(raw, pin)).toHaveProperty("drop");
    for (const s of [
      raw.replace(item.id, randomUUID()),
      raw.replace("outsideSandbox", "hostServices"),
      `${raw} `,
      " ".repeat(8193),
    ])
      expect(() => read(s)).toThrow();
    for (const d of ["", "0".repeat(64)]) expect(() => read(raw, d)).toThrow();
    expect(() => read(raw, digest, `${list}x`)).toThrow();
    expect(() => read(raw, digest, list, 3000)).toThrow();
    expect(() => decodeIsolated(raw, digest, list, 4095, 1200)).toThrow();
  });
  it("requires all fields and refuses extras or noncanonical values at every level", () => {
    for (const path of ["", "pin", "request", "request.body", "request.body.args"]) {
      const fields = (v: unknown) =>
        path
          ? path
              .split(".")
              .reduce<Record<string, unknown>>(
                (o, k) => o[k] as Record<string, unknown>,
                v as Record<string, unknown>,
              )
          : (v as Record<string, unknown>);
      for (const key of [...Object.keys(fields(item)), "unexpected"]) {
        for (const value of [null, undefined]) {
          if (key === "unexpected" && value === undefined) continue;
          const bad = structuredClone(item);
          if (value === undefined) delete fields(bad)[key];
          else fields(bad)[key] = value;
          expect(() => encodeIsolated(bad), `${path}.${key}`).toThrow();
        }
      }
    }
    for (const override of [
      { type: "req" },
      { type: "isolated.req.v2" },
      { queuedAt: -1 },
      { expiresAt: 3001 },
      // Event acks, settings and malformed service bodies are not isolated work.
      { request: { deadlineMs: 2000, body: { op: "service.event.ack", name: "demo.echo" } } },
      { request: { deadlineMs: 2000, body: { op: "settings", args: {} } } },
      { request: { deadlineMs: 2000, body: { op: "service.status", name: "demo.echo", x: 1 } } },
      { request: { deadlineMs: 2000, body: { op: "service.stop", name: "Demo" } } },
      {
        request: {
          deadlineMs: 2000,
          body: { op: "service.request", name: "demo.echo", body: "b2s", timeoutMs: 5 },
        },
      },
      { request: { deadlineMs: 2000, body: { op: "kill", args: { tags: ["t"], extra: 1 } } } },
    ])
      expect(() => encodeIsolated({ ...item, ...override })).toThrow();
    // Host-built ordinary and service work crosses the queue in its strict wire form.
    for (const work of [
      { op: "kill", args: { tags: ["t"] } },
      { op: "service.status", name: "demo.echo" },
      { op: "service.stop", name: "demo.echo" },
      {
        op: "service.stopHost",
        service: "local-agents.agents",
        placementId: "p7",
        machineId: "00000000-0000-4000-8000-000000000007",
      },
      { op: "stopTree", args: { service: "local-agents.agents", placementId: "p7", treeId: "t7" } },
      { op: "service.request", name: "demo.echo", body: "b2sK", timeoutMs: 5000 },
      {
        op: "service.ensure",
        rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
        spec: { name: "demo.echo" },
        ifRunning: true,
      },
    ])
      expect(
        encodeIsolated({ ...item, request: { deadlineMs: 2000, body: work } }).item.request.body,
      ).toStrictEqual(work);
    for (const override of [
      { epoch: randomUUID() },
      { role: "worker" },
      { leaseGeneration: "abc" },
      { dispatchGeneration: "[null, 2]" },
      { dispatchGeneration: "[null,null]" },
      { maxFrameBytes: 16 },
      { programRunId: "a".repeat(5000) },
    ])
      expect(() => encodeIsolated({ ...item, pin: { ...pin, ...override } })).toThrow();
  });
});

it("preserves the absent join and numeric revision byte positions", () => {
  expect(Buffer.from(dispatchPair(null, 7))).toEqual(Buffer.from("[null,7]"));
  expect(Buffer.from(dispatchPair(13, 7))).toEqual(Buffer.from("[13,7]"));
  expect(Buffer.from(dispatchPair(13, 8))).toEqual(Buffer.from("[13,8]"));
});

it("checks each local socket identity independently", () => {
  const live = {
    orgId: randomUUID(),
    accountId: randomUUID(),
    machineId: randomUUID(),
    deviceId: randomUUID(),
    epoch: randomUUID(),
    programRunId: randomUUID(),
    connectionId: randomUUID(),
    leaseGeneration: "a".repeat(64),
    maxFrameBytes: 8192,
  };
  expect(sameSocket(live, live)).toBe(true);
  for (const field of Object.keys(live)) {
    const value =
      field === "maxFrameBytes"
        ? 16384
        : field === "leaseGeneration"
          ? "b".repeat(64)
          : randomUUID();
    expect(sameSocket(live, { ...live, [field]: value }), field).toBe(false);
  }
});
