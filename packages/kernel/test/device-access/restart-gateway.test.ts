import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  decodeLocalRestartKernelFrame,
  encodeLocalRestartMachineFrame,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import * as clocks from "../../src/device-access/restart/probe.js";
import { requestRestartRecheck } from "../../src/device-access/restart/recheck.js";
import { cancelRestartReview, openRestartReview } from "../../src/device-access/restart/review.js";
import { handleTextFrame } from "../../src/dial-in/gateway/frames.js";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import {
  dispatchRestartNotice,
  resumeRestart,
} from "../../src/dial-in/gateway/restart-dispatch.js";
import type { ConnectionContext } from "../../src/dial-in/gateway/types.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
import { asOwner, principal } from "./restart-review-fixture.js";
import {
  gatewayHost,
  hint,
  host,
  limit,
  mustReserve,
  owner,
  read,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
withVisibleCursor(pin);

it("sends only committed work to the captured socket and checks the enrollment again on response", async () => {
  const first = await run(mustReserve);
  const id = first.scope.snapshotId;
  const g = gatewayHost();
  const machine = await run(() =>
    host.db.db
      .selectFrom("device_machines")
      .select("program_run_id")
      .where("org_id", "=", owner.orgId)
      .where("id", "=", first.machineId)
      .executeTakeFirstOrThrow(),
  );
  const sent: string[] = [];
  function socket() {
    const s = restartSocket();
    const { conn, hello } = s;
    conn.identity.machineId = first.machineId;
    conn.programRunId = hello.programRunId = machine.program_run_id ?? "";
    hello.program.bootId = first.currentBootId;
    hello.program.debtCommitment = pin;
    conn.socket.send = (text) => {
      expect(currentStore()).toBeUndefined();
      sent.push(text);
    };
    const bind = () => {
      const binding = captureRestartOffer(
        conn,
        hello,
      )?.({ ...s.start(), machineId: first.machineId });
      if (!binding) throw Error("no binding");
      binding.offer(hint);
      return binding;
    };
    return { ...s, bind };
  }
  const initial = socket();
  const binding = initial.bind();
  const send = (b = binding) => b.send(g, id, "prepare");
  expect(await run(() => send())).toBe(false);
  expect(await withOrgScope("other", () => send())).toBe(false);
  expect(await binding.send(g, randomUUID(), "prepare")).toBe(false);
  const mismatch = socket();
  mismatch.hello.program.debtCommitment = "c".repeat(64);
  expect(await send(mismatch.bind())).toBe(false);
  mismatch.hello.program.debtCommitment = pin;
  mismatch.conn.programRunId = mismatch.hello.programRunId = randomUUID();
  expect(await send(mismatch.bind())).toBe(false);
  const rotated = socket();
  rotated.conn.helloEpoch = "epoch-2";
  const body = rotated.hello.body as { consent: { epoch: string } };
  body.consent.epoch = "epoch-2";
  expect(await send(rotated.bind())).toBe(false);
  const changedConsent = socket();
  const revised = changedConsent.hello.body as { consent: { revision: number } };
  revised.consent.revision++;
  expect(await send(changedConsent.bind())).toBe(false);
  const stale = socket();
  stale.conn.ownsLease = async () => Boolean(currentStore());
  expect(await send(stale.bind())).toBe(false);
  expect(sent).toEqual([]);
  const payload = { orgId: owner.orgId, snapshotId: id };
  const notify = (message: unknown) => dispatchRestartNotice(g, [{ restart: binding }], message);
  for (const bad of [
    null,
    [],
    { ...payload, orgId: "other" },
    { ...payload, snapshotId: randomUUID() },
    { ...payload, phase: "observe" },
    { ...payload, snapshotId: "bad" },
  ])
    expect(await notify(bad)).toBe(false);
  expect(await withOrgScope("other", () => notify(payload))).toBe(false);
  expect(await run(() => notify(payload))).toBe(false);
  expect(await dispatchRestartNotice(g, [], payload)).toBe(false);
  expect(await dispatchRestartNotice(g, [{ restart: stale.bind() }], payload)).toBe(false);
  expect(sent).toEqual([]);
  const reconnect = socket();
  const fresh = reconnect.bind();
  expect(await dispatchRestartNotice(g, [{ restart: fresh }, { restart: binding }], payload)).toBe(
    false,
  );
  expect(await resumeRestart(g, fresh)).toBe(true);
  expect(sent).toHaveLength(1);
  expect(
    decodeLocalRestartKernelFrame(new TextEncoder().encode(sent.shift()), limit),
  ).toMatchObject({
    phase: "prepare",
    connectionId: reconnect.conn.connectionId,
    scope: first.scope,
  });
  reconnect.lease.abort();
  expect(await resumeRestart(g, fresh)).toBe(false);
  expect((await Promise.all([notify(payload), notify(payload)])).sort()).toEqual([false, true]);
  expect(await resumeRestart(g, binding)).toBe(false);
  expect(await send()).toBe(false);
  expect(sent).toHaveLength(1);
  const probe = decodeLocalRestartKernelFrame(new TextEncoder().encode(sent[0]), limit);
  if (probe.type !== "restart.challenge" || probe.phase !== "prepare")
    throw Error("unexpected probe");
  expect(probe.scope).toEqual(first.scope);
  const { scope, bootId, machineId, connectionId, nonce, attempt } = probe;
  const evidence = {
    scope,
    bootId,
    machineId,
    connectionId,
    nonce,
    attempt,
    type: "restart.proof",
    phase: "prepare",
  } as const;
  const wire = encodeLocalRestartMachineFrame(
    {
      ...evidence,
      proof: sign(null, localRestartProofBytes(probe, evidence, pin), privateKey).toString("hex"),
    },
    limit,
  );
  const receive = () => binding.receive(g, wire);
  expect(await socket().bind().receive(g, wire)).toBe(false);
  expect(await run(receive)).toBe(false);
  expect(await withOrgScope("other", receive)).toBe(false);
  const changeRun = (value: string) =>
    run(() =>
      host.db.db
        .updateTable("device_machines")
        .set({ program_run_id: value })
        .where("org_id", "=", owner.orgId)
        .where("id", "=", machineId)
        .execute(),
    );
  await changeRun(randomUUID());
  expect(await receive()).toBe(false);
  expect((await run(() => read(id)))?.phase).toBe("preparing");
  await changeRun(initial.conn.programRunId);
  const inbound = Object.assign(initial.conn, {
    state: "holding",
    restart: binding,
    gw: {
      ...initial.conn.gw,
      redis: { eval: async () => 1 },
      resumeRestart: vi.fn(),
      receiveRestart: (channel: typeof binding, bytes: Uint8Array) => channel.receive(g, bytes),
    },
  }) as unknown as ConnectionContext;
  await withOrgScope(owner.orgId, () =>
    handleTextFrame(inbound, Buffer.from(wire).toString("utf8")),
  );
  expect(await receive()).toBe(false);
  expect((await run(() => read(id)))?.phase).toBe("prepared");

  expect(await notify(payload)).toBe(false);
  initial.lease.abort();
  const next = socket();
  const newBoot = first.currentBootId;
  next.hello.program.bootId = newBoot;
  const nextRun = randomUUID();
  next.hello.programRunId = next.conn.programRunId = nextRun;

  await changeRun(nextRun);
  const connected = next.bind();
  expect(await binding.send(g, id, "observe")).toBe(false);
  expect(await dispatchRestartNotice(g, [{ restart: connected }], payload)).toBe(false);
  expect(await resumeRestart(g, connected)).toBe(true);
  expect(await connected.send(g, id, "observe")).toBe(false);
  expect(sent).toHaveLength(2);
  const observation = decodeLocalRestartKernelFrame(new TextEncoder().encode(sent[1]), limit);
  if (observation.type !== "restart.challenge" || observation.phase !== "observe")
    throw Error("expected observation");
  expect(observation).toMatchObject({
    scope,
    bootId,
    observedBootId: newBoot,
    connectionId: next.conn.connectionId,
  });
  const observed = {
    ...evidence,
    phase: "observe",
    observedBootId: newBoot,
    connectionId: next.conn.connectionId,
    attempt: observation.attempt,
    nonce: observation.nonce,
  } as const;
  const result = encodeLocalRestartMachineFrame(
    {
      ...observed,
      proof: sign(null, localRestartProofBytes(observation, observed, pin), privateKey).toString(
        "hex",
      ),
    },
    limit,
  );
  expect(await binding.receive(g, result)).toBe(false);
  expect(await connected.receive(g, result)).toBe(true);
  expect(await connected.receive(g, result)).toBe(false);
  expect(await run(() => read(id))).toMatchObject({
    phase: "observed",
    bootId,
    observedBootId: newBoot,
  });

  const { user } = await principal();
  const connection = {
    connectionId: next.conn.connectionId,
    maxFrameBytes: limit,
    programRunId: nextRun,
  };
  const targets = {
    cleanup: async () => connection,
    restart: async () => ({ ...connection, machineId, bootId: newBoot }),
  };
  const messages: unknown[] = [];
  const ctx = { ...g, targets };
  const retry = () =>
    asOwner(() =>
      requestRestartRecheck(
        {
          ...ctx,
          outbox: {
            add: async (job) => {
              messages.push(job.data);
              return true;
            },
          },
        },
        user,
        owner.deviceId,
        id,
        "observe",
      ),
    );
  const open = () => asOwner(() => openRestartReview(ctx, user, owner.deviceId));
  expect(await retry()).toBe(false);
  const review = await open();
  if (!review) throw Error("missing review");
  expect(await retry()).toBe(false);
  expect(messages).toEqual([]);
  expect(await asOwner(() => cancelRestartReview(ctx, user, owner.deviceId, review.reviewId))).toBe(
    true,
  );
  expect(await open()).toBeUndefined();
  expect(await retry()).toBe(true);
  const wake = () => dispatchRestartNotice(g, [{ restart: connected }], messages[0]);
  expect(await notify(messages[0])).toBe(false);
  expect(
    await dispatchRestartNotice(g, [{ restart: connected }, { restart: connected }], messages[0]),
  ).toBe(false);
  expect(await withOrgScope("other", wake)).toBe(false);
  expect((await Promise.all([wake(), wake()])).sort()).toEqual([false, true]);
  expect(sent).toHaveLength(3);
  expect(await retry()).toBe(false);
  expect(await wake()).toBe(false);
  expect(await open()).toBeUndefined();
  const proof = decodeLocalRestartKernelFrame(new TextEncoder().encode(sent[2]), limit);
  if (proof.type !== "restart.challenge" || proof.phase !== "observe")
    throw Error("missing fresh challenge");
  expect(proof.attempt).not.toBe(observation.attempt);
  const evidence2 = { ...observed, attempt: proof.attempt, nonce: proof.nonce };
  const reply = encodeLocalRestartMachineFrame(
    {
      ...evidence2,
      proof: sign(null, localRestartProofBytes(proof, evidence2, pin), privateKey).toString("hex"),
    },
    limit,
  );
  expect(await connected.receive(g, result)).toBe(false);
  expect(await connected.receive(g, reply)).toBe(true);
  expect(await wake()).toBe(false);
  const reopened = await open();
  expect(reopened?.reviewId).toBeDefined();
  expect(reopened?.reviewId).not.toBe(review.reviewId);
  expect(sent).toHaveLength(3);
  if (!reopened) throw Error("missing replacement review");
  // Only the review clock advances. The evidence dates remain immutable.
  expect(await retry()).toBe(false);
  const clock = vi.spyOn(clocks, "restartClock").mockResolvedValue(reopened.deadline);
  try {
    expect(await open()).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
  expect(await retry()).toBe(true);
  expect(await wake()).toBe(false);
  expect(await dispatchRestartNotice(g, [{ restart: connected }], messages[1])).toBe(true);
  expect(sent).toHaveLength(4);
});
