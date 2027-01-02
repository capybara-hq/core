import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { beforeAll, expect, it, vi } from "vitest";
import { HostServiceAccess } from "../../src/device-access/host-services.js";
import { prepareRestartIntent } from "../../src/device-access/restart/intent.js";
import { requestRestartRecheck } from "../../src/device-access/restart/recheck.js";
import type { Principal } from "../../src/identity/principal.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import {
  gatewayHost,
  host,
  kernel,
  owner,
  preparationRoute,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();
const sessionId = randomUUID();
let route: Awaited<ReturnType<typeof preparationRoute>>;
const account = {
  id: owner.accountId,
  displayName: "Owner",
  email: null,
  status: "active",
  isSuperAdmin: false,
  mustChangePassword: false,
  createdAt: new Date(),
} as const;
const user = { kind: "user", via: "session", account, sessionId } as const;
beforeAll(() =>
  run(async () => {
    route = await preparationRoute();
    await host.db.db
      .insertInto("sessions")
      .values({
        id: sessionId,
        account_id: owner.accountId,
        current_org_id: owner.orgId,
        refresh_hash: randomUUID(),
        expires_at: sql<Date>`clock_timestamp()+interval '1 hour'`,
      })
      .execute();
  }),
);
function context() {
  const base = gatewayHost();
  return {
    ...base,
    outbox: new OutboxService(base.transactions, base.db, async () => {}),
    targets: {
      restart: vi.fn(
        async (
          _deviceId: string,
          _machineId: string,
        ): ReturnType<
          import("../../src/device-access/restart/route.js").RestartTargets["restart"]
        > => route,
      ),
    },
  };
}
function prepare(ctx = context(), principal: Principal = user) {
  return withOrgScope(owner.orgId, () => prepareRestartIntent(ctx, principal, owner.deviceId));
}
async function rows() {
  return run(async () => {
    const db = host.db.db;
    return {
      attempts: await db
        .selectFrom("device_restart_attempts")
        .select(["phase", "snapshot_id"])
        .where("org_id", "=", owner.orgId)
        .execute(),
      jobs: await db
        .selectFrom("outbox")
        .select(["job_id", "data"])
        .where("org_id", "=", owner.orgId)
        .where("job_name", "=", "device-restart-prepare")
        .execute(),
    };
  });
}

it("rejects ambient transactions, tokens and unrelated or missing sessions", async () => {
  const ctx = context();
  await expect(run(() => prepare(ctx))).rejects.toThrow();
  await expect(prepareRestartIntent(ctx, user, owner.deviceId)).rejects.toThrow();
  for (const p of [
    { kind: "user", via: "pat", account, tokenId: "token" },
    { kind: "service", tokenId: "token", orgId: "o", role: "admin" },
    { ...user, sessionId: randomUUID() },
    { ...user, account: { ...account, id: "other" } },
  ] as const)
    await expect(prepare(ctx, p)).rejects.toThrow();
  expect(await rows()).toEqual({ attempts: [], jobs: [] });
});

it("refuses revoked sessions and never reserves oversized work", async () => {
  const revoked = randomUUID();
  await run(async () => {
    await host.db.db
      .insertInto("sessions")
      .values({
        id: revoked,
        account_id: owner.accountId,
        refresh_hash: randomUUID(),
        expires_at: sql<Date>`clock_timestamp()+interval '1 hour'`,
        revoked_at: new Date(),
      })
      .execute();
  });
  await expect(prepare(context(), { ...user, sessionId: revoked })).rejects.toThrow();
  const ctx = context();
  ctx.targets.restart.mockResolvedValue({
    ...route,
    hint: { ...route.hint, placementId: "forged" },
  });
  expect(await prepare(ctx)).toBeUndefined();
  ctx.targets.restart.mockResolvedValue({ ...route, maxFrameBytes: 512 });
  expect(await prepare(ctx)).toBeUndefined();
  expect(await rows()).toEqual({ attempts: [], jobs: [] });
});

it("requires the live program and boot before saving", async () => {
  for (const candidate of [
    null,
    { ...route, machineId: randomUUID() },
    { ...route, programRunId: randomUUID() },
    { ...route, hint: undefined },
    { ...route, hint: { ...route.hint, bootId: route.bootId } },
    { ...route, bootId: randomUUID() },
  ]) {
    const ctx = context();
    ctx.targets.restart.mockResolvedValue(candidate);
    await expect(prepare(ctx)).rejects.toThrow();
    expect(await rows()).toEqual({ attempts: [], jobs: [] });
  }
});

it("rolls back the notice and snapshot on a lost or replaced route after the outbox write", async () => {
  for (const candidate of [
    null,
    { ...route, connectionId: randomUUID() },
    { ...route, maxFrameBytes: route.maxFrameBytes - 1 },
  ]) {
    const ctx = context();
    const add = ctx.outbox.add.bind(ctx.outbox);
    vi.spyOn(ctx.outbox, "add").mockImplementationOnce(async (notice) => {
      const added = await add(notice);
      ctx.targets.restart.mockResolvedValue(candidate);
      return added;
    });
    await expect(prepare(ctx)).rejects.toThrow();
    expect(ctx.outbox.add).toHaveBeenCalledTimes(1);
    expect(ctx.targets.restart).toHaveBeenLastCalledWith(owner.deviceId, route.machineId);
    expect(await rows()).toEqual({ attempts: [], jobs: [] });
  }
});

it("rolls back the exact work and notice when delivery registration fails", async () => {
  const ctx = context();
  vi.spyOn(ctx.outbox, "add").mockRejectedValueOnce(Error("outbox failed"));
  await expect(prepare(ctx)).rejects.toThrow("outbox failed");
  expect(await rows()).toEqual({ attempts: [], jobs: [] });
});

it("rechecks session lifetime after registering delivery", async () => {
  const ctx = context();
  const add = ctx.outbox.add.bind(ctx.outbox);
  vi.spyOn(ctx.outbox, "add").mockImplementation(async (job) => {
    const saved = await add(job);
    await ctx.db.db
      .updateTable("sessions")
      .set({ expires_at: sql<Date>`clock_timestamp()-interval '1 second'` })
      .where("id", "=", sessionId)
      .execute();
    return saved;
  });
  await expect(prepare(ctx)).rejects.toThrow();
  expect(await rows()).toEqual({ attempts: [], jobs: [] });
});

it("owes only a snapshot pointer once across concurrent owner requests", async () => {
  const calls = await Promise.all([prepare(), prepare()]);
  const { attempts, jobs } = await rows();
  expect(attempts).toHaveLength(1);
  const snapshotId = attempts[0]?.snapshot_id;
  expect(calls).toEqual(Array(2).fill({ state: "preparing", snapshotId }));
  expect(attempts[0]?.phase).toBe("preparing");
  expect(jobs).toEqual([
    { job_id: `device-restart-prepare-${snapshotId}`, data: { orgId: "o", snapshotId } },
  ]);
});

it("retries a missing preparation wakeup only for the exact owner, snapshot and live route", async () => {
  const ctx = context();
  const snapshotId = (await prepare(ctx))?.snapshotId;
  if (!snapshotId) throw Error("missing preparation");
  const retry = (
    id = snapshotId,
    actor: Principal = user,
    phase: "prepare" | "observe" = "prepare",
  ) =>
    withOrgScope(owner.orgId, () => requestRestartRecheck(ctx, actor, owner.deviceId, id, phase));
  const jobs = () =>
    run(() =>
      ctx.db.db
        .selectFrom("outbox")
        .select("data")
        .where("org_id", "=", owner.orgId)
        .where("job_name", "=", "device-restart-recheck")
        .execute(),
    );
  expect(await retry(randomUUID())).toBe(false);
  expect(await retry(snapshotId, user, "observe")).toBe(false);
  await expect(retry(snapshotId, { ...user, sessionId: randomUUID() })).rejects.toThrow();
  ctx.targets.restart
    .mockResolvedValueOnce(route)
    .mockResolvedValueOnce({ ...route, connectionId: randomUUID() });
  await expect(retry()).rejects.toThrow();
  expect(await jobs()).toEqual([]);
  expect(await retry()).toBe(true);
  expect(await jobs()).toEqual([
    {
      data: {
        orgId: owner.orgId,
        snapshotId,
        recheck: {
          phase: "prepare",
          connectionId: route.connectionId,
          generation: 0,
          issuedAt: expect.any(Number),
        },
      },
    },
  ]);
  expect(await Promise.all([retry(), retry()])).toEqual([true, true]);
  const replacement = randomUUID();
  ctx.targets.restart.mockResolvedValue({ ...route, connectionId: replacement });
  expect(await retry()).toBe(true);
  expect(await jobs()).toContainEqual({
    data: expect.objectContaining({
      recheck: expect.objectContaining({ connectionId: replacement }),
    }),
  });
  expect((await rows()).attempts).toEqual([{ phase: "preparing", snapshot_id: snapshotId }]);
});

it("publishes only the pointer and leaves a failed publish retryable", async () => {
  const bus = kernel.app.get<ExtensionContext["bus"]>(KERNEL_BUS);
  const services = kernel.app.get(HostServiceAccess);
  const publish = vi
    .spyOn(bus, "publish")
    .mockRejectedValueOnce(Error("bus unavailable"))
    .mockResolvedValueOnce(undefined);
  try {
    const pointer = { orgId: owner.orgId, snapshotId: randomUUID() };
    const job = { ...pointer, extra: "untrusted" };
    await expect(services.announceRestartPreparation(job)).rejects.toThrow("bus unavailable");
    await services.announceRestartPreparation(job);
    const confirmation = { ...pointer, attempt: randomUUID() };
    const withExtra = { ...confirmation, extra: "untrusted" };
    await services.announceRestartConfirmation(withExtra);
    const delivery = { ...pointer, decisionId: randomUUID() };
    const deliveryJob = { ...delivery, extra: "untrusted" };
    await services.announceRestartDelivery(deliveryJob);
    const retry = {
      ...pointer,
      recheck: { phase: "observe", connectionId: randomUUID(), generation: 1, issuedAt: 1 },
    };
    await expect(services.announceRestartRecheck({ ...retry, extra: true })).rejects.toThrow();
    await services.announceRestartRecheck(retry);
    expect(publish.mock.calls).toEqual([
      ["device.restart-wakeup", pointer],
      ["device.restart-wakeup", pointer],
      ["device.restart-wakeup", confirmation],
      ["device.restart-wakeup", delivery],
      ["device.restart-wakeup", retry],
    ]);
  } finally {
    publish.mockRestore();
  }
});
