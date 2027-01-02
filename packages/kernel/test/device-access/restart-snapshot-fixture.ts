import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect } from "vitest";
import {
  provisionRestartCursor,
  type RestartProjectionHost,
} from "../../src/device-access/restart/locked.js";
import {
  readRestartSnapshot,
  reserveRestartSnapshot,
} from "../../src/device-access/restart/snapshot.js";
import { markRestartVisibility } from "../../src/device-access/restart/visibility.js";
import type { DeviceOwner } from "../../src/devices/owner-consent.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";
import { runConfig, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { seedRestartEnrollment } from "./restart-enrollment-fixture.js";
import { seedRestartWork } from "./restart-work-fixture.js";

let pg: TestContainer, redis: TestContainer, kernel: TestKernel;
let host: ReturnType<typeof projectionHost>;
let fixturePin: string | undefined;
const generation = "9007199254740995";
const owner: DeviceOwner = { orgId: "o", accountId: "a", deviceId: "d" };
const limit = 524288;
export const hint = { placementId: "", bootId: randomUUID() };
const reserve = () => reserveRestartSnapshot(host, owner, limit, hint);
const read = (id: string) => readRestartSnapshot(host, owner, id, limit);
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  host = projectionHost(kernel);
  await run(async () => {
    const db = host.db.db;
    const enrollment = await seedRestartEnrollment(db, false, fixturePin);
    hint.placementId = enrollment.placementId;
    await seedRestartWork(db, enrollment);
  });
});
function projectionHost({ app }: TestKernel): RestartProjectionHost & { outbox: OutboxService } {
  return {
    db: app.get(KernelDb),
    outbox: app.get(OutboxService),
    owners: app.get(OwnerLock),
    orgs: app.get(OrgLock),
    publication: app.get(PermissionConfigPublication),
    epochs: app.get(PermissionAuthorityEpochStore),
  };
}
export async function secondReplica(gateway = false) {
  const replica = await startKernel(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: gateway ? ["api", "gateway"] : ["api"] }),
  );
  return {
    replica,
    host: projectionHost(replica),
    transactions: replica.app.get(TransactionHost),
    close: () => replica.close(),
    run: <T>(fn: () => Promise<T>) =>
      withOrgScope(owner.orgId, () =>
        replica.app.get(TransactionHost).run(fn, { propagation: "requires_new" }),
      ),
  };
}
// Other test databases on the same PostgreSQL server can hold an older
// transaction ID. Wait outside the marking transaction and without taking
// owner locks. Never retry the reservation or any product assertion.
export async function restartWritersDrained() {
  const { ready } = await host.db.db
    .selectFrom("device_restart_cursors")
    .select(
      sql<boolean>`pg_snapshot_xmin(pg_current_snapshot())::text::bigint > writer_horizon`.as(
        "ready",
      ),
    )
    .where("org_id", "=", owner.orgId)
    .where("account_id", "=", owner.accountId)
    .where("device_id", "=", owner.deviceId)
    .where("service", "=", "local-agents.agents")
    .where("writer_horizon", "is not", null)
    .executeTakeFirstOrThrow();
  return ready;
}

export async function waitForRestartWriters() {
  await waitFor(() => run(restartWritersDrained), 30000, "older PostgreSQL transactions to finish");
}
export function withVisibleCursor(pin?: string) {
  fixturePin = pin;
  beforeAll(async () => {
    await run(async () => {
      const db = host.db.db;
      await provisionRestartCursor(host, owner);
      expect(await reserve()).toBeUndefined();
      await db
        .updateTable("device_restart_cursors")
        .set({ authority_generation: generation })
        .where("org_id", "=", "o")
        .executeTakeFirstOrThrow();
    });
    expect(await run(() => markRestartVisibility(host, owner))).toBe(true);
    await waitForRestartWriters();
  });
}
export function independent<T>(fn: () => Promise<T>) {
  return kernel.app.get(TransactionHost).run(fn, { propagation: "requires_new" });
}
afterAll(async () => {
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
function run<T>(
  fn: () => Promise<T>,
  isolationLevel: "read committed" | "repeatable read" = "read committed",
) {
  return withOrgScope(owner.orgId, () =>
    kernel.app.get(TransactionHost).run(fn, { isolationLevel }),
  );
}
async function isolated(check: () => Promise<void>) {
  const rollback = new Error("rollback snapshot");
  try {
    await run(async () => {
      await check();
      throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
    return;
  }
  throw new Error("unexpected commit");
}
async function mustReserve() {
  const value = await reserve();
  if (!value) throw new Error("expected snapshot");
  return value;
}

function reboot(boot_id: string) {
  return host.db
    .updateTable("device_machines")
    .set({ boot_id })
    .where("org_id", "=", "o")
    .execute();
}

export async function verifiedLease(snapshot_id: string, issue: Date, next: string | null) {
  const db = host.db.db;
  const phase = next === null ? "prepare" : "observe";
  const attempt = randomUUID();
  await db
    .insertInto("device_restart_challenges")
    .values({
      org_id: "o",
      device_id: "d",
      account_id: "a",
      snapshot_id,
      attempt,
      phase,
      nonce: randomUUID(),
      connection_id: randomUUID(),
      observed_boot_id: next,
      review_id: null,
      decision_id: null,
      issued_at: issue,
      deadline: new Date(issue.getTime() + 15000),
    })
    .execute();
  await db
    .updateTable("device_restart_challenges")
    .set({ closed_at: issue, verified_outcome: "proof" })
    .where("org_id", "=", "o")
    .where("attempt", "=", attempt)
    .execute();
}

async function observe(first: Awaited<ReturnType<typeof mustReserve>>, stopAtHello = false) {
  const db = host.db.db;
  const snapshot_id = first.scope.snapshotId;
  const update = () =>
    db
      .updateTable("device_restart_attempts")
      .where("org_id", "=", "o")
      .where("snapshot_id", "=", snapshot_id);

  const next = first.currentBootId;
  // Exercise the guarded state machine with synthetic verified lease records.
  const issue = new Date(first.scope.expiresAt - 86400000);
  await verifiedLease(snapshot_id, issue, null);
  await update().set({ phase: "prepared" }).execute();
  expect(await reserve()).toBeUndefined();

  expect(await read(snapshot_id)).toMatchObject({
    phase: "prepared",
    scope: first.scope,
    bootId: first.bootId,
    currentBootId: next,
  });
  if (stopAtHello) return;
  await update().set({ observed_boot_id: next }).execute();

  await verifiedLease(snapshot_id, issue, next);
  await update().set({ phase: "observed" }).execute();
  expect(await read(snapshot_id)).toMatchObject({
    phase: "observed",
    scope: first.scope,
    bootId: first.bootId,
    observedBootId: next,
  });
}

export {
  generation,
  host,
  isolated,
  kernel,
  limit,
  mustReserve,
  observe,
  owner,
  read,
  reboot,
  reserve,
  run,
};

export async function preparationRoute() {
  const row = await host.db.db
    .selectFrom("device_machines")
    .select(["id", "program_run_id", "boot_id"])
    .where("org_id", "=", owner.orgId)
    .where("device_id", "=", owner.deviceId)
    .executeTakeFirstOrThrow();
  if (!row.program_run_id || !row.boot_id) throw Error("Missing fixture run");
  return {
    hint,
    machineId: row.id,
    programRunId: row.program_run_id,
    bootId: row.boot_id,
    connectionId: "test-connection",
    maxFrameBytes: limit,
  };
}

export function gatewayHost() {
  return { ...host, transactions: kernel.app.get(TransactionHost) };
}

export function obligations() {
  return run(async () => {
    const { orgId, deviceId } = owner;
    const { rows } = await sql`
      SELECT b.status, b.stopped_at IS NOT NULL AS stopped,
        s.settled_at IS NOT NULL AS settled, s.retired_at IS NOT NULL AS retired,
        l.stop_acknowledged, l.death_reported,
        (SELECT count(*)::int FROM capybara.device_work_dependencies d
          WHERE d.org_id=b.org_id AND d.binding_id=b.id) AS dependencies
      FROM capybara.device_work_bindings b
      JOIN capybara.device_provider_stop_evidence s
        ON s.org_id=b.org_id AND s.device_id=b.device_id AND s.source_kind='binding' AND s.source_id=b.id
      JOIN capybara.device_local_launches l ON l.org_id=b.org_id AND l.binding_id=b.id
      WHERE b.org_id=${orgId} AND b.device_id=${deviceId}
      ORDER BY b.tree_id`.execute(host.db.db);
    return rows;
  });
}
