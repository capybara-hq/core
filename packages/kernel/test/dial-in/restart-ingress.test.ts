import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { handleTextFrame } from "../../src/dial-in/gateway/frames.js";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import type { ConnectionContext } from "../../src/dial-in/gateway/types.js";
import { restartSocket } from "./restart-binding-fixture.js";

function fixture() {
  const { conn, hello, start, lease } = restartSocket();
  const restart = captureRestartOffer(conn, hello)?.(start());
  if (!restart) throw Error("missing synthetic channel");
  const close = vi.fn(async () => {});
  const store = vi.fn();
  const warn = vi.fn();
  const receiveRestart = vi.fn(async () => true);
  const rate = vi.fn(async () => 1);
  const socket = Object.assign(conn, {
    state: "holding",
    close,
    store,
    restart,
    gw: {
      ...conn.gw,
      receiveRestart,
      resumeRestart: vi.fn(),
      leaseTtlMs: () => 10000,
      pingIntervalMs: 1000,
      redis: { eval: rate, set: vi.fn() },
      log: { warn },
    },
  }) as unknown as ConnectionContext;
  const proof = JSON.stringify({
    type: "restart.proof",
    phase: "prepare",
    scope: {
      snapshotId: randomUUID(),
      sequence: 1,
      orgId: "o",
      ownerId: "a",
      deviceId: "d",
      epoch: "epoch-1",
      scopeDigest: "b".repeat(64),
      expiresAt: 1800000000000,
    },
    machineId: conn.identity.machineId,
    bootId: hello.program.bootId,
    connectionId: conn.connectionId,
    attempt: randomUUID(),
    nonce: randomUUID(),
    proof: "a".repeat(128),
  });
  const send = (text = proof) => handleTextFrame(socket, text);
  return { socket, restart, proof, close, store, warn, receiveRestart, rate, send, lease };
}

it("passes only the original text bytes to the negotiated restart channel", async () => {
  const s = fixture();
  const text = ` ${s.proof}`;
  await s.send(text);
  expect(s.receiveRestart).toHaveBeenCalledWith(s.restart, Buffer.from(text));
  await s.send(JSON.stringify({ type: "restart.refused", attempt: randomUUID(), reason: "busy" }));
  expect(s.receiveRestart).toHaveBeenCalledTimes(1);
  expect(s.store).not.toHaveBeenCalled();
  expect(s.close).not.toHaveBeenCalled();
});

it("refuses unnegotiated, expired, malformed or oversize restart traffic before storage", async () => {
  for (const change of [
    (s: Fixture) => {
      s.socket.restart = undefined;
    },
    (s: Fixture) => s.lease.abort(),
    (s: Fixture) => {
      s.socket.gw.maxFrameBytes = () => 1024;
    },
    (s: Fixture) => {
      s.proof = s.proof.replace('"sequence":1', '"sequence":1,"sequence":1');
    },
    (s: Fixture) => {
      s.proof = s.proof.replace('"sequence":1', '"sequence":1.0');
    },
    (s: Fixture) => {
      s.proof += " ".repeat(524288);
    },
    (s: Fixture) => {
      s.proof = s.proof.replace("restart.proof", "restart.challenge");
    },
  ]) {
    const s = fixture();
    change(s);
    await s.send(s.proof);
    expect(s.close).toHaveBeenCalled();
    expect(s.receiveRestart).not.toHaveBeenCalled();
    expect(s.store).not.toHaveBeenCalled();
    expect(JSON.stringify(s.warn.mock.calls)).not.toContain("a".repeat(128));
  }
});
type Fixture = ReturnType<typeof fixture>;

it("bounds overlapping work and checks the live connection again after rate admission", async () => {
  const s = fixture();
  let resume!: (count: number) => void;
  s.rate.mockReturnValueOnce(
    new Promise<number>((resolve) => {
      resume = resolve;
    }),
  );
  const pending = Array.from({ length: 20 }, () => s.send());
  await vi.waitFor(() => expect(s.rate).toHaveBeenCalledTimes(1));
  s.lease.abort();
  resume(1);
  await Promise.all(pending);
  expect(s.receiveRestart).not.toHaveBeenCalled();
  expect(s.rate).toHaveBeenCalledTimes(1);
});

it("contains storage errors and rejects over-budget work without disrupting ordinary traffic", async () => {
  const s = fixture();
  s.rate.mockResolvedValueOnce(100000);
  await s.send();
  expect(s.receiveRestart).not.toHaveBeenCalled();
  s.receiveRestart.mockRejectedValueOnce(Error("private-data"));
  await s.send();
  await s.send();
  expect(s.receiveRestart).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(s.warn.mock.calls)).not.toContain("private-data");
  expect(s.close).not.toHaveBeenCalled();
});

it("keeps a bounded FIFO while a previous reply commits and leaves ordinary results alone", async () => {
  const s = fixture();
  let finish!: (value: boolean) => void;
  s.receiveRestart.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      finish = resolve;
    }),
  );
  const batch = Array.from({ length: 10 }, (_, i) => " ".repeat(i) + s.proof);
  const pending = batch.map(s.send);
  await vi.waitFor(() => expect(s.receiveRestart).toHaveBeenCalledTimes(1));
  expect(s.rate).toHaveBeenCalledTimes(1);
  const ordinary = { type: "res", id: randomUUID(), body: JSON.parse(s.proof) };
  await s.send(JSON.stringify(ordinary));
  expect(s.store).toHaveBeenCalledWith(ordinary);
  finish(true);
  await Promise.all(pending);
  expect(s.receiveRestart.mock.calls).toEqual(
    batch.slice(0, 4).map((text) => [s.restart, Buffer.from(text)]),
  );
});

it("accepts one bounded placement hint on the live lease without consuming a proof", async () => {
  const s = fixture();
  const hint = { placementId: randomUUID(), bootId: randomUUID() };
  const wire = JSON.stringify({ type: "restart.hint", ...hint });
  await s.send(wire);
  await s.send(wire);
  await s.send(wire.replace(hint.bootId, randomUUID()));
  expect(s.restart.link.hint).toEqual(hint);
  expect(s.socket.gw.redis.set).toHaveBeenCalledOnce();
  expect(s.socket.gw.resumeRestart).toHaveBeenCalledOnce();
  expect(s.receiveRestart).not.toHaveBeenCalled();
  expect(s.store).not.toHaveBeenCalled();
  const lost = fixture();
  lost.socket.ownsLease = async () => false;
  await lost.send(wire);
  expect(lost.restart.link.hint).toBeUndefined();
  for (const bad of [
    wire.replace(hint.bootId, "bad"),
    wire.replace(hint.placementId, "../x"),
    wire.replace("{", '{"proof":"fake",'),
    wire.replace("{", '{"bootId":"fake",'),
    wire + " ".repeat(513),
  ]) {
    const rejected = fixture();
    await rejected.send(bad);
    expect(rejected.restart.link.hint).toBeUndefined();
    expect(rejected.close).toHaveBeenCalled();
  }
});
