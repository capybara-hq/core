import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import * as bindings from "../../src/conversations/external/service/local-read-binding.js";
import { captureLocalReadGateway } from "../../src/conversations/external/service/local-read-gateway.js";
import * as ownerLocks from "../../src/conversations/external/service/local-read-owner.js";
import {
  claimLocalReadPermit,
  issueLocalReadPermit,
  type LocalReadRoute,
} from "../../src/conversations/external/service/local-read-permit.js";
import {
  currentLocalReadSlot,
  finishLocalReadSlot,
  type LocalReadSlot,
  reserveLocalReadSlot,
} from "../../src/conversations/external/service/local-read-slot.js";
import { createDb } from "../../src/db/pool.js";
import type { LocalOwner } from "../../src/device-access/host-decisions.js";
import type { LocalReadMethod } from "../../src/device-access/local-read-person.js";
import { AccountsService } from "../../src/identity/accounts.js";
import type { Principal } from "../../src/identity/principal.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { permit } from "../dial-in/session-read-request.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import {
  changeConfigDuring,
  gatewayBinding,
  gatewayTarget,
  readSocket,
  withBlockedSlot,
} from "./gateway-read-fixture.js";
import { holderCases } from "./read-holder-cases.js";
import { upgradeCases } from "./read-upgrade-cases.js";

type User = Extract<Principal, { via: "session" }>;
let user: User;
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
  b = await startKernel({ ...config, roles: ["api", "gateway"] });
  const owner = await a.app.get(AccountsService).createLocal({
    login: "owner",
    displayName: "Owner",
    password: PW,
  });
  accountId = owner.id;
  user = { kind: "user", via: "session", account: owner, sessionId: randomUUID() };
  const req = await session(a, "owner");
  orgId = await createOrg(req);
  otherOrg = await createOrg(req, "Other");
  await addSession(user.sessionId);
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
  const slot = await run(k, (db, authority) =>
    reserveLocalReadSlot(db, authority, who, method, user),
  );
  if (!slot) throw Error("Expected a reservation");
  return slot;
}

function check(
  k: TestKernel,
  slot: LocalReadSlot,
  fn = currentLocalReadSlot,
  actor: Principal = user,
) {
  return run(k, async (db, authority) => {
    return fn(db, slot, authority, actor);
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
      user,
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
  expect(
    await withOrgScope(orgId, () =>
      currentLocalReadSlot(db, slot, a.app.get(PermissionAuthorityLock), user),
    ),
  ).toBe(false);
  expect(
    await run(b, () => currentLocalReadSlot(db, slot, a.app.get(PermissionAuthorityLock), user)),
  ).toBe(false);
  expect(
    await run(
      a,
      (reader) => finishLocalReadSlot(reader, slot, a.app.get(PermissionAuthorityLock), user),
      otherOrg,
    ),
  ).toBe(false);
  expect(
    await run(a, (reader, lock) => reserveLocalReadSlot(reader, lock, who, goal, user)),
  ).toBeNull();
  expect(
    await run(a, (reader, lock) =>
      reserveLocalReadSlot(reader, lock, who, "stop" as LocalReadMethod, user),
    ),
  ).toBeNull();
  const other = { ...slot, accountId: randomUUID() };
  expect(
    await run(b, (reader, lock) => reserveLocalReadSlot(reader, lock, other, catalog, user)),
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
      expect(await reserveLocalReadSlot(db, lock, who, goal, user)).toMatchObject({
        sequence: "2",
      });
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
      expect(await finishLocalReadSlot(db, slot, lock, user)).toBe(true);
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
    expect(await run(a, (db, lock) => reserveLocalReadSlot(db, lock, who, goal, user))).toBeNull();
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

async function addSession(id: string) {
  await run(a, (db) =>
    db
      .insertInto("sessions")
      .values({
        id,
        account_id: accountId,
        refresh_hash: randomUUID(),
        expires_at: sql<Date>`clock_timestamp()+interval '1 hour'`,
      })
      .execute(),
  );
}

it("requires an interactive session of the actual owner before replacing either slot", async () => {
  const who = await seed();
  const initial = await reserve(a, who, goal);
  const pat = { kind: "user", via: "pat", account: user.account, tokenId: randomUUID() } as const;
  await expect(
    run(b, (db, lock) => reserveLocalReadSlot(db, lock, who, goal, pat)),
  ).rejects.toMatchObject({ code: "auth.session_required" });
  expect(
    await run(b, (db, lock) =>
      reserveLocalReadSlot(db, lock, who, goal, { ...user, sessionId: randomUUID() }),
    ),
  ).toBeNull();
  expect(await check(a, initial)).toBe(true);
});

it("does not let a second live session or a revoked session finish the first read", async () => {
  const who = await seed();
  const sessionId = randomUUID();
  await addSession(sessionId);
  const slot = await reserve(a, who, catalog);
  expect(await check(b, slot, finishLocalReadSlot, { ...user, sessionId })).toBe(false);
  expect(await check(a, slot)).toBe(true);
  const scoped = await run(b, (db, lock) =>
    reserveLocalReadSlot(db, lock, who, catalog, { ...user, sessionId }),
  );
  if (!scoped) throw Error("No session reservation");
  await run(b, (db) =>
    db
      .updateTable("sessions")
      .set({ revoked_at: new Date() })
      .where("id", "=", sessionId)
      .execute(),
  );
  expect(await check(a, scoped, currentLocalReadSlot, { ...user, sessionId })).toBe(false);
  expect(await check(b, scoped, finishLocalReadSlot, { ...user, sessionId })).toBe(false);
});

it("rejects membership changes even when the original role has been restored", async () => {
  const who = await seed();
  const slot = await reserve(a, who, goal);
  const change = (role: "owner" | "admin") =>
    run(b, (db) =>
      db
        .updateTable("memberships")
        .set({ role })
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .execute(),
    );
  try {
    await change("admin");
  } finally {
    await change("owner");
  }
  expect(await check(b, slot)).toBe(false);
  expect(await check(a, slot, finishLocalReadSlot)).toBe(false);
  expect(await check(a, await reserve(b, who, goal))).toBe(true);
});

it("does not accept an expired session at reservation or finish", async () => {
  const who = await seed();
  const actor = { ...user, sessionId: randomUUID() };
  await addSession(actor.sessionId);
  const slot = await run(a, (db, lock) => reserveLocalReadSlot(db, lock, who, goal, actor));
  if (!slot) throw Error("Expected a live session");
  await run(b, (db) =>
    db
      .updateTable("sessions")
      .set({ expires_at: sql<Date>`clock_timestamp()-interval '1 second'` })
      .where("id", "=", actor.sessionId)
      .execute(),
  );
  expect(await run(b, (db, lock) => reserveLocalReadSlot(db, lock, who, goal, actor))).toBeNull();
  expect(await check(a, slot, finishLocalReadSlot, actor)).toBe(false);
});

it("rejects a fresh stamp copied from another reservation after a membership change", async () => {
  const who = await seed();
  const prior = await reserve(a, who, goal);
  await run(b, (db) =>
    db
      .updateTable("memberships")
      .set({ role: "owner" })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .execute(),
  );
  const next = await reserve(b, who, catalog);
  expect(await check(a, { ...prior, ownerStamp: next.ownerStamp }, finishLocalReadSlot)).toBe(
    false,
  );
  expect(await check(b, next)).toBe(true);
});

it("declines immediately while a containment writer holds the session before the account", async () => {
  const who = await seed();
  const slot = await reserve(a, who, goal);
  const raw = createDb(pg.url, 1);
  try {
    await raw.transaction().execute(async (tx) => {
      await sql`select id from capybara.sessions where id=${user.sessionId} for update`.execute(tx);
      const couldRead = await run(b, async (db, lock) => {
        await sql`SET LOCAL lock_timeout = '500ms'`.execute(db.db);
        return currentLocalReadSlot(db, slot, lock, user);
      });
      expect(couldRead).toBe(false);
    });
  } finally {
    await raw.destroy();
  }
  expect(await check(a, slot)).toBe(true);
});

it("preserves the current reservation if the incoming session expires during lock waits", async () => {
  const who = await seed();
  const prior = await reserve(a, who, goal);
  const original = ownerLocks.lockReadOwner;
  const lock = vi.spyOn(ownerLocks, "lockReadOwner").mockImplementationOnce(async (...args) => {
    const pin = await original(...args);
    if (!pin) throw Error("Expected an admitted owner");
    return { ...pin, expiresAt: new Date(0) };
  });
  try {
    expect(
      await run(b, (db, authority) => reserveLocalReadSlot(db, authority, who, goal, user)),
    ).toBeNull();
  } finally {
    lock.mockRestore();
  }
  expect(await check(a, prior)).toBe(true);
});

async function permitFixture() {
  const who = await seed();
  const slot = await reserve(a, who, goal);
  const { binding, route } = gatewayBinding(who);
  // The admission join has its own two-replica tests. Keep session locks, expiry,
  // conversation, slot and transaction boundaries real here.
  const live = vi.spyOn(bindings, "currentLocalReadBinding").mockResolvedValue(binding);
  const issue = (k: TestKernel, attempt = slot) =>
    run(k, (db, authority) =>
      issueLocalReadPermit({ db, authority, actor: user }, attempt, binding, route),
    );
  const claim = (
    k: TestKernel,
    key: string,
    pin: LocalReadRoute = route,
    attempt = slot,
    actor: Principal = user,
  ) => run(k, (db, authority) => claimLocalReadPermit({ db, authority, actor }, attempt, pin, key));
  return { who, slot, binding, route, live, issue, claim };
}

it("issues and claims a single private handoff across replicas and resets it only on supersession", async () => {
  const { slot, who, issue, claim, live, binding, route } = await permitFixture();
  try {
    const tokens = (await Promise.all([issue(a), issue(b)])).filter((t) => t !== null);
    expect(tokens).toHaveLength(1);
    const token = tokens[0];
    if (!token) throw Error("No handoff");
    const stored = await run(a, (db) =>
      db
        .selectFrom("conversation_local_read_slots")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", who.conversationId)
        .executeTakeFirstOrThrow(),
    );
    expect(stored.permit_digest).toMatch(/^[0-9a-f]{64}$/);
    for (const secret of [
      token,
      binding.root,
      binding.treeId,
      slot.ownerStamp,
      route.connectionId,
      user.sessionId,
    ])
      expect(JSON.stringify(stored)).not.toContain(secret);
    const results = (await Promise.all([claim(a, token), claim(b, token)])).filter(
      (r) => r !== null,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual(binding);
    expect(await issue(a)).toBeNull();
    expect(await claim(b, token)).toBeNull();
    expect(await check(a, slot)).toBe(true);
    const replacement = await reserve(b, who, goal);
    expect(await claim(a, token, route, replacement)).toBeNull();
    const next = await issue(b, replacement);
    if (!next) throw Error("Missing replacement");
    expect(await claim(a, token, route, replacement)).toBeNull();
    expect(await check(a, replacement, finishLocalReadSlot)).toBe(true);
    expect(await claim(b, next, route, replacement)).toBeNull();
  } finally {
    live.mockRestore();
  }
});

it("refuses changed owners, registrations and launch evidence without spending a valid handoff", async () => {
  const { slot, who, issue, claim, live, binding, route } = await permitFixture();
  try {
    live.mockResolvedValueOnce({ ...binding, deliveredSeq: "9007199254740994" });
    expect(await issue(a)).toBeNull();
    const key = await issue(a);
    if (!key) throw Error("No handoff");
    const sessionId = randomUUID();
    await addSession(sessionId);
    expect(await claim(b, key, route, slot, { ...user, sessionId })).toBeNull();
    expect(await claim(b, randomUUID())).toBeNull();
    const other = await reserve(b, who, catalog);
    expect(await claim(a, key, route, other)).toBeNull();
    for (const update of [
      { connectionId: randomUUID() },
      { machineId: randomUUID() },
      { epoch: "different" },
      { consentRevision: 5 },
      ...["digest", "placementId", "launchId", "readConnectionId"].map((field) => ({
        ready: { ...route.ready, [field]: randomUUID() },
      })),
    ])
      expect(await claim(b, key, { ...route, ...update })).toBeNull();
    for (const updated of [
      null,
      { ...binding, deliveredSeq: "9007199254740994" },
      { ...binding, grant: { ...binding.grant, generation: 2 } },
      { ...binding, treeId: randomUUID() },
      { ...binding, root: "~/different" },
    ]) {
      live.mockResolvedValueOnce(updated);
      expect(await claim(b, key)).toBeNull();
    }
    const rollback = new Error("rollback");
    await expect(
      run(a, async (db, authority) => {
        expect(
          await claimLocalReadPermit({ db, authority, actor: user }, slot, route, key),
        ).toEqual(binding);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await claim(b, key)).toEqual(binding);
  } finally {
    live.mockRestore();
  }
});

it("checks the slot at the final handoff write after waiting for launch evidence", async () => {
  const { slot, issue, claim, live, binding } = await permitFixture();
  try {
    const key = await issue(a);
    if (!key) throw Error("No handoff");
    live.mockImplementationOnce(async (db) => {
      await db
        .updateTable("conversation_local_read_slots")
        .set({
          started_at: sql`started_at - interval '1 minute'`,
          expires_at: sql`expires_at - interval '1 minute'`,
        })
        .where("org_id", "=", orgId)
        .where("request_id", "=", slot.requestId)
        .executeTakeFirstOrThrow();
      return binding;
    });
    expect(await claim(b, key)).toBeNull();
    expect(await check(a, slot)).toBe(false);
  } finally {
    live.mockRestore();
  }
});

it("refuses an expired session clock at claim without changing the slot or spending the permit", async () => {
  const { issue, claim, live, binding } = await permitFixture();
  const original = ownerLocks.lockReadOwner;
  try {
    const key = await issue(a);
    if (!key) throw Error("No handoff");
    const lock = vi.spyOn(ownerLocks, "lockReadOwner").mockImplementationOnce(async (...args) => {
      const pin = await original(...args);
      if (!pin) throw Error("Missing owner");
      return { ...pin, expiresAt: new Date(0) };
    });
    try {
      expect(await claim(b, key)).toBeNull();
    } finally {
      lock.mockRestore();
    }
    expect(await claim(a, key)).toEqual(binding);
  } finally {
    live.mockRestore();
  }
});

async function preparedGateway() {
  const f = await permitFixture();
  onTestFinished(() => {
    f.live.mockRestore();
  });
  const target = gatewayTarget();
  const socket = readSocket(f.route, f.slot);
  const gateway = captureLocalReadGateway(socket.conn);
  if (!gateway) throw new Error("missing gateway");
  const host = {
    points: target.points,
    actor: user,
    db: b.app.get(KernelDb),
    authority: b.app.get(PermissionAuthorityLock),
    transactions: b.app.get(TransactionHost),
  };
  const guard = permit();
  const key = await f.issue(a);
  if (!key) throw new Error("missing key");
  const dispatch = (remaining = 5000) =>
    withOrgScope(orgId, () => gateway.dispatch(host, f.slot, key, remaining, guard));
  const recheck = vi.spyOn(bindings, "revalidateLocalReadBinding").mockResolvedValue(true);
  onTestFinished(() => {
    recheck.mockRestore();
  });
  return { ...f, ...target, ...socket, dispatch, guard, key, recheck };
}

it("spends the handoff before sending a projected read and permits one correlated check", async () => {
  const f = await preparedGateway();
  const reply = await f.dispatch();
  expect(reply?.result.observation).toEqual({ state: "absent" });
  expect(await f.claim(a, f.key)).toBeNull();
  expect(await withOrgScope(orgId, () => reply?.check())).toBe(true);
  expect(await withOrgScope(orgId, () => reply?.check())).toBe(false);
  expect(f.frames.map((x) => x.kind)).toEqual(["read", "check"]);
  expect(f.points.pinLocalRead).toHaveBeenCalledWith(
    orgId,
    f.binding.grant,
    expect.any(AbortSignal),
  );
  expect(f.readLocalGoal).not.toHaveBeenCalled();
  expect(f.refresh).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(f.frames)).not.toContain("hidden-config");
  expect(f.nested).toEqual([false, false]);
  expect(f.frames[0]?.remainingMs).toBeLessThanOrEqual(4950);
  expect(JSON.stringify(f.frames)).not.toContain(f.key);
  expect(JSON.stringify(f.frames)).not.toContain(f.slot.ownerStamp);
});

it("denies nested claims, invalid budgets and a superseded final check", async () => {
  const f = await preparedGateway();
  expect(await run(b, () => f.dispatch())).toBeUndefined();
  for (const n of [0, 5001, NaN, 0.5]) expect(await f.dispatch(n)).toBeUndefined();
  expect(f.frames).toHaveLength(0);
  const reply = await f.dispatch();
  await reserve(a, f.who, goal);
  expect(await withOrgScope(orgId, () => reply?.check())).toBe(false);
  expect(f.frames).toHaveLength(1);
});

it("drops a reply when the serving policy changes during receipt", async () => {
  const f = await preparedGateway();
  f.guard.confirm = async () => f.frames.length === 0;
  expect(await f.dispatch()).toBeUndefined();
  expect(f.frames).toHaveLength(1);
});

it.each(["abort", "binding", "registration", "clock"])(
  "sends nothing on %s loss during confirmation",
  async (reason) => {
    const f = await preparedGateway();
    const now = Date.now;
    const clock = vi.spyOn(Date, "now");
    let confirmed = false;
    try {
      f.guard.confirm = async () => {
        confirmed = true;
        if (reason === "abort") f.guard.control.abort();
        if (reason === "binding") f.recheck.mockResolvedValue(false);
        if (reason === "registration")
          f.conn.sessionReads.register({
            ...f.route.ready,
            launchId: randomUUID(),
            readConnectionId: randomUUID(),
          });
        if (reason === "clock") clock.mockImplementation(() => now() + 6000);
        return true;
      };
      expect(await f.dispatch()).toBeUndefined();
      expect(f.frames).toHaveLength(0);
      expect(confirmed).toBe(true);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each([2, 3])("blocks supersession during lease probe %i", async (probe) => {
  const f = await preparedGateway();
  let calls = 0;
  f.socket.ownsLease = async () => {
    if (++calls === probe) await reserve(a, f.who, goal);
    return true;
  };
  expect(await f.dispatch()).toBeUndefined();
  expect(f.frames).toHaveLength(probe - 2);
});

it("rolls back a cancelled claim even after locking the slot", async () => {
  const f = await preparedGateway();
  f.live.mockImplementationOnce(async () => {
    f.guard.control.abort();
    return f.binding;
  });
  expect(await f.dispatch()).toBeUndefined();
  expect(await f.claim(a, f.key)).toEqual(f.binding);
  expect(f.frames).toHaveLength(0);
});

it("bounds a blocked claim and leaves the unspent row intact", async () => {
  const f = await preparedGateway();
  await withBlockedSlot(
    f.slot,
    (fn) => run(a, fn),
    async () => {
      expect(await f.dispatch(300)).toBeUndefined();
    },
  );
  expect(await f.claim(a, f.key)).toEqual(f.binding);
  expect(f.frames).toHaveLength(0);
});

it.each(["unsupported", "grant", "disabled", "config", "source", "method"])(
  "denies %s before sending a device read",
  async (reason) => {
    const f = await preparedGateway();
    if (reason === "unsupported") f.impl.localReadInputV1.readLocalGoal = false;
    if (reason === "grant") f.points.pinLocalRead.mockReturnValue(undefined);
    if (reason === "disabled") f.refresh.mockResolvedValue(undefined);
    if (reason === "config")
      f.refresh
        .mockResolvedValueOnce(f.effective)
        .mockResolvedValue({ ...f.effective, config: {} });
    if (reason === "source")
      f.refresh
        .mockResolvedValueOnce(f.effective)
        .mockResolvedValue({ ...f.effective, source: "platform" });
    if (reason === "method")
      f.guard.confirm = async () => {
        f.impl.readLocalGoal = vi.fn<() => void>();
        return true;
      };
    expect(await f.dispatch()).toBeUndefined();
    expect(f.frames).toHaveLength(0);
    expect(f.readLocalGoal).not.toHaveBeenCalled();
  },
);

it("drops the reply if the provider is withdrawn during device I/O", async () => {
  const f = await preparedGateway();
  f.check.mockImplementation(() => f.frames.length === 0);
  expect(await f.dispatch()).toBeUndefined();
  expect(f.frames).toHaveLength(1);
});

it("does not send the correlated check after the config changes", async () => {
  const f = await preparedGateway();
  const reply = await f.dispatch();
  f.refresh.mockResolvedValue({ ...f.effective, config: {} });
  expect(await withOrgScope(orgId, () => reply?.check())).toBe(false);
  expect(f.frames).toHaveLength(1);
});

it.each([
  [0, "restore"],
  [1, "copy"],
  [0, "deployment"],
  [1, "deployment"],
] as const)(
  "rejects a config change after %i frames during locked validation (%s)",
  async (count, kind) => {
    const f = await preparedGateway();
    const change = changeConfigDuring((fn) => run(a, fn), orgId, kind);
    let triggered = false;
    f.recheck.mockImplementation(async () => {
      if (f.frames.length === count) {
        triggered = true;
        await change();
      }
      return true;
    });
    try {
      expect(await f.dispatch()).toBeUndefined();
      expect(triggered).toBe(true);
      expect(f.frames).toHaveLength(count);
    } finally {
      await change();
    }
  },
);

async function holderSetup() {
  const f = await permitFixture();
  onTestFinished(() => {
    f.live.mockRestore();
  });
  const check = vi.spyOn(bindings, "revalidateLocalReadBinding").mockResolvedValue(true);
  onTestFinished(() => {
    check.mockRestore();
  });
  return {
    slot: f.slot,
    route: f.route,
    issue: () => f.issue(a),
    supersede: () => reserve(a, f.who, goal),
    host: {
      points: gatewayTarget().points,
      actor: user,
      db: b.app.get(KernelDb),
      authority: b.app.get(PermissionAuthorityLock),
      transactions: b.app.get(TransactionHost),
    },
  };
}
holderCases(holderSetup);
upgradeCases(() => ({ a, b }), holderSetup);
