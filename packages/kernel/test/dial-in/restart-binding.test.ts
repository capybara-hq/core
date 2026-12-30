import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import { restartSocket } from "./restart-binding-fixture.js";

it("requires the original local offer and the matching ready on that socket", async () => {
  const { conn, hello, features, ready, start } = restartSocket();
  const bind = captureRestartOffer(conn, hello);
  expect(bind?.(ready)).toBeUndefined();
  features.pop();
  expect(captureRestartOffer(conn, hello)).toBeUndefined();
  start();
  const { localRestartV1, ...withoutEcho } = ready;
  expect(localRestartV1).toBe(true);
  expect(bind?.(withoutEcho)).toBeUndefined();
  expect(bind?.({ ...ready, connectionId: randomUUID() })).toBeUndefined();
  expect(bind?.({ ...ready, machineId: randomUUID() })).toBeUndefined();
  expect(bind?.({ ...ready, maxFrameBytes: 2048 })).toBeUndefined();
  const binding = bind?.(ready);
  expect(await binding?.link.current()).toBe(true);
  expect(binding?.link).toMatchObject({
    ...conn.identity,
    bootId: hello.program.bootId,
    connectionId: ready.connectionId,
    negotiated: true,
  });
  expect(binding?.link).not.toHaveProperty("pin");
});

it("ignores unsupported or incomplete offers", () => {
  const { conn, hello } = restartSocket();
  expect(captureRestartOffer({ ...conn, provider: "other" }, hello)).toBeUndefined();
  expect(captureRestartOffer({ ...conn, helloEpoch: "other" }, hello)).toBeUndefined();
  expect(captureRestartOffer({ ...conn, programRunId: "other" }, hello)).toBeUndefined();
  for (const field of ["bootId", "debtCommitment"] as const) {
    const program = { ...hello.program };
    delete program[field];
    expect(captureRestartOffer(conn, { ...hello, program })).toBeUndefined();
  }
  for (const change of [
    { bootId: "bad" },
    { os: "linux" },

    { debtCommitment: "bad" },
  ])
    expect(
      captureRestartOffer(conn, { ...hello, program: { ...hello.program, ...change } }),
    ).toBeUndefined();
});

it("rechecks the captured socket on both sides of a lease wait", async () => {
  for (const invalidate of [
    (s: Socket) => s.lease.abort(),
    (s: Socket) => s.conn.ended.abort(),
    (s: Socket) => (s.conn.serving = false),
    (s: Socket) => (s.conn.identity.accountId = "other"),
    (s: Socket) => (s.conn.identity.machineId = randomUUID()),
    (s: Socket) => (s.conn.accepted.plugin = "other"),
    (s: Socket) => (s.conn.helloEpoch = "other"),
    (s: Socket) => (s.conn.connectionId = randomUUID()),
    (s: Socket) => (s.conn.programRunId = randomUUID()),
    (s: Socket) => (s.conn.socket.readyState = 3),
    (s: Socket) => (s.conn.gw.maxFrameBytes = () => 2048),
    (s: Socket) => (s.conn.effectiveCap = 1024),
  ]) {
    const s = restartSocket();
    const bind = captureRestartOffer(s.conn, s.hello);
    const binding = bind?.(s.start());
    expect(await binding?.link.current()).toBe(true);
    s.conn.ownsLease = async () => {
      invalidate(s);
      return true;
    };
    expect(await binding?.link.current()).toBe(false);
  }
});
type Socket = ReturnType<typeof restartSocket>;

it("rejects a socket that locally looks live after losing its shared lease", async () => {
  const { conn, hello, start } = restartSocket();
  const bound = captureRestartOffer(conn, hello)?.(start());
  conn.ownsLease = async () => false;
  expect(bound?.live()).toBe(true);
  expect(await bound?.link.current()).toBe(false);
});
