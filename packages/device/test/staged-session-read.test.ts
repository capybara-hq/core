import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import {
  decodeLocalSessionReadRequestFrame,
  offersLocalSessionReadV1,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { DebtKeys } from "../src/debt-keys.js";
import { LocalSessionReadBroker } from "../src/services/session-read-broker.js";
import { createStagedSessionState, serveStagedSession } from "../src/staged-session.js";
import { stagedHello } from "./dial-in-wire.js";
import { oldBoot, probeFixture } from "./restart-fixture.js";
import { checked, digest, frame, launch, read, result, revision } from "./session-read-fixture.js";

const cap = 8192;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});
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
    this.emit("close");
  });
  receive(value: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(value)), false);
  }
}
function fixture() {
  const {
    source: { stateDir, cred },
    prepare: { machineId, scope },
  } = probeFixture();
  const keys = new DebtKeys(stateDir, cred, () => oldBoot, vi.fn());
  keys.open(oldBoot)?.ready(machineId);
  const broker = new LocalSessionReadBroker(digest);
  const child = new Socket();
  const writes: Uint8Array[] = [];
  vi.spyOn(child, "write").mockImplementation((chunk) => {
    writes.push(Buffer.from(chunk as Uint8Array));
    return true;
  });
  const detach = broker.attachService({
    socket: child,
    digest,
    placementId: launch.placementId,
    launchId: launch.launchId,
    isCurrent: () => true,
  });
  cleanups.push(detach);
  const consent = { epoch: scope.epoch, revision: 1, outsideSandbox: false, hostServices: true };
  const state = createStagedSessionState({ graceMs: 1000 });
  const open = (optIn = true, transitMs = 20) => {
    const wire = new Wire();
    cleanups.push(() => wire.close());
    const report = stagedHello({
      roots: { workspace: "/w", skills: "/s", tmp: "/t" },
      consent: { ...consent },
      sessionIsolation: false,
      features: ["hostServices"],
    });
    Reflect.set(report.body, "features", ["hostServices", "localSessionReadV1"]);
    report.envelope.program.bootId = oldBoot;
    const session = serveStagedSession(
      wire as unknown as WebSocket,
      report,
      { maxFrameBytes: cap },
      {} as Parameters<typeof serveStagedSession>[3],
      state,
      {},
      undefined,
      undefined,
      undefined,
      keys,
      undefined,
      undefined,
      optIn ? { broker, transitMs, consent: () => ({ ...consent }) } : undefined,
    );
    const hello = parseDialInMachineFrame(wire.sent[0] ?? "", cap);
    const ready = (accept = true) =>
      wire.receive({
        type: "ready",
        connectionId: randomUUID(),
        machineId,
        maxFrameBytes: cap,
        ...(accept && { localSessionReadV1: true }),
      });
    return { session, wire, ready, offered: offersLocalSessionReadV1("device-local", hello) };
  };
  const last = () => decodeLocalSessionReadRequestFrame(writes.at(-1) ?? new Uint8Array(), cap);
  const echo = () => {
    const r = last();
    if (r?.kind !== "ready") throw Error("Missing challenge");
    child.emit("data", frame(r));
    return r;
  };
  return { child, writes, open, echo, consent, state, stateDir, keys, last };
}

it("offers only the trusted lane and preserves an older kernel's ordinary ready", () => {
  const f = fixture();
  const plain = f.open(false);
  expect(plain.offered).toBe(false);
  plain.ready();
  expect(plain.wire.close).toHaveBeenCalled();
  const offered = f.open();
  expect(offered.offered).toBe(true);
  offered.ready(false);
  expect(offered.session.ready()).toBeDefined();
  expect(f.writes).toHaveLength(0);
  expect(f.open(true, 0).offered).toBe(false);
});

it("confirms the exact launch, forwards the bound read then check and never queues replies", async () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  expect(a.wire.sent).toHaveLength(1);
  const r = f.echo();
  expect(JSON.parse(a.wire.sent[1] ?? "null")).toEqual({ type: "local-session-read", body: r });
  const req = { ...read(), readConnectionId: r.readConnectionId };
  const send = (body: unknown) => a.wire.receive({ type: "local-session-read", body });
  send({ ...req, deviceId: "another" });
  send({ ...req, orgId: "another" });
  expect(f.writes).toHaveLength(1);
  send(req);
  const forwarded = f.last();
  if (forwarded?.kind !== "read") throw Error("Missing read");
  expect(forwarded.remainingMs).toBeLessThanOrEqual(req.remainingMs - 20);
  const reply = { ...result(), readConnectionId: r.readConnectionId };
  f.child.emit("data", frame(reply));
  await vi.waitFor(() => expect(a.wire.sent).toHaveLength(3));
  expect(JSON.parse(a.wire.sent[2] ?? "null")).toEqual({ type: "local-session-read", body: reply });
  send({ ...req, kind: "check", revision });
  expect(f.last()?.kind).toBe("check");
  f.child.emit("data", frame({ ...checked, readConnectionId: r.readConnectionId }));
  await vi.waitFor(() => expect(a.wire.sent).toHaveLength(4));
  expect(f.state.pending.size).toBe(0);
  expect(f.state.running.size).toBe(0);
});

it.each(["remove", "supersede", "consent", "stop", "drain", "reduce", "backpressure"] as const)(
  "withholds an in-flight reply on %s",
  async (loss) => {
    const f = fixture();
    const a = f.open();
    a.ready();
    const r = f.echo();
    a.wire.receive({
      type: "local-session-read",
      body: { ...read(), readConnectionId: r.readConnectionId },
    });
    expect(f.last()?.kind).toBe("read");
    if (loss === "remove") unlinkSync(join(f.stateDir, "continuity"));
    if (loss === "supersede") f.keys.open(oldBoot);
    if (loss === "consent") f.consent.revision++;
    if (loss === "stop") a.wire.receive({ type: "stop", reason: "stop" });
    if (loss === "drain") f.state.draining = true;
    if (loss === "reduce")
      f.state.running.set("r", {
        op: "lowerCeiling",
        ctl: new AbortController(),
        done: Promise.resolve(),
      });
    if (loss === "backpressure") a.wire.bufferedAmount = 1;
    f.child.emit("data", frame({ ...result(), readConnectionId: r.readConnectionId }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.wire.sent).toHaveLength(2);
    expect(f.state.pending.size).toBe(0);
    expect(a.wire.close).not.toHaveBeenCalled();
  },
);

it("does not carry registration or a reply into the next socket", async () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  const r = f.echo();
  a.wire.receive({
    type: "local-session-read",
    body: { ...read(), readConnectionId: r.readConnectionId },
  });
  const b = f.open();
  b.ready();
  const second = f.echo();
  expect(second.readConnectionId).not.toBe(r.readConnectionId);
  f.child.emit("data", frame({ ...result(), readConnectionId: r.readConnectionId }));
  await new Promise((resolve) => setImmediate(resolve));
  expect(a.wire.sent).toHaveLength(2);
  expect(b.wire.sent).toHaveLength(2);
  expect(f.state.pending.size).toBe(0);
});

it("rejects an enrollment change between offer and ordinary ready without requiring restart support", () => {
  const f = fixture();
  const a = f.open();
  expect(a.offered).toBe(true);
  const dir = join(f.stateDir, readdirSync(f.stateDir).find((n) => n.startsWith("debt-")) ?? "");
  const file = join(dir, readdirSync(dir).find((n) => n.endsWith(".json")) ?? "");
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, bootId: randomUUID() }));
  a.ready();
  expect(a.session.ready()).toBeDefined();
  expect(f.writes).toHaveLength(0);
});

it.each(["busy", "throw"])("keeps the daemon available after a %s registration socket", (mode) => {
  const f = fixture();
  const a = f.open();
  a.ready();
  if (mode === "busy") a.wire.bufferedAmount = 1;
  else
    a.wire.send = () => {
      throw Error("socket unavailable");
    };
  const first = f.echo();
  expect(a.wire.sent).toHaveLength(1);
  expect(f.child.destroyed).toBe(false);
  const b = f.open();
  b.ready();
  const second = f.echo();
  expect(second.readConnectionId).not.toBe(first.readConnectionId);
  expect(b.wire.sent).toHaveLength(2);
});

it("withholds a reply if the supervised service exits before upstream publication", async () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  const r = f.echo();
  a.wire.receive({
    type: "local-session-read",
    body: { ...read(), readConnectionId: r.readConnectionId },
  });
  f.child.emit("data", frame({ ...result(), readConnectionId: r.readConnectionId }));
  queueMicrotask(() => f.child.emit("end"));
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.child.destroyed).toBe(true);
  expect(a.wire.sent).toHaveLength(2);
});

it("retains the original read deadline through publication of a longer check", async () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  const r = f.echo();
  const wall = Date.now();
  const start = performance.now();
  let offset = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => wall + offset);
  const elapsed = vi.spyOn(performance, "now").mockImplementation(() => start + offset);
  try {
    const req = { ...read(), readConnectionId: r.readConnectionId };
    a.wire.receive({ type: "local-session-read", body: { ...req, remainingMs: 2000 } });
    f.child.emit("data", frame({ ...result(), readConnectionId: r.readConnectionId }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.wire.sent).toHaveLength(3);
    a.wire.receive({ type: "local-session-read", body: { ...req, kind: "check", revision } });
    expect(f.last()?.kind).toBe("check");
    f.child.emit("data", frame({ ...checked, readConnectionId: r.readConnectionId }));
    queueMicrotask(() => {
      offset = 2001;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.wire.sent).toHaveLength(3);
  } finally {
    elapsed.mockRestore();
    clock.mockRestore();
  }
});

it.each(["closing", "superseded", "reducing"] as const)(
  "registers the same daemon after a reply during %s",
  (change) => {
    const f = fixture();
    const a = f.open();
    a.ready();
    const r = f.echo();
    a.wire.receive({
      type: "local-session-read",
      body: { ...read(), readConnectionId: r.readConnectionId },
    });
    expect(f.last()?.kind).toBe("read");
    if (change === "closing") a.wire.readyState = 2;
    if (change === "superseded") f.keys.open(oldBoot);
    if (change === "reducing")
      f.state.running.set("r", {
        op: "lowerCeiling",
        ctl: new AbortController(),
        done: Promise.resolve(),
      });
    f.child.emit("data", frame({ ...result(), readConnectionId: r.readConnectionId }));
    expect(a.wire.sent).toHaveLength(2);
    expect(f.child.destroyed).toBe(false);
    f.state.running.delete("r");
    const b = f.open();
    b.ready();
    const next = f.echo();
    expect(next.readConnectionId).not.toBe(r.readConnectionId);
    expect(b.wire.sent).toHaveLength(2);
  },
);

it("does not excuse an unsolicited reply during transport loss", () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  const r = f.echo();
  a.wire.receive({
    type: "local-session-read",
    body: { ...read(), readConnectionId: r.readConnectionId },
  });
  expect(f.last()?.kind).toBe("read");
  a.wire.readyState = 2;
  f.child.emit("data", frame({ ...result(1), readConnectionId: r.readConnectionId }));
  expect(f.child.destroyed).toBe(true);
  expect(a.wire.sent).toHaveLength(2);
});

it("allows a fresh echo after the upstream socket closes during the first echo", () => {
  const f = fixture();
  const a = f.open();
  a.ready();
  a.wire.readyState = 2;
  const r = f.echo();
  expect(f.child.destroyed).toBe(false);
  expect(a.wire.sent).toHaveLength(1);
  const b = f.open();
  b.ready();
  expect(f.echo().readConnectionId).not.toBe(r.readConnectionId);
  expect(b.wire.sent).toHaveLength(2);
});
