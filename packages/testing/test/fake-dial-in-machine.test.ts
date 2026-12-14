import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { parseDialInMachineFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  fakeHostServiceHandler,
  setFakeHostConsent,
} from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A stand-in kernel: answers the hello with `ready`, hands each socket to the test. */
async function kernel() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  cleanups.push(
    () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return { wss, url };
}

describe("FakeDialInMachine", () => {
  it("fake machine answers a req with res carrying the same id", async () => {
    const { wss, url } = await kernel();
    const seen: { headers: Record<string, unknown>; hello: unknown } = {
      headers: {},
      hello: undefined,
    };
    wss.on("connection", (sock, req) => {
      seen.headers = req.headers;
      sock.once("message", (data) => {
        seen.hello = parseDialInMachineFrame(data.toString(), 1024 * 1024);
        sock.send(JSON.stringify({ type: "ready", connectionId: "c1", maxFrameBytes: 65536 }));
      });
    });
    const m = await FakeDialInMachine.connect({
      url,
      credential: "secret",
      hello: { revision: "1" },
    });
    expect(m.connectionId).toBe("c1");
    m.onRequest((body) => ({ echoed: body }));
    const [sockOf] = [...wss.clients];
    const answered = new Promise<string>((resolve) => {
      sockOf?.once("message", (d) => resolve(d.toString()));
    });
    sockOf?.send(JSON.stringify({ type: "req", id: "r1", deadlineMs: 5000, body: { op: "x" } }));
    const res = await answered;
    expect(parseDialInMachineFrame(res, 4096)).toEqual({
      type: "res",
      id: "r1",
      body: { echoed: { op: "x" } },
    });
    expect(seen.headers.authorization).toBe("Bearer secret");
    expect(seen.headers["x-capybara-device-protocol"]).toBe(FAKE_DIAL_IN_PROTOCOL);
    expect(seen.hello).toMatchObject({
      type: "hello",
      protocol: FAKE_DIAL_IN_PROTOCOL,
      body: { revision: "1" },
    });
    const event = new Promise<string>((resolve) => {
      sockOf?.once("message", (d) => resolve(d.toString()));
    });
    await m.send({ revision: "2" });
    expect(parseDialInMachineFrame(await event, 4096)).toEqual({
      type: "event",
      body: { revision: "2" },
    });
    await m.close();
  });

  it("fake machine closes with the server's code", async () => {
    const { wss, url } = await kernel();
    wss.on("connection", (sock) => {
      sock.once("message", () => {
        sock.send(JSON.stringify({ type: "ready", connectionId: "c2", maxFrameBytes: 65536 }));
        sock.close(4002, "replaced");
      });
    });
    const m = await FakeDialInMachine.connect({ url, credential: "s", hello: {} });
    expect(await m.closed).toEqual({ code: 4002, reason: "replaced" });
  });

  it("fake machine rejects when the server closes before ready", async () => {
    const { wss, url } = await kernel();
    wss.on("connection", (sock) => {
      sock.once("message", () => sock.close(4400, "bad hello"));
    });
    await expect(FakeDialInMachine.connect({ url, credential: "s", hello: {} })).rejects.toThrow(
      /4400 bad hello/,
    );
  });
});

it.each([true, false])(
  "answers a pre-ready challenge only with the selected settlement outcome %s",
  async (ok) => {
    const { wss, url } = await kernel();
    const fence = randomUUID(),
      challenge = randomUUID();
    const bootId = randomUUID();
    let reply: unknown;
    wss.on("connection", (ws) =>
      ws.once("message", () => {
        ws.once("message", (data) => {
          reply = parseDialInMachineFrame(data.toString(), 4096);
          ws.send(JSON.stringify({ type: "ready", connectionId: "c", maxFrameBytes: 4096 }));
        });
        ws.send(
          JSON.stringify({
            type: "settle",
            fence,
            challenge,
            evidence: { bootId, operationIds: ["old"] },
          }),
        );
      }),
    );
    const machine = await FakeDialInMachine.connect({
      url,
      credential: "secret",
      protocol: "capybara-device/9",
      hello: {},
      bootId,
      ...(ok && { settle: () => ({ proof: "sameBoot" as const, operationIds: ["old"] }) }),
    });
    expect(reply).toEqual({
      type: "settled",
      fence,
      challenge,
      ok,
      ...(ok && { proof: "sameBoot", operationIds: ["old"] }),
    });
    await machine.close();
  },
);
it("matches host controls to the installed placement and echoes only application bytes", async () => {
  const device = randomUUID(),
    service = "local-agents.agents";
  const handle = fakeHostServiceHandler(device, "local-agents");
  const work = { service, placementId: "p", treeId: "tree" };
  const deadline = { lineageId: "binding", revision: 2, expiresAt: 50000, remainingMs: 30000 };
  setFakeHostConsent(device, service, true);
  await handle({
    op: "service.ensure",
    spec: { name: service },
    host: true,
    placement: { placementId: "p", generation: 1 },
  });
  expect(
    await handle({
      op: "service.request",
      name: service,
      body: "AA==",
      admission: { ...work, deadline },
    }),
  ).toEqual({ ok: true, result: { body: "AA==" } });
  expect(await handle({ op: "refreshDeadline", args: { work, deadline } })).toEqual({
    work,
    lineageId: "binding",
    revision: 2,
  });
  expect(await handle({ op: "stopTree", args: work })).toEqual(work);
  expect(await handle({ op: "stopTree", args: { ...work, placementId: "future" } })).toMatchObject({
    error: { kind: "gone" },
  });
});

it("requires original enrollment and exact placement for a host retirement", async () => {
  const device = randomUUID(),
    machineId = randomUUID(),
    service = "local-agents.agents";
  const handle = fakeHostServiceHandler(device, "local-agents", undefined, machineId);
  const replacement = randomUUID();
  const other = fakeHostServiceHandler(device, "local-agents", undefined, replacement);
  setFakeHostConsent(device, service, true);
  const start = (placementId: string, generation: number) =>
    handle({
      op: "service.ensure",
      spec: { name: service },
      host: true,
      placement: { placementId, generation },
    });
  expect(await start("p1", 1)).toMatchObject({ ok: true });
  const stop = { service, placementId: "p1", machineId };
  const request = { op: "service.stopHost", ...stop };
  expect(await handle({ op: "service.stop", name: service })).toMatchObject({ ok: false });
  expect(await other(request)).toMatchObject({ ok: false });
  expect(await other({ ...request, machineId: replacement })).toMatchObject({ ok: false });
  expect(await handle({ ...request, placementId: "p2" })).toMatchObject({ ok: false });
  expect(await handle(request)).toEqual({ ok: true, result: stop });
  expect(await start("p2", 2)).toMatchObject({ ok: true });
  expect(await handle(request)).toEqual({ ok: true, result: stop });
  expect(await handle({ op: "service.status", name: service })).toMatchObject({
    result: { state: "running" },
  });
});
