import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hasTitleAuthority } from "../../src/conversations/external/service/title-authority.js";
import type { LocalTitleCandidate } from "../../src/db/kernel-schema.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import {
  createOrgWithProviders,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { localLaunch, observationReservations } from "./action-fixture.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel;
let db: KernelDb, accountId: string, orgId: string;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"], db: { rls: "enforce" } }),
  );
  db = k.app.get(KernelDb);
  accountId = (
    await k.app
      .get(AccountsService)
      .createLocal({ login: "owner", displayName: "Owner", password: PW })
  ).id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
});

afterAll(async () => {
  await k?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

const accepted = JSON.stringify({ outcome: "accepted", launch: true });

async function admission() {
  const f = await localLaunch(db, orgId, accountId);
  const { id, modeId, machineId, treeId, turnId, messageId, placement_id: placementId } = f;
  const { deviceId } = f.who;
  const placement = await db
    .selectFrom("device_service_placements")
    .select(["digest", "epoch"])
    .where("placement_id", "=", placementId)
    .executeTakeFirstOrThrow();
  const { reserve } = await observationReservations(
    db,
    k.app.get(OutboxService),
    { orgId, accountId, deviceId, machineId, placementId, instanceId: deviceId, ...placement },
    id,
    modeId,
    f.bindingId,
  );
  const { key, row } = await reserve(treeId);
  const binding = { decisionId: messageId, bindingId: row.bindingId, placementId, treeId };
  const candidate = { accountId, deviceId, modeId, turnId, binding };
  const message = () => db.updateTable("device_host_decisions").where("id", "=", messageId);
  const scope = {
    agent: "claude",
    mode: "manual",
    initiator: "person",
    root: `~/.capybara/workspace/${deviceId}`,
  };
  await message()
    .set({ scope: JSON.stringify(scope), decision: accepted })
    .execute();
  const check = (value: LocalTitleCandidate = candidate) => hasTitleAuthority(db, orgId, id, value);
  const confirm = async () => expect(await confirmTree(db.db, key, 1)).toBe(true);
  return { ...f, message, check, confirm, candidate, reserve, scope };
}

it("requires both accepted receipts and a confirmed, open launch before cleanup", async () => {
  await withOrgScope(orgId, async () => {
    const { message, check, confirm, launch, id, scope } = await admission();
    expect(await check()).toBe(false);
    await confirm();
    expect(await check()).toBe(true);
    for (const decision of [
      null,
      '{"outcome":"accepted"}',
      '{"outcome":"accepted","launch":"true"}',
      '{"outcome":"unsent","launch":true}',
    ]) {
      await message().set({ decision }).execute();
      expect(await check()).toBe(false);
    }
    await message().set({ decision: accepted, dispatched_at: null }).execute();
    expect(await check()).toBe(false);
    await message().set({ dispatched_at: new Date(), scope: "{}" }).execute();
    expect(await check()).toBe(false);
    await message()
      .set({ scope: JSON.stringify(scope) })
      .execute();
    expect(await check()).toBe(true);
    await launch().set({ outcome: null }).execute();
    expect(await check()).toBe(false);
    await launch().set({ outcome: "accepted" }).execute();
    const conversation = () => db.updateTable("conversations").where("id", "=", id);
    for (const seq of [0, 2]) {
      await conversation().set({ external_delivered_seq: seq }).execute();
      expect(await check()).toBe(false);
    }
    await conversation().set({ external_delivered_seq: 1 }).execute();
    expect(await check()).toBe(true);
    await message().set({ closed_at: new Date() }).execute();
    expect(await check()).toBe(false);
  });
});

it("pins the original owner, device, mode, message and tree across a replacement", async () => {
  await withOrgScope(orgId, async () => {
    const { id, candidate, check, confirm, reserve } = await admission();
    await confirm();
    expect(await check()).toBe(true);
    expect(await hasTitleAuthority(db, randomUUID(), id, candidate)).toBe(false);
    expect(await hasTitleAuthority(db, orgId, randomUUID(), candidate)).toBe(false);
    const { binding, ...unbound } = candidate;
    expect(await check(unbound)).toBe(false);
    for (const field of ["accountId", "modeId", "deviceId", "turnId"]) {
      expect(await check({ ...candidate, [field]: randomUUID() })).toBe(false);
    }
    for (const field of Object.keys(binding)) {
      expect(await check({ ...candidate, binding: { ...binding, [field]: randomUUID() } })).toBe(
        false,
      );
    }
    const next = await reserve(randomUUID());
    expect(await confirmTree(db.db, next.key, 1)).toBe(true);
    expect(await check()).toBe(false);
  });
});

it("rejects a dead tree, acknowledged stop, invalid machine ceiling or revoked person mode", async () => {
  await withOrgScope(orgId, async () => {
    const { confirm, check, launch, modeId, machineId } = await admission();
    await confirm();
    expect(await check()).toBe(true);
    await launch().set({ death_reported: true }).execute();
    expect(await check()).toBe(false);
    await launch().set({ death_reported: false, stop_acknowledged: true }).execute();
    expect(await check()).toBe(false);
    await launch().set({ stop_acknowledged: false }).execute();
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    const { consent } = await db
      .selectFrom("device_machines")
      .select("consent")
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow();
    await machine().set({ consent: "{}" }).execute();
    expect(await check()).toBe(false);
    await machine()
      .set({ consent: JSON.stringify(consent) })
      .execute();
    expect(await check()).toBe(true);
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "archived" })
      .where("id", "=", modeId)
      .execute();
    expect(await check()).toBe(false);
  });
});
