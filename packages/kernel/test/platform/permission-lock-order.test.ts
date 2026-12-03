import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OrgNetworkAdmin } from "../../src/admin/org-network.service.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceProjectsService } from "../../src/devices/device-projects.service.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { SettingsService } from "../../src/identity/settings.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { RunExecution, withExclusiveAdmission } from "../../src/runtime/run-execution.js";
import {
  type AuthoritySubject,
  PermissionAuthorityLock,
  PermissionLockOrderError,
} from "../../src/sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";
import { startRun } from "../runtime/permission-context-fixture.js";

// The ceiling writers a Platform operation reaches from a tool step take their permission authority
// write lock in the ordered prelude: after the run fence's org row, before its conversation rows.
// Each case: a reader that holds the shared authority locks of tree X and then wants X's root row
// (the order every prelude-first transaction takes) against a writer called inside a claimed run of
// tree X. Locked after the fence's root row, the writer waits for the reader's shared lock while the
// reader waits for the writer's root row: 40P01 (or, with the stricter guard, a refusal). In the
// prelude the writer waits before it holds the root row, so both commit.

let pg: TestContainer, redis: TestContainer, k: TestKernel;
// biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
let raw: Kysely<any>;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 8 },
      redis: { url: redis.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pg.url, 5);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
beforeEach(() => {
  vi.restoreAllMocks();
});

/** A service's private method, spied on as a test seam. */
// biome-ignore lint/suspicious/noExplicitAny: private methods carry no public type
const seam = (service: object) => service as Record<string, (...args: any[]) => Promise<any>>;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** A fixture operation may reject before it reaches the intended barrier. */
const waitForGate = (gate: Promise<void>, work: Promise<unknown>, label: string) =>
  Promise.race([
    gate,
    work.then(() => {
      throw new Error(`Operation completed before reaching ${label}`);
    }),
  ]);

/** An org whose owner (a super admin) runs a claimed run in tree X, with a cloud device. */
async function seed() {
  const s = await seedConversation(raw);
  const db = kernelDb(raw);
  await db
    .insertInto("memberships")
    .values({ org_id: s.orgId, account_id: s.accountId, role: "owner" })
    .execute();
  await db
    .updateTable("accounts")
    .set({ is_super_admin: true })
    .where("id", "=", s.accountId)
    .execute();
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: s.orgId,
      owner_kind: "personal",
      owner_account_id: s.accountId,
      provider: "@cloud",
      name: "Box",
    })
    .execute();
  await db
    .updateTable("conversations")
    .set({ device_id: deviceId })
    .where("id", "=", s.conversationId)
    .execute();
  const run = await startRun(k, raw, s.conversationId, s.accountId);
  return { ...s, db, deviceId, rootId: s.conversationId, ...run };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

const waitingLocks = async (): Promise<number> =>
  Number(
    (
      await sql<{ n: string }>`select count(*) n from pg_locks l
        join pg_stat_activity a on a.pid = l.pid
        where not l.granted and a.datname = current_database()`.execute(raw)
    ).rows[0]?.n,
  );

/**
 * A prelude-first reader (an approval job, a review): the shared authority locks of `subject`,
 * paused, then tree X's root row.
 */
function reader(f: Fixture, subject: AuthoritySubject, afterAuthority?: () => Promise<void>) {
  const held = deferred();
  const go = deferred();
  const done = withOrgScope(f.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      await k.app.get(PermissionAuthorityLock).acquire(subject, { kind: "admit" });
      await afterAuthority?.();
      held.resolve();
      await go.promise;
      await k.app
        .get(KernelDb)
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", f.rootId)
        .forNoKeyUpdate()
        .execute();
    }),
  );
  return { held: held.promise, go: go.resolve, done };
}

/** Runs `write` as a tool step of the claimed run against the reader; both must commit. */
async function againstReader(
  f: Fixture,
  subject: AuthoritySubject,
  write: () => Promise<unknown>,
  afterAuthority?: () => Promise<void>,
): Promise<void> {
  const r = reader(f, subject, afterAuthority);
  await waitForGate(r.held, r.done, "the reader's authority locks");
  let settled = false;
  const op = k.app
    .get(RunExecution)
    .withClaim(
      f.claim,
      () => true,
      () => withExclusiveAdmission(write),
    )
    .finally(() => {
      settled = true;
    });
  const results = Promise.allSettled([op, r.done]);
  try {
    // The writer waits for the reader's shared lock, or already finished with a refusal.
    await expect.poll(async () => settled || (await waitingLocks()) > 0).toBe(true);
  } finally {
    r.go();
    await results;
  }
  const [a, b] = await results;
  expect(a.status === "rejected" ? String(a.reason) : "fulfilled").toBe("fulfilled");
  expect(b.status === "rejected" ? String(b.reason) : "fulfilled").toBe("fulfilled");
}

const treeSubject = (f: Fixture, device = false): AuthoritySubject => ({
  orgId: f.orgId,
  ...(device && { deviceId: f.deviceId }),
  rootConversationId: f.rootId,
});

describe("ceiling writers reached from a tool step lock in the ordered prelude", () => {
  it("devices.delete: the device write lock precedes the run's root row", async () => {
    const f = await seed();
    await againstReader(f, treeSubject(f, true), () =>
      withOrgScope(f.orgId, () =>
        k.app.get(DevicesService).remove(f.orgId, f.accountId, f.deviceId),
      ),
    );
    const row = await f.db
      .selectFrom("devices")
      .select("deleted_at")
      .where("id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
  });

  it("devices.set-network: the device write lock precedes the run's root row", async () => {
    const f = await seed();
    const devices = k.app.get(DevicesService);
    // the precheck takes no lock and writes nothing, inside the run's fence too
    await k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () =>
        withExclusiveAdmission(() =>
          devices.checkNetwork(f.orgId, f.accountId, f.deviceId, { mode: "none" }, true),
        ),
    );
    await againstReader(f, treeSubject(f, true), () =>
      devices.update(f.orgId, f.accountId, f.deviceId, { network: { mode: "none" } }, undefined, {
        narrowOnly: true,
      }),
    );
    const row = await f.db
      .selectFrom("devices")
      .select("network_mode")
      .where("id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    expect(row.network_mode).toBe("none");
  });

  it("devices.add-project: the device write lock precedes the run's root row", async () => {
    const f = await seed();
    const projects = k.app.get(DeviceProjectsService);
    // the device is not asked (no sandbox in this test): the insert is what is ordered
    vi.spyOn(seam(projects), "precheck").mockResolvedValue({
      reach: "workspace",
      mode: "sandbox",
      workspace: "/work",
      home: "/home/u",
      supported: true,
    } as never);
    vi.spyOn(seam(projects), "onDevice").mockResolvedValue({
      path: "/work/p",
      name: "p",
    } as never);
    await againstReader(f, treeSubject(f, true), () =>
      projects.add(f.orgId, f.accountId, f.deviceId, { path: "p" }),
    );
    expect(
      await f.db
        .selectFrom("device_projects")
        .select("name")
        .where("device_id", "=", f.deviceId)
        .execute(),
    ).toEqual([{ name: "p" }]);
  });

  it("devices.remove-project: the device write lock precedes the run's root row", async () => {
    const f = await seed();
    await f.db
      .insertInto("device_projects")
      .values({ device_id: f.deviceId, name: "p", path: "/work/p", created_by: f.accountId })
      .execute();
    await againstReader(f, treeSubject(f, true), () =>
      k.app.get(DeviceProjectsService).remove(f.orgId, f.accountId, f.deviceId, "p"),
    );
    expect(
      await f.db
        .selectFrom("device_projects")
        .select("name")
        .where("device_id", "=", f.deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("org-settings.update narrowing Full: the org write lock precedes the run's root row", async () => {
    const f = await seed();
    await againstReader(f, treeSubject(f), () =>
      k.app
        .get(OrgSettingsService)
        .update(f.orgId, { outsideSandbox: "off" }, f.accountId, undefined, undefined, {
          onlyNarrows: true,
        }),
    );
    expect((await k.app.get(OrgSettingsService).get(f.orgId)).outsideSandbox).toBe("off");
  });

  it("accounts.disable: the platform write lock precedes the run's root row", async () => {
    const f = await seed();
    const target = randomUUID();
    await f.db.insertInto("accounts").values({ id: target, display_name: "T" }).execute();
    await againstReader(f, treeSubject(f), () =>
      k.app.get(AccountsService).updateAccount(target, { status: "disabled" }, f.accountId),
    );
    expect((await k.app.get(AccountsService).get(target))?.status).toBe("disabled");
  });

  it("locks platform retention before a tool write acquires its conversation rows", async () => {
    const f = await seed();
    const patch = { retention: { conversationDays: null } };
    await k.app.get(SettingsService).update(patch, f.accountId);
    await againstReader(
      f,
      treeSubject(f),
      () => k.app.get(SettingsService).update(patch, f.accountId),
      async () => {
        await k.app
          .get(KernelDb)
          .selectFrom("deployment_settings")
          .select("key")
          .where("key", "=", "retention")
          .forShare()
          .executeTakeFirstOrThrow();
      },
    );
  });

  it("admin.update-settings turning Full off: the platform write lock precedes the run's root row", async () => {
    const f = await seed();
    try {
      await againstReader(f, treeSubject(f), () =>
        k.app
          .get(SettingsService)
          .update(
            { devicesOutsideSandbox: { permission: "off" } },
            f.accountId,
            undefined,
            undefined,
            {
              onlyNarrows: true,
            },
          ),
      );
      expect((await k.app.get(SettingsService).view()).devicesOutsideSandbox).toMatchObject({
        permission: "off",
      });
    } finally {
      await f.db
        .deleteFrom("deployment_settings")
        .where("key", "=", "devicesOutsideSandbox")
        .execute();
    }
  });
});

// An admin network allowance add locks the target org's row before the super admin lock: a fenced
// super admin write in that org holds the org row (the fence) when it takes the super admin lock.
describe("org network allowance add and a fenced super admin write in the org", () => {
  it("the add waits for the org row before the super admin lock", async () => {
    const f = await seed();
    const target = randomUUID();
    await f.db.insertInto("accounts").values({ id: target, display_name: "T" }).execute();
    const accounts = k.app.get(AccountsService);
    const real = seam(accounts).lockForUpdate?.bind(accounts);
    if (!real) throw new Error("no prelude to pause");
    const held = deferred();
    const go = deferred();
    // the fenced write holds its org row (the fence), paused before the super admin lock
    vi.spyOn(seam(accounts), "lockForUpdate").mockImplementationOnce(async (...args: unknown[]) => {
      held.resolve();
      await go.promise;
      return real(...args);
    });
    const fenced = k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () =>
        withExclusiveAdmission(() =>
          accounts.updateAccount(target, { displayName: "Renamed" }, f.accountId),
        ),
    );
    await waitForGate(held.promise, fenced, "the fenced writer's prelude");
    let settled = false;
    const add = asPlatform("super admin network allowance fixture", () =>
      k.app.get(OrgNetworkAdmin).add(f.orgId, "10.0.0.5", { accountId: f.accountId }, false),
    ).finally(() => {
      settled = true;
    });
    const results = Promise.allSettled([fenced, add]);
    try {
      await expect.poll(async () => settled || (await waitingLocks()) > 0).toBe(true);
    } finally {
      go.resolve();
      await results;
    }
    const [a, b] = await results;
    expect(a.status === "rejected" ? String(a.reason) : "fulfilled").toBe("fulfilled");
    expect(b.status === "rejected" ? String(b.reason) : "fulfilled").toBe("fulfilled");
  });
});

describe("re-checks under the prelude's locks", () => {
  it("an account status that changed after the prelude read it is a conflict, nothing written", async () => {
    const f = await seed();
    const target = randomUUID();
    await f.db
      .insertInto("accounts")
      .values({ id: target, display_name: "T", status: "disabled" })
      .execute();
    const accounts = k.app.get(AccountsService);
    type Prelude = (id: string, patch: object, actor: string) => Promise<boolean>;
    const real = (accounts as unknown as { lockForUpdate: Prelude }).lockForUpdate.bind(accounts);
    // the prelude sees the target disabled already (no change: no platform lock); another writer
    // enables it before the body re-reads it
    vi.spyOn(seam(accounts), "lockForUpdate").mockImplementation((async (
      id: string,
      patch: object,
      actor: string,
    ) => {
      const locked = await real(id, patch, actor);
      await raw
        .updateTable("capybara.accounts")
        .set({ status: "active" })
        .where("id", "=", target)
        .execute();
      return locked;
    }) as never);
    await expect(
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () =>
          withExclusiveAdmission(() =>
            accounts.updateAccount(target, { status: "disabled" }, f.accountId),
          ),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await accounts.get(target))?.status).toBe("active");
  });
});

describe("conversation deletion re-checks its prelude's subject", () => {
  it("a device rebound after the prelude read it is a conflict, nothing deleted", async () => {
    const f = await seed();
    const other = randomUUID();
    await f.db
      .insertInto("devices")
      .values({
        id: other,
        org_id: f.orgId,
        owner_kind: "personal",
        owner_account_id: f.accountId,
        provider: "@cloud",
        name: "Other",
      })
      .execute();
    const conversations = k.app.get(ConversationsService);
    type Subject = (orgId: string, id: string) => Promise<unknown>;
    const real = (conversations as unknown as { deletionSubject: Subject }).deletionSubject.bind(
      conversations,
    );
    let calls = 0;
    // the prelude's subject is read; the root is rebound to another device before the deletion
    // re-reads it under the locks
    vi.spyOn(seam(conversations), "deletionSubject").mockImplementation((async (
      orgId: string,
      id: string,
    ) => {
      const subject = await real(orgId, id);
      if (calls++ === 0)
        await raw
          .updateTable("capybara.conversations")
          .set({ device_id: other })
          .where("id", "=", f.rootId)
          .execute();
      return subject;
    }) as never);
    // the seeded agent has no version row (its view refuses); the owner check is not under test
    vi.spyOn(conversations, "writable").mockResolvedValue({} as never);
    await expect(
      withOrgScope(f.orgId, () => conversations.remove(f.orgId, f.rootId, f.accountId)),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const row = await f.db
      .selectFrom("conversations")
      .select("deleted_at")
      .where("id", "=", f.rootId)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).toBeNull();
  });
});

describe("more fenced ceiling writes commit", () => {
  it("org-settings.update narrowing only the cloud network: the org write lock in the prelude", async () => {
    const f = await seed();
    await againstReader(f, treeSubject(f), () =>
      k.app
        .get(OrgSettingsService)
        .update(
          f.orgId,
          { deviceNetwork: { ceiling: "allowlist", excludedHosts: ["blocked.example.com"] } },
          f.accountId,
          undefined,
          undefined,
          { onlyNarrows: true },
        ),
    );
    expect((await k.app.get(OrgSettingsService).get(f.orgId)).deviceNetwork).toMatchObject({
      ceiling: "allowlist",
    });
  });

  it("admin.update-settings without a Full change takes no permission lock", async () => {
    const f = await seed();
    const ceilings = vi.spyOn(k.app.get(PermissionCeilingWrites), "lock");
    try {
      await k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () =>
          withExclusiveAdmission(() =>
            k.app
              .get(SettingsService)
              .update({ orgMarketplaceBrowse: true }, f.accountId, undefined, undefined, {
                onlyNarrows: true,
              }),
          ),
      );
      expect(ceilings).not.toHaveBeenCalled();
      expect((await k.app.get(SettingsService).view()).orgMarketplaceBrowse).toBe(true);
    } finally {
      await f.db
        .deleteFrom("deployment_settings")
        .where("key", "=", "orgMarketplaceBrowse")
        .execute();
    }
  });

  it("devices.delete of a device with a signed-in machine: the machine's revoke names the held device lock again", async () => {
    const f = await seed();
    await f.db
      .insertInto("device_machines")
      .values({
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: f.accountId,
        credential_hash: randomUUID(),
        name: "Laptop",
        os: "darwin",
        arch: "arm64",
        program_version: "0.1.0",
      })
      .execute();
    await againstReader(f, treeSubject(f, true), () =>
      withOrgScope(f.orgId, () =>
        k.app.get(DevicesService).remove(f.orgId, f.accountId, f.deviceId),
      ),
    );
    const machine = await f.db
      .selectFrom("device_machines")
      .select("revoked_at")
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    expect(machine.revoked_at).not.toBeNull();
  });
});

describe("the fenced lock order guard", () => {
  it("refuses a permission write lock taken after a fenced transaction's rows", async () => {
    const f = await seed();
    // a writer that skips the prelude: the fence's conversation rows are already held
    const err = await k.app
      .get(RunExecution)
      .withClaim(
        f.claim,
        () => true,
        () =>
          withExclusiveAdmission(() =>
            k.app
              .get(TransactionHost)
              .run(() =>
                k.app
                  .get(PermissionCeilingWrites)
                  .lock({ orgId: f.orgId, deviceId: f.deviceId }, "device"),
              ),
          ),
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(PermissionLockOrderError);
    expect((err as PermissionLockOrderError).keys).toEqual([
      "permission-authority-platform-platform",
      `permission-authority-org-${f.orgId}`,
      `permission-authority-device-${f.deviceId}`,
    ]);
  });

  it("an HTTP caller (no fence) keeps its order: the prelude runs first in its transaction", async () => {
    const f = await seed();
    // no run fence in context: the device write commits as before
    await withOrgScope(f.orgId, () =>
      k.app.get(DevicesService).remove(f.orgId, f.accountId, f.deviceId),
    );
    const row = await f.db
      .selectFrom("devices")
      .select("deleted_at")
      .where("id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
  });
});

describe("retention admission", () => {
  const candidate = async (days?: number) => {
    const f = await seedConversation(raw);
    await sql`UPDATE capybara.conversations SET updated_at = now() - interval '60 days'
      WHERE id = ${f.conversationId}`.execute(raw);
    if (days !== undefined)
      await sql`UPDATE capybara.orgs SET settings = settings || ${JSON.stringify({
        retention: { conversationDays: days },
      })}::jsonb WHERE id = ${f.orgId}`.execute(raw);
    return f;
  };
  const expire = (f: Awaited<ReturnType<typeof candidate>>) =>
    withOrgScope(f.orgId, () =>
      k.app.get(ConversationsService).expireForRetention(f.orgId, f.conversationId, new Date()),
    );

  it("an explicit deletion owes purge with age-based retention off", async () => {
    const f = await candidate();
    expect(await expire(f)).toBe(false);
    const service = k.app.get(ConversationsService);
    vi.spyOn(service, "writable").mockResolvedValue({} as never);
    await withOrgScope(f.orgId, () => service.remove(f.orgId, f.conversationId, f.accountId));
    const work = await sql`SELECT id FROM capybara.retention_work
      WHERE kind = 'purge' AND target = ${f.conversationId} AND org_id = ${f.orgId}`.execute(raw);
    expect(work.rows).toHaveLength(1);
    expect(await expire(f)).toBe(false);
  });

  it("waits for platform authority before reading the locked policy", async () => {
    const f = await candidate();
    await sql`INSERT INTO capybara.deployment_settings (key, value)
      VALUES ('retention', '{"conversationDays":30}')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`.execute(raw);
    const held = deferred();
    const write = deferred();
    const writer = k.app.get(TransactionHost).run(async () => {
      await k.app.get(PermissionAuthorityLock).acquire({}, { kind: "write", level: "platform" });
      held.resolve();
      await write.promise;
      await k.app
        .get(KernelDb)
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify({ conversationDays: null }) })
        .where("key", "=", "retention")
        .execute();
    });
    await waitForGate(held.promise, writer, "the retention writer's authority lock");
    const expiry = expire(f);
    try {
      await expect.poll(waitingLocks).toBeGreaterThan(0);
    } finally {
      write.resolve();
    }
    const [settings, expired] = await Promise.allSettled([writer, expiry]);
    expect(settings).toMatchObject({ status: "fulfilled" });
    expect(expired).toEqual({ status: "fulfilled", value: false });
  });

  it("uses the longer live policy when a previously selected candidate reaches admission", async () => {
    const f = await candidate(90);
    expect(await expire(f)).toBe(false);
    const service = k.app.get(ConversationsService);
    const earlierCutoff = new Date(Date.now() - 120 * 86_400_000);
    await sql`UPDATE capybara.orgs SET settings = '{"retention":{"conversationDays":30}}'
      WHERE id = ${f.orgId}`.execute(raw);
    expect(
      await withOrgScope(f.orgId, () =>
        service.expireForRetention(f.orgId, f.conversationId, earlierCutoff),
      ),
    ).toBe(false);
    expect(await expire(f)).toBe(true);
  });

  it.each(["queued", "running", "waiting"])("keeps a tree with a %s child run", async (status) => {
    const f = await candidate(30);
    const child = randomUUID();
    await sql`INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, parent_conversation_id, kind, updated_at)
      VALUES (${child}, ${f.orgId}, ${f.agentId}, ${f.accountId}, ${f.conversationId},
        'subagent', now() - interval '60 days')`.execute(raw);
    await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
      VALUES (${randomUUID()}, ${child}, ${status}, 1, ${f.accountId}, 1)`.execute(raw);
    expect(await expire(f)).toBe(false);
    await sql`DELETE FROM capybara.runs WHERE conversation_id = ${child}`.execute(raw);
    expect(await expire(f)).toBe(true);
    expect(await expire(f)).toBe(false);
  });

  it("rechecks a child's new activity after waiting for its row lock", async () => {
    const f = await candidate(30);
    const child = randomUUID();
    await sql`INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, parent_conversation_id, kind, updated_at)
      VALUES (${child}, ${f.orgId}, ${f.agentId}, ${f.accountId}, ${f.conversationId},
        'subagent', now() - interval '60 days')`.execute(raw);
    const writing = deferred();
    const release = deferred();
    const writer = raw.transaction().execute(async (tx) => {
      await sql`UPDATE capybara.conversations SET updated_at = now() WHERE id = ${child}`.execute(
        tx,
      );
      writing.resolve();
      await release.promise;
    });
    await waitForGate(writing.promise, writer, "the child writer's row lock");
    const attempt = expire(f);
    try {
      await vi.waitFor(async () => expect(await waitingLocks()).toBeGreaterThan(0));
    } finally {
      release.resolve();
      await writer;
    }
    expect(await attempt).toBe(false);
  });
});
