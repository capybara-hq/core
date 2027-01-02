import { randomUUID } from "node:crypto";
import { DEVICE_DIAL_IN_PROTOCOL as protocol } from "@capybara-hq/plugin-sdk/device-protocol";
import type { HelloFrame } from "../../src/dial-in/gateway/types.js";

export function restartSocket() {
  const identity = { orgId: "o", deviceId: "d", accountId: "a", machineId: randomUUID() as string };
  const consent = { epoch: "epoch-1", revision: 1, outsideSandbox: false, hostServices: true };
  const features = ["hostServices", "localRestartV1Placement"];
  const cap = 524288;
  const lease = new AbortController();
  const handle: { lost: AbortSignal } = { lost: lease.signal };
  const conn = {
    identity,
    deviceId: "d",
    protocol,
    provider: "device-local",
    connectionId: randomUUID() as string,
    programRunId: randomUUID() as string,
    helloEpoch: consent.epoch,
    effectiveCap: cap,
    ended: new AbortController(),
    ready: false,
    serving: false,
    closeReason: "offline" as const,
    lease: handle,
    socket: { bufferedAmount: 0, readyState: 1, OPEN: 1, send: (_text: string) => {} },
    gw: { maxFrameBytes: () => cap },
    accepted: { plugin: "device-local", protocol },
    ownsLease: async () => true,
  };
  const hello: HelloFrame = {
    type: "hello",
    protocol,
    programRunId: conn.programRunId,
    program: {
      version: "1",
      os: "darwin",
      arch: "arm64",
      bootId: randomUUID(),
      debtCommitment: "a".repeat(64),
    },
    transport: { maxFrameBytes: cap },
    body: {
      roots: { workspace: "/w", skills: "/s", tmp: "/t" },
      sessionIsolation: false,
      consent,
      features,
    },
  };
  const ready = {
    type: "ready",
    connectionId: conn.connectionId,
    machineId: identity.machineId,
    maxFrameBytes: cap,
    localRestartV1: true,
  } as const;
  function start() {
    conn.ready = true;
    conn.serving = true;
    return ready;
  }
  return { conn, hello, features, lease, ready, start };
}
