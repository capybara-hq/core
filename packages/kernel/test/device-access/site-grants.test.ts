import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  DeviceSiteGrants,
  revokeSiteGrantsOfConversation,
  revokeSiteGrantsOfDevice,
  revokeSiteGrantsOfExtension,
  type SiteGrantKey,
} from "../../src/device-access/site-grants.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { accountsFor, handlesFor, legacyDbFor } from "../helpers/identity.js";

let pgc: TestContainer;
let pool: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let txHost: TransactionHost;
let grants: DeviceSiteGrants;
let ownerId: string;
let key: SiteGrantKey;
let runId: string;

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, {
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
    schema: "capybara",
  });
  pool = createDb(pgc.url, 5);
  db = legacyDbFor(pool);
  const handles = handlesFor(pool);
  txHost = handles.txHost;
  grants = new DeviceSiteGrants(handles.db, txHost);
  ownerId = (
    await accountsFor(db).createLocal({
      login: "site-owner",
      displayName: "Site owner",
      password: "testing-password",
    })
  ).id;
});

afterAll(async () => {
  await pool?.destroy();
  await pgc?.stop();
});

beforeEach(async () => {
  const orgId = randomUUID();
  const deviceId = randomUUID();
  const agentId = randomUUID();
  const rootConversationId = randomUUID();
  runId = randomUUID();
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Org", created_by: ownerId })
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_account_id: ownerId,
      owner_kind: "personal",
      name: "Workstation",
    })
    .execute();
  await db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: ownerId,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await db
    .insertInto("conversations")
    .values({
      id: rootConversationId,
      org_id: orgId,
      account_id: ownerId,
      agent_id: agentId,
      device_id: deviceId,
      source: "web",
      title: null,
    })
    .execute();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: rootConversationId,
      status: "waiting",
      agent_version: 1,
      trigger_account_id: ownerId,
      trigger_seq: 1,
      execution_id: null,
      job_id: null,
    })
    .execute();
  key = {
    orgId,
    deviceId,
    rootConversationId,
    serviceId: "browser.browser",
    origin: "https://app.example.com",
    action: "evaluate",
  };
});

const inOrg = <T>(fn: () => T): T => withOrgScope(key.orgId, fn);

async function approval(): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("approvals")
    .values({
      id,
      org_id: key.orgId,
      conversation_id: key.rootConversationId,
      run_id: runId,
      call_id: id,
      tool_key: "browser_evaluate",
      requested_for: ownerId,
      approver_role: null,
      scope: "session",
      decided_by: ownerId,
      expires_at: sql<Date>`now() + interval '1 hour'`,
      spec_hash: "test",
      connector_id: null,
    })
    .execute();
  return id;
}

async function issue(grantKey = key, approvalId?: string) {
  const id = approvalId ?? (await approval());
  return inOrg(() =>
    txHost.run(() => grants.grantIn(grantKey, { approvalId: id, actorAccountId: ownerId })),
  );
}

const live = (scope = key) => inOrg(() => grants.liveForRoot(scope));
const available = (grantKey = key) => inOrg(() => grants.canGrant(grantKey));
const revoke = (grantKey = key) => inOrg(() => grants.revoke(grantKey, ownerId));
const audits = (action: string) =>
  db
    .selectFrom("audit_events")
    .selectAll()
    .where("org_id", "=", key.orgId)
    .where("action", "=", action)
    .execute();

describe("device site grants", () => {
  it("returns the live grant on duplicate approvals without extending its expiry", async () => {
    const first = await issue();
    expect(first).toEqual({
      origin: "https://app.example.com",
      action: "evaluate",
      source: "human",
      expiresAt: expect.any(String),
    });
    const remaining = Date.parse(first?.expiresAt ?? "") - Date.now();
    expect(remaining).toBeGreaterThan(23 * 3_600_000);
    expect(remaining).toBeLessThanOrEqual(24 * 3_600_000);
    expect(await issue()).toEqual(first);
    expect(await live()).toEqual([first]);
    expect(await audits("device.site_granted")).toHaveLength(1);
  });

  it("scopes reads and explicit revocation to the full grant tuple", async () => {
    const originVariant = { ...key, origin: "https://app.example.com:444" };
    const actionVariant = { ...key, action: "storage-read" } as const;
    const serviceVariant = { ...key, serviceId: "browser.preview" };
    const first = await issue();
    const second = await issue(originVariant);
    const third = await issue(actionVariant);
    const otherService = await issue(serviceVariant);

    for (const wrongScope of [
      { ...key, orgId: randomUUID() },
      { ...key, deviceId: randomUUID() },
      { ...key, rootConversationId: randomUUID() },
    ]) {
      expect(await live(wrongScope)).toEqual([]);
    }
    expect(await live(serviceVariant)).toEqual([otherService]);
    await revoke();
    await revoke();
    expect(await live()).toEqual(expect.arrayContaining([second, third]));
    expect(await live()).toHaveLength(2);
    expect(await live()).not.toContainEqual(first);
    expect(await live(serviceVariant)).toEqual([otherService]);
    expect(await audits("device.site_revoked")).toHaveLength(1);
  });

  it("rejects a write for someone else's device or a stale root", async () => {
    const approvalId = await approval();
    await inOrg(() =>
      txHost.run(() =>
        expect(
          grants.grantIn(key, {
            approvalId,
            actorAccountId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: "conversation.not_found" }),
      ),
    );
    await expect(issue({ ...key, deviceId: randomUUID() })).rejects.toMatchObject({
      code: "conversation.not_found",
    });
    await db
      .updateTable("conversations")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", key.rootConversationId)
      .execute();
    await expect(issue()).rejects.toMatchObject({ code: "conversation.not_found" });
    expect(await live()).toEqual([]);
  });

  it("ends an expired grant, then admits a fresh approval for the same tuple", async () => {
    const approvalId = await approval();
    await issue(key, approvalId);
    await db
      .updateTable("device_site_grants")
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where("approval_id", "=", approvalId)
      .execute();

    expect(await live()).toEqual([]);
    expect(await issue(key, approvalId)).toBeNull();
    const fresh = await issue();
    expect(fresh).toMatchObject({ origin: key.origin, source: "human" });
    expect(await live()).toEqual([fresh]);
    expect(await audits("device.site_granted")).toHaveLength(2);
  });

  it("serializes admission of the twentieth grant across services", async () => {
    for (let i = 0; i < 19; i++) {
      await issue({ ...key, origin: `https://site-${i}.example.com` });
    }
    const other = { ...key, serviceId: "browser.preview" };
    expect(await available()).toBe(true);
    expect(await available(other)).toBe(true);
    const [first, second] = await Promise.all([issue(), issue(other)]);
    expect([first, second].filter((result) => result !== null)).toHaveLength(1);
    expect(await available(first ? key : other)).toBe(true);
    expect(await available(first ? other : key)).toBe(false);
    expect(await audits("device.site_granted")).toHaveLength(20);
  });

  it("rolls back grant creation and its audit with the approval decision", async () => {
    const approvalId = await approval();
    await expect(
      inOrg(() =>
        txHost.run(async () => {
          await grants.grantIn(key, { approvalId, actorAccountId: ownerId });
          throw new Error("decision rolled back");
        }),
      ),
    ).rejects.toThrow("decision rolled back");
    expect(await live()).toEqual([]);
    expect(await audits("device.site_granted")).toEqual([]);
  });

  it("revokes all of a deleted conversation's grants in its deleting transaction", async () => {
    await issue();
    const alt = { ...key, serviceId: "browser.preview" };
    await issue(alt);
    await inOrg(() =>
      txHost.run(async () => {
        const scoped = handlesFor(pool).db.db;
        await scoped
          .updateTable("conversations")
          .set({ deleted_at: sql<Date>`now()` })
          .where("org_id", "=", key.orgId)
          .where("id", "=", key.rootConversationId)
          .execute();
        await revokeSiteGrantsOfConversation(scoped, key);
      }),
    );
    expect(await live()).toEqual([]);
    expect(await live(alt)).toEqual([]);
    expect(await audits("device.site_revoked")).toHaveLength(2);
    await expect(issue()).rejects.toMatchObject({ code: "conversation.not_found" });
  });

  it("revokes extension-owned and offboarded device grants without leaving a usable consent", async () => {
    await issue();
    const otherExtension = { ...key, serviceId: "browser-extra.preview" };
    await issue(otherExtension);
    const scoped = handlesFor(pool).db;
    await inOrg(() =>
      txHost.run(() =>
        revokeSiteGrantsOfExtension(scoped.db, { orgId: key.orgId, extensionName: "browser" }),
      ),
    );
    expect(await live()).toEqual([]);
    expect(await live(otherExtension)).toHaveLength(1);
    await inOrg(() => txHost.run(() => revokeSiteGrantsOfDevice(scoped.db, key)));
    expect(await live(otherExtension)).toEqual([]);
    expect(await audits("device.site_revoked")).toHaveLength(2);
  });

  it("purges grants whose consent ended outside the retention window", async () => {
    const expired = await approval();
    const revoked = await approval();
    await issue(key, expired);
    await issue({ ...key, origin: "https://old.example.com" }, revoked);
    const recent = await issue({ ...key, origin: "https://recent.example.com" });
    await db
      .updateTable("device_site_grants")
      .set({ expires_at: sql<Date>`now() - interval '31 days'` })
      .where("approval_id", "=", expired)
      .execute();
    await db
      .updateTable("device_site_grants")
      .set({ revoked_at: sql<Date>`now() - interval '31 days'` })
      .where("approval_id", "=", revoked)
      .execute();

    expect(await grants.purgeEnded()).toBe(2);
    expect(await live()).toEqual([recent]);
    expect(await audits("device.site_granted")).toHaveLength(3);
  });
});
