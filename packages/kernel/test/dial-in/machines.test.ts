import { randomUUID } from "node:crypto";
import { keyFingerprint, machineConsentSubject, statementDigestId } from "@capybara-hq/plugin-sdk";
import {
  createFakeAppKey,
  createFakePasskey,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { SignedOps } from "../../src/signing/signed-ops.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { seedSigningDelegation } from "../signing/fixtures.js";

/**
 * Machine rows and credentials (environments spec §13.2): one active machine per device
 * device, a credential accepted only while the machine, its device, the org and the
 * person's membership all stand.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let machines: DialInMachines;
let txHost: TransactionHost;
let ownerId: string;
let orgId: string;

const authenticate = (credential: string) =>
  asPlatform("look up the fixture machine credential", () => machines.authenticate(credential));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api"] }));
  machines = k.app.get(DialInMachines);
  txHost = k.app.get(TransactionHost);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await session(k, "owner"));
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function member(org = orgId): Promise<string> {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const id = (await accountsFor(db).createLocal({ login, password: PW, displayName: login })).id;
  await testMembers(db).add(org, id, "member", ownerId);
  return id;
}

/**
 * A dial-in device of `accountId` with a signed-in machine; returns the ids and the credential.
 * Its provider is not loaded here: the machine rows and credentials never ask it.
 */
async function connected(accountId: string, org = orgId) {
  return withOrgScope(org, () =>
    txHost.run(async () => {
      const deviceId = randomUUID();
      await db
        .insertInto("devices")
        .values({
          id: deviceId,
          org_id: org,
          owner_kind: "personal",
          owner_account_id: accountId,
          name: `Box ${deviceId.slice(0, 6)}`,
          provider: "fake-dial-in",
        })
        .execute();
      const issued = await machines.issue({
        orgId: org,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
}

describe("DialInMachines", () => {
  it("issue returns a cap_dev_ credential that authenticates", async () => {
    const a = await member();
    const m = await connected(a);
    expect(m.credential).toMatch(/^cap_dev_[A-Za-z0-9_-]{43}$/);
    expect(await authenticate(m.credential)).toEqual({
      machineId: m.machineId,
      orgId,
      deviceId: m.deviceId,
      accountId: a,
    });
    expect(await authenticate("cap_pat_whatever")).toBeNull();
    expect(await authenticate(`${m.credential}x`)).toBeNull();
    expect(await authenticate("")).toBeNull();
  });

  it("issuing again revokes the device's active machine", async () => {
    const a = await member();
    const m = await connected(a);
    const again = await withOrgScope(orgId, () =>
      txHost.run(() =>
        machines.issue({
          orgId,
          deviceId: m.deviceId,
          accountId: a,
          name: "box-2",
          os: "darwin",
          arch: "arm64",
          programVersion: "0.1.1",
        }),
      ),
    );
    expect(await authenticate(m.credential)).toBeNull();
    expect((await authenticate(again.credential))?.machineId).toBe(again.machineId);
    expect((await withOrgScope(orgId, () => machines.activeFor(m.deviceId)))?.id).toBe(
      again.machineId,
    );
  });

  it("stops authenticating when the device is deleted", async () => {
    const a = await member();
    const m = await connected(a);
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", m.deviceId)
      .execute();
    expect(await authenticate(m.credential)).toBeNull();
  });

  it("stops authenticating when the person leaves the org or is disabled", async () => {
    const a = await member();
    const m = await connected(a);
    await db.deleteFrom("memberships").where("account_id", "=", a).execute();
    expect(await authenticate(m.credential)).toBeNull();

    const b = await member();
    const n = await connected(b);
    await db.updateTable("accounts").set({ status: "disabled" }).where("id", "=", b).execute();
    expect(await authenticate(n.credential)).toBeNull();
  });

  it("stops authenticating when the org is deleted", async () => {
    const res = await (await session(k, "owner"))({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Doomed" },
    });
    const org = (res.json() as { org: { id: string } }).org.id;
    const a = await member(org);
    const m = await connected(a, org);
    expect(await authenticate(m.credential)).not.toBeNull();
    await db.updateTable("orgs").set({ deleted_at: new Date() }).where("id", "=", org).execute();
    expect(await authenticate(m.credential)).toBeNull();
  });

  it("revokeActive ends the credential; a second call is a no-op", async () => {
    const a = await member();
    const m = await connected(a);
    expect(await withOrgScope(orgId, () => machines.revokeActive(m.deviceId, "revoked"))).toBe(
      m.machineId,
    );
    expect(await authenticate(m.credential)).toBeNull();
    expect(await withOrgScope(orgId, () => machines.activeFor(m.deviceId))).toBeNull();
    expect(
      await withOrgScope(orgId, () => machines.revokeActive(m.deviceId, "revoked")),
    ).toBeNull();
  });

  it("recordConnect stores what the program reported; touch writes at most every 60 s", async () => {
    const a = await member();
    const m = await connected(a);
    await withOrgScope(orgId, () =>
      machines.recordConnect(m.machineId, {
        version: "0.2.0",
        os: "linux",
        arch: "arm64",
        bootId: "boot-1",
      }),
    );
    const row = await db
      .selectFrom("device_machines")
      .selectAll()
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      program_version: "0.2.0",
      os: "linux",
      arch: "arm64",
      boot_id: "boot-1",
    });
    expect(row.last_seen_at).not.toBeNull();

    const seen = row.last_seen_at as Date;
    await withOrgScope(orgId, () => machines.touch(m.machineId));
    const same = await db
      .selectFrom("device_machines")
      .select("last_seen_at")
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(same.last_seen_at?.getTime()).toBe(seen.getTime());

    await db
      .updateTable("device_machines")
      .set({ last_seen_at: sql<Date>`now() - interval '2 minutes'` })
      .where("id", "=", m.machineId)
      .execute();
    await withOrgScope(orgId, () => machines.touch(m.machineId));
    const later = await db
      .selectFrom("device_machines")
      .select("last_seen_at")
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(later.last_seen_at?.getTime()).toBeGreaterThan(Date.now() - 10_000);
  });
});

it("a hello adding a key within the same enrollment bumps authority and preserves unknown keys", async () => {
  const m = await connected(ownerId);
  const { key } = await createFakePasskey({ origin: "https://cap.example", rpId: "cap.example" });
  const fingerprint = await keyFingerprint(key.publicKeySpki);
  const report = {
    keys: [{ keyId: key.keyId, fingerprint }],
    keysRevision: { epoch: randomUUID(), revision: 1 },
  };
  const epoch = () =>
    db
      .selectFrom("permission_authority_epochs")
      .select("revision")
      .where("kind", "=", "device")
      .where("id", "=", m.deviceId)
      .executeTakeFirst();
  await withOrgScope(orgId, () =>
    machines.recordKeys(m.machineId, {
      keys: [],
      keysRevision: { ...report.keysRevision, revision: 0 },
    }),
  );
  const before = await epoch();
  const program = { version: "0.1.0", os: "linux", arch: "x64" };
  await withOrgScope(orgId, () => machines.recordConnect(m.machineId, program, undefined, report));
  const after = await epoch();
  expect(after).not.toEqual(before);
  await withOrgScope(orgId, () => machines.recordConnect(m.machineId, program, undefined, report));
  expect(await epoch()).toEqual(after);
  const row = await db
    .selectFrom("device_machines")
    .select(["pinned_keys", "keys_revision"])
    .where("org_id", "=", orgId)
    .where("id", "=", m.machineId)
    .executeTakeFirstOrThrow();
  expect(row).toEqual({
    pinned_keys: [{ keyId: key.keyId, fingerprint, clientName: null }],
    keys_revision: { ...report.keysRevision, enrolledAt: expect.any(Number) },
  });
  await withOrgScope(orgId, () =>
    machines.logOut({
      orgId,
      deviceId: m.deviceId,
      machineId: m.machineId,
      accountId: ownerId,
    }),
  );
  expect(
    await db
      .selectFrom("device_machines")
      .select(["pinned_keys", "keys_revision"])
      .where("org_id", "=", orgId)
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ pinned_keys: null, keys_revision: null });
});

it("re-enrollment revokes every live delegation and clears remembered signatures", async () => {
  const { deviceId, machineId } = await connected(ownerId);
  const report = { keys: [], keysRevision: { epoch: randomUUID(), revision: 0 } };
  await withOrgScope(orgId, () => machines.recordKeys(machineId, report));
  const a = await seedSigningDelegation(db, {
    orgId,
    accountId: ownerId,
    deviceId,
    keyId: "first",
  });
  const b = await seedSigningDelegation(db, {
    orgId,
    accountId: ownerId,
    deviceId,
    keyId: "second",
  });
  await db
    .insertInto("device_private_hosts")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: deviceId,
      host: "db.corp",
      granted_by: ownerId,
      signature: "{}",
    })
    .execute();
  await db
    .insertInto("device_projects")
    .values({
      device_id: deviceId,
      name: "project",
      path: "/home/owner/project",
      created_by: ownerId,
      signature: "{}",
    })
    .execute();

  await withOrgScope(orgId, () =>
    machines.recordKeys(machineId, {
      keys: [],
      keysRevision: { epoch: randomUUID(), revision: 0 },
    }),
  );
  const rows = await db
    .selectFrom("device_delegations")
    .select(["revoked_at", "revoked_reason"])
    .where("org_id", "=", orgId)
    .where("id", "in", [a.id, b.id])
    .execute();
  expect(rows).toEqual(
    Array(2).fill({ revoked_at: expect.any(Date), revoked_reason: "re-enrolled" }),
  );
  expect(
    await db
      .selectFrom("device_private_hosts")
      .select("signature")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirst(),
  ).toEqual({ signature: null });
  expect(
    await db
      .selectFrom("device_projects")
      .select("signature")
      .where("device_id", "=", deviceId)
      .executeTakeFirst(),
  ).toEqual({ signature: null });
});

it("logout revokes the device's delegations", async () => {
  const { deviceId, machineId } = await connected(ownerId);
  const { id } = await seedSigningDelegation(db, {
    orgId,
    accountId: ownerId,
    deviceId,
    keyId: "signer",
  });
  await withOrgScope(orgId, () =>
    machines.logOut({ orgId, deviceId, machineId, accountId: ownerId }),
  );
  expect(
    await db
      .selectFrom("device_delegations")
      .select(["revoked_at", "revoked_reason"])
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .executeTakeFirst(),
  ).toEqual({
    revoked_at: expect.any(Date),
    revoked_reason: "logout",
  });
});

it("a keys revision audits a local removal and revokes the device's delegations from that key", async () => {
  const { deviceId, machineId } = await connected(ownerId);
  const { key } = await createFakePasskey({ origin: "https://cap.example", rpId: "cap.example" });
  const fingerprint = await keyFingerprint(key.publicKeySpki);
  const epoch = randomUUID();
  await withOrgScope(orgId, () =>
    machines.recordKeys(machineId, {
      keys: [{ keyId: key.keyId, fingerprint }],
      keysRevision: { epoch, revision: 0 },
    }),
  );
  const delegated = await seedSigningDelegation(db, {
    orgId,
    accountId: ownerId,
    deviceId,
    keyId: key.keyId,
  });
  await withOrgScope(orgId, () =>
    machines.recordKeys(machineId, {
      keys: [],
      keysRevision: { epoch, revision: 1 },
    }),
  );
  const removed = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("action", "=", "device.key_removed")
    .where("target", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(removed.detail).toMatchObject({
    deviceId,
    keyId: key.keyId,
    fingerprint,
    clientName: null,
  });
  const delegation = await db
    .selectFrom("device_delegations")
    .select(["revoked_at", "revoked_reason"])
    .where("org_id", "=", orgId)
    .where("id", "=", delegated.id)
    .executeTakeFirstOrThrow();
  expect(delegation).toEqual({ revoked_at: expect.any(Date), revoked_reason: "key_removed" });
  const operation = await db
    .selectFrom("device_signed_ops")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(operation.payload).toEqual({
    type: "revocations",
    digests: [await statementDigestId(delegated.statement)],
  });
});

it.each(["logout", "deleted", "replaced"] as const)(
  "settles a pending consent record as cancelled on %s",
  async (reason) => {
    const { deviceId, machineId } = await connected(ownerId);
    const signer = await createFakeAppKey();
    const now = Date.now();
    const approval = await signer.sign({
      v: 1,
      origin: "https://cap.example",
      orgId,
      deviceId,
      keysEpoch: "test-epoch",
      kind: "machine-consent",
      subject: machineConsentSubject({ switch: "outside-sandbox" }),
      lifetime: "device",
      issuedAt: now,
      expiresAt: now + 60_000,
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    });
    const seq = await withOrgScope(orgId, () =>
      txHost.run(() => k.app.get(SignedOps).owe(orgId, deviceId, { type: "record", approval })),
    );
    await withOrgScope(orgId, () =>
      reason === "logout"
        ? machines.logOut({ orgId, deviceId, machineId, accountId: ownerId })
        : machines.revokeActive(deviceId, reason),
    );
    const row = await db
      .selectFrom("device_signed_ops")
      .select(["acked_at", "failed_reason"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("seq", "=", seq)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ acked_at: null, failed_reason: "cancelled" });
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("org_id", "=", orgId)
        .where("target", "=", deviceId)
        .where("action", "=", "device.signature_refused")
        .execute(),
    ).toEqual([]);
  },
);

it("revokes delegations and clears the previous machine's pins as soon as the link is replaced", async () => {
  const { deviceId, machineId } = await connected(ownerId);
  await withOrgScope(orgId, () =>
    machines.recordKeys(machineId, {
      keys: [{ keyId: "prior-key", fingerprint: "0000-0000-0000-0000" }],
      keysRevision: { epoch: randomUUID(), revision: 0 },
    }),
  );
  const { id } = await seedSigningDelegation(db, {
    orgId,
    accountId: ownerId,
    deviceId,
    keyId: "prior-key",
  });
  await withOrgScope(orgId, () =>
    machines.issue({
      orgId,
      deviceId,
      accountId: ownerId,
      name: "box",
      os: "linux",
      arch: "x64",
      programVersion: "0.1.0",
    }),
  );
  expect(
    await db
      .selectFrom("device_machines")
      .select(["pinned_keys", "keys_revision", "revoked_at"])
      .where("org_id", "=", orgId)
      .where("id", "=", machineId)
      .executeTakeFirst(),
  ).toEqual({ pinned_keys: null, keys_revision: null, revoked_at: expect.any(Date) });
  expect(
    await db
      .selectFrom("device_delegations")
      .select("revoked_reason")
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .executeTakeFirst(),
  ).toEqual({ revoked_reason: "re-enrolled" });
});
