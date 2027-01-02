import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import {
  decodeLocalRestartKernelFrame,
  encodeLocalRestartMachineFrame,
  type LocalRestartChallenge,
  localRestartProofBytes,
  parseDialInKernelFrame,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { DialInGateway } from "../../src/dial-in/gateway.js";
import * as transport from "../../src/dial-in/restart-transport.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { ACCESS_COOKIE } from "../../src/identity/cookies.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { SessionService } from "../../src/identity/sessions.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { waitFor } from "../helpers/runs.js";
import {
  hint,
  host,
  kernel,
  limit,
  mustReserve,
  obligations,
  owner,
  read,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
withVisibleCursor(pin);

function proof(c: LocalRestartChallenge) {
  if (c.phase !== "prepare" && c.phase !== "observe") throw Error("unexpected challenge");
  const { machineId, scope, nonce, attempt, connectionId, bootId } = c;
  const base = {
    type: "restart.proof",
    machineId,
    scope,
    nonce,
    attempt,
    connectionId,
    bootId,
  } as const;
  const reply =
    c.phase === "prepare"
      ? { ...base, phase: c.phase }
      : { ...base, phase: c.phase, observedBootId: c.observedBootId };
  const signature = sign(null, localRestartProofBytes(c, reply, pin), privateKey).toString("hex");
  return Buffer.from(
    encodeLocalRestartMachineFrame({ ...reply, proof: signature }, limit),
  ).toString("utf8");
}

it("carries the original three pending conversations across a negotiated restart without settling them", async () => {
  const credential = `cap_dev_${randomBytes(32).toString("base64url")}`;
  await run(() =>
    host.db.db
      .updateTable("device_machines")
      .set({ credential_hash: sha256Hex(credential) })
      .where("org_id", "=", owner.orgId)
      .where("device_id", "=", owner.deviceId)
      .executeTakeFirstOrThrow(),
  );
  const peer = await secondReplica(true);
  const gw = peer.replica.app.get(DialInGateway);
  const interval = gw.pingIntervalMs;
  gw.pingIntervalMs = 1000;
  // Losing the first hint must leave ready and challenge delivery usable.
  // Only the real heartbeat can republish on this otherwise idle connection.
  const publication = vi
    .spyOn(transport, "publishRestartTransport")
    .mockRejectedValueOnce(Error("unavailable hint store"));
  const received = vi.spyOn(gw, "receiveRestart");
  const onFrame = vi.fn(async () => {});
  const handler = vi.spyOn(gw.handlers, "forDevice").mockResolvedValue({
    plugin: "device-local",
    protocol: DEVICE_DIAL_IN_PROTOCOL,
    handler: { onHello: async () => ({ ok: true as const }), onFrame },
  });
  const sockets: WebSocket[] = [];
  const errors: Error[] = [];
  async function connect(bootId: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${peer.replica.port}/device/connect`, {
      headers: {
        Authorization: `Bearer ${credential}`,
        "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
      },
    });
    sockets.push(socket);
    const messages: Buffer[] = [];
    socket.on("message", (bytes: Buffer) => messages.push(bytes));
    socket.on("error", (error) => errors.push(error));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await once(socket, "open");
    const programRunId = randomUUID();
    socket.send(
      JSON.stringify({
        type: "hello",
        protocol: DEVICE_DIAL_IN_PROTOCOL,
        programRunId,
        program: { os: "darwin", arch: "arm64", version: "fixture", bootId, debtCommitment: pin },
        transport: { maxFrameBytes: limit },
        body: {
          roots: { workspace: "/w", skills: "/s", tmp: "/t" },
          sessionIsolation: false,
          features: ["hostServices", "localRestartV1Placement"],
          consent: { epoch: "epoch-1", revision: 1, hostServices: true, outsideSandbox: false },
        },
      }),
    );
    const first = await waitFor(async () => messages.shift(), 10000, "gateway ready");
    const ready = parseDialInKernelFrame(first.toString(), limit);
    if (ready.type !== "ready" || !ready.localRestartV1) throw Error("missing restart negotiation");
    socket.send(JSON.stringify({ type: "restart.hint", ...hint }));
    const nextChallenge = () =>
      waitFor(
        async () => {
          const bytes = messages.shift();
          if (!bytes || JSON.parse(bytes.toString()).type !== "restart.challenge") return;
          return decodeLocalRestartKernelFrame(bytes, limit);
        },
        10000,
        "restart challenge after ready",
      );
    const challenge = await nextChallenge();
    if (challenge.type !== "restart.challenge") throw Error("missing challenge");
    expect(challenge.connectionId).toBe(ready.connectionId);
    expect(challenge.machineId).toBe(ready.machineId);
    const targets = kernel.app.get(DeviceTargets);
    const route = await waitFor(
      () => targets.restart(owner.deviceId, challenge.machineId),
      10000,
      "restart channel visible on API replica",
    );
    expect(route).toEqual({
      machineId: ready.machineId,
      connectionId: ready.connectionId,
      maxFrameBytes: ready.maxFrameBytes,
      programRunId,
      bootId,
      hint,
    });
    return { socket, challenge, closed, nextChallenge };
  }
  try {
    const snapshot = await run(mustReserve);
    const { scope, work, bootId, machineId } = snapshot;
    const id = scope.snapshotId;
    expect(snapshot.work.treeIds).toHaveLength(3);
    const pending = await obligations();
    expect(pending).toEqual(
      Array(3).fill({
        status: "stopping",
        stopped: false,
        settled: false,
        retired: false,
        stop_acknowledged: false,
        death_reported: false,
        dependencies: 3,
      }),
    );
    const issued = await kernel.app.get(SessionService).create(owner.accountId, {});
    const req = asUser(kernel.http, cookieJar({ [ACCESS_COOKIE]: issued.accessToken }));
    const check = () =>
      req({
        method: "POST",
        url: `/api/v1/orgs/${owner.orgId}/devices/${owner.deviceId}/local-restart/check`,
        payload: { snapshotId: id },
      });
    const before = await connect(snapshot.currentBootId);
    expect((await check()).statusCode).toBe(409);
    expect(publication.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await kernel.app.get(DeviceTargets).current(owner.deviceId)).toMatchObject({
      connectionId: before.challenge.connectionId,
    });
    expect(before.challenge).toMatchObject({ scope, work, machineId, bootId, phase: "prepare" });
    const first = proof(before.challenge);
    before.socket.send(first);
    await waitFor(
      () => run(async () => (await read(id))?.phase === "prepared"),
      10000,
      "committed preparation",
    );
    expect((await check()).statusCode).toBe(409);
    const lost = await before.nextChallenge();
    expect(lost).toMatchObject({
      phase: "observe",
      bootId,
      observedBootId: snapshot.currentBootId,
      connectionId: before.challenge.connectionId,
    });
    if (lost.type !== "restart.challenge") throw Error("missing observation");
    before.socket.close();
    await before.closed;
    const newBoot = snapshot.currentBootId;
    const after = await connect(newBoot);
    expect(after.challenge).toMatchObject({
      scope: snapshot.scope,
      bootId: snapshot.bootId,
      observedBootId: newBoot,
      phase: "observe",
    });
    expect(after.challenge.connectionId).not.toBe(before.challenge.connectionId);
    expect(after.challenge.nonce).not.toBe(lost.nonce);
    expect((await check()).statusCode).toBe(409);
    after.socket.send(proof(lost));
    await waitFor(async () => received.mock.calls.length === 2, 10000, "stale reply received");
    expect(await received.mock.results[1]?.value).toBe(false);
    expect((await run(() => read(id)))?.phase).toBe("prepared");
    after.socket.send(proof(after.challenge));
    await waitFor(
      () => run(async () => (await read(id))?.phase === "observed"),
      10000,
      "committed observation",
    );
    expect(await run(() => read(id))).toMatchObject({
      scope,
      work,
      machineId,
      bootId,
      decisionId: null,
      currentBootId: newBoot,
      observedBootId: newBoot,
      phase: "observed",
    });
    expect(await obligations()).toEqual(pending);
    expect(onFrame).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    for (const socket of sockets) socket.terminate();
    publication.mockRestore();
    gw.pingIntervalMs = interval;
    received.mockRestore();
    handler.mockRestore();
    await peer.close();
  }
});
