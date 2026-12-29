import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  currentLocalReadSlot,
  finishLocalReadSlot,
  type LocalReadSlot,
  reserveLocalReadSlot,
} from "../../src/conversations/external/service/local-read-slot.js";
import { createDb } from "../../src/db/pool.js";
import type { LocalOwner } from "../../src/device-access/host-decisions.js";
import { lockHostDevice } from "../../src/device-access/host-gate.js";
import type { LocalReadMethod } from "../../src/device-access/local-read-person.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let orgId: string, otherOrg: string, accountId: string;
const deviceId = randomUUID();
const goal = "readLocalGoal";
const catalog = "readLocalCommands";

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  a = await startKernel(config);
  b = await startKernel(config);
  const owner = await a.app.get(AccountsService).createLocal({
    login: "owner",
    displayName: "Owner",
    password: PW,
  });
  accountId = owner.id;
  const req = await session(a, "owner");
  orgId = await createOrg(req);
  otherOrg = await createOrg(req, "Other");
  await withOrgScope(orgId, () =>
    a.app
      .get(KernelDb)
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_account_id: accountId,
        owner_kind: "personal",
        name: "Local",
        provider: "device-local",
      })
      .execute(),
  );
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function seed(targetKey = "codex") {
  const conversationId = randomUUID();
  await withOrgScope(orgId, () =>
    a.app
      .get(KernelDb)
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        kind: "external",
        source: "web",
        agent_id: null,
        external: JSON.stringify({ extension: "local-agents", targetKey, label: "Local" }),
      })
      .execute(),
  );
  return { orgId, accountId, conversationId, deviceId };
}

function run<T>(
  k: TestKernel,
  fn: (db: KernelDb, authority: PermissionAuthorityLock) => Promise<T>,
  org = orgId,
) {
  return withOrgScope(org, () =>
    k.app
      .get(TransactionHost)
      .run(() => fn(k.app.get(KernelDb), k.app.get(PermissionAuthorityLock))),
  );
}

async function reserve(k: TestKernel, who: LocalOwner, method: LocalReadMethod) {
  const slot = await run(k, (db, authority) => reserveLocalReadSlot(db, authority, who, method));
  if (!slot) throw Error("Expected a reservation");
  return slot;
}

function check(k: TestKernel, slot: LocalReadSlot, fn = currentLocalReadSlot) {
  return run(k, async (db, authority) => {
    await lockHostDevice(db.db, authority, slot);
    return fn(db, slot);
  });
}

it("orders attempts across replicas, rejects stale callbacks and consumes only once per method", async () => {
  const who = await seed();
  const commands = await reserve(a, who, catalog);
  const first = await reserve(b, who, goal);
  const next = await Promise.all([reserve(a, who, goal), reserve(b, who, goal)]);
  const [older, latest] = next.sort((x, y) => x.sequence.localeCompare(y.sequence));
  if (!older || !latest) throw Error("Missing slots");
  expect([commands.sequence, first.sequence, older.sequence, latest.sequence]).toEqual([
    "1",
    "1",
    "2",
    "3",
  ]);
  expect(latest.requestId).not.toBe(older.requestId);
  expect(await check(a, older)).toBe(false);
  expect(await check(b, first, finishLocalReadSlot)).toBe(false);
  expect(await check(a, { ...latest, requestId: older.requestId }, finishLocalReadSlot)).toBe(
    false,
  );
  expect(await check(b, { ...latest, sequence: older.sequence }, finishLocalReadSlot)).toBe(false);
  expect(await check(a, { ...latest, expiresAt: latest.expiresAt + 1 })).toBe(false);
  expect(await check(b, latest)).toBe(true);
  const finishes = await Promise.all([
    check(a, latest, finishLocalReadSlot),
    check(b, latest, finishLocalReadSlot),
  ]);
  expect(finishes.sort()).toEqual([false, true]);
  expect(await check(a, latest)).toBe(false);
  expect(await check(b, commands, finishLocalReadSlot)).toBe(true);
  const replacement = await reserve(a, who, goal);
  expect(replacement.sequence).toBe("4");
  expect(await check(b, replacement)).toBe(true);
});

it("keeps the DB deadline from before authority waits and refuses expired finishes", async () => {
  const who = await seed();
  let atLock = 0;
  const slot = await run(a, (db, authority) =>
    reserveLocalReadSlot(
      db,
      {
        async acquire(subject, intent) {
          const row = await db
            .selectNoFrom(sql<Date>`clock_timestamp()`.as("at"))
            .executeTakeFirstOrThrow();
          atLock = row.at.getTime();
          await authority.acquire(subject, intent);
        },
      },
      who,
      goal,
    ),
  );
  if (!slot) throw Error("Missing reservation");
  expect(slot.expiresAt).toBeLessThanOrEqual(atLock + 30_000);
  const expired = await run(b, async (db) => {
    const row = await db
      .updateTable("conversation_local_read_slots")
      .set({
        started_at: sql`started_at - interval '1 minute'`,
        expires_at: sql`expires_at - interval '1 minute'`,
      })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", who.conversationId)
      .returning(["started_at", "expires_at"])
      .executeTakeFirstOrThrow();
    expect(row.expires_at.getTime() - row.started_at.getTime()).toBe(30_000);
    return { ...slot, expiresAt: row.expires_at.getTime() };
  });
  expect(await check(a, expired)).toBe(false);
  expect(await check(b, expired, finishLocalReadSlot)).toBe(false);
  expect(await check(a, slot, finishLocalReadSlot)).toBe(false);
});

it("rejects wrong scope, owner, pool, method or target and cascades with the conversation", async () => {
  const who = await seed("claude");
  const slot = await reserve(a, who, catalog);
  const db = a.app.get(KernelDb);
  expect(await withOrgScope(orgId, () => currentLocalReadSlot(db, slot))).toBe(false);
  expect(await run(b, () => currentLocalReadSlot(db, slot))).toBe(false);
  expect(await run(a, (reader) => finishLocalReadSlot(reader, slot), otherOrg)).toBe(false);
  expect(await run(a, (reader, lock) => reserveLocalReadSlot(reader, lock, who, goal))).toBeNull();
  expect(
    await run(a, (reader, lock) =>
      reserveLocalReadSlot(reader, lock, who, "stop" as LocalReadMethod),
    ),
  ).toBeNull();
  const other = { ...slot, accountId: randomUUID() };
  expect(
    await run(b, (reader, lock) => reserveLocalReadSlot(reader, lock, other, catalog)),
  ).toBeNull();
  expect(await check(a, other, finishLocalReadSlot)).toBe(false);
  const rows = (org: string) =>
    withOrgScope(org, () =>
      db
        .selectFrom("conversation_local_read_slots")
        .select("request_id")
        .where("conversation_id", "=", who.conversationId)
        .execute(),
    );
  expect(await rows(otherOrg)).toEqual([]);
  expect(await rows(orgId)).toEqual([{ request_id: slot.requestId }]);
  await run(a, (reader) =>
    reader
      .deleteFrom("conversations")
      .where("org_id", "=", orgId)
      .where("id", "=", who.conversationId)
      .execute(),
  );
  expect(await rows(orgId)).toEqual([]);
});

it("rolls back replacement and retains bigint precision", async () => {
  const who = await seed();
  const slot = await reserve(a, who, goal);
  await expect(
    run(b, async (db, lock) => {
      expect(await reserveLocalReadSlot(db, lock, who, goal)).toMatchObject({ sequence: "2" });
      throw Error("abort reservation");
    }),
  ).rejects.toThrow("abort reservation");
  expect(await check(a, slot)).toBe(true);
  await run(a, (reader) =>
    reader
      .updateTable("conversation_local_read_slots")
      .set({ sequence: "9007199254740992" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", who.conversationId)
      .execute(),
  );
  const next = await reserve(b, who, goal);
  expect(next.sequence).toBe("9007199254740993");
  expect(await check(a, next, finishLocalReadSlot)).toBe(true);
});

it("refuses the original callback after the conversation loses its device", async () => {
  const who = await seed();
  const slot = await reserve(a, who, goal);
  await run(b, (reader) =>
    reader
      .updateTable("conversations")
      .set({ device_id: null })
      .where("org_id", "=", orgId)
      .where("id", "=", who.conversationId)
      .execute(),
  );
  expect(await check(a, slot)).toBe(false);
  expect(await check(a, slot, finishLocalReadSlot)).toBe(false);
});

it("does not consume a callback when final validation rolls back", async () => {
  const slot = await reserve(a, await seed(), catalog);
  await expect(
    run(b, async (db, lock) => {
      await lockHostDevice(db.db, lock, slot);
      expect(await finishLocalReadSlot(db, slot)).toBe(true);
      throw Error("discard result");
    }),
  ).rejects.toThrow("discard result");
  expect(await check(a, slot, finishLocalReadSlot)).toBe(true);
  expect(await check(b, slot, finishLocalReadSlot)).toBe(false);
});

it("withholds a slot that expired between the insert predicate and the write", async () => {
  const who = await seed();
  const raw = createDb(pg.url, 1);
  try {
    // Move both timestamps together after the SELECT passes, simulating a
    // unique-index wait that exhausts the budget without sleeping.
    await sql`CREATE FUNCTION capybara.expire_read_slot() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.started_at := NEW.started_at - interval '1 minute';
        NEW.expires_at := NEW.expires_at - interval '1 minute';
        RETURN NEW;
      END $$;
      CREATE TRIGGER expire_read_slot BEFORE INSERT ON capybara.conversation_local_read_slots
        FOR EACH ROW EXECUTE FUNCTION capybara.expire_read_slot()`.execute(raw);
    expect(await run(a, (db, lock) => reserveLocalReadSlot(db, lock, who, goal))).toBeNull();
  } finally {
    try {
      await sql`DROP TRIGGER IF EXISTS expire_read_slot ON capybara.conversation_local_read_slots;
        DROP FUNCTION IF EXISTS capybara.expire_read_slot()`.execute(raw);
    } finally {
      await raw.destroy();
    }
  }
  expect((await reserve(b, who, goal)).sequence).toBe("2");
});
