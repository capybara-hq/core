import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { InboxItemsService } from "../../src/inbox/inbox-items.service.js";
import { addOrgNotice } from "../../src/inbox/org-notices.js";
import { addPlatformNotice } from "../../src/inbox/platform-notices.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { asUser, type CookieJar, cookieJar } from "../helpers/http.js";
import { accountsFor, kernelTransaction, orgKernelTransaction } from "../helpers/identity.js";
import { expectHints, expectNoHints, type HintWatch, openHintWatch } from "../helpers/me-stream.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * The kernel's hint publishers (account invalidation stream spec §4) on one app: each family goes
 * through a real write, and the test asserts the exact hint on the streams that should get it and
 * nothing on the others (a member never gets an admin-only hint; another org gets nothing).
 * Absence is proven with a sentinel: after the write's hint reached a stream that should get it
 * (so the write's publishes are on the bus), each other stream gets a sentinel on its own account
 * topic; one publisher and one subscriber connection keep the order, so a hint it would have got
 * arrives before its sentinel.
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let hints: InvalidationHints;
const open: HintWatch[] = [];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rdc.url },
      {
        roles: ["api"],
        runtime: { sseHeartbeatMs: 1_000, sseRecheckMs: 60_000 },
      },
    ),
  );
  hints = k.app.get(InvalidationHints);
});
afterEach(() => {
  for (const w of open.splice(0)) w.s.close();
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

let seq = 0;

interface Person {
  id: string;
  req: Req;
  jar: CookieJar;
}

async function person(prefix: string): Promise<Person> {
  seq += 1;
  const login = `${prefix}${seq}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  const jar = cookieJar();
  const req = asUser(k.http, jar);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { id, req, jar };
}

async function join(orgId: string, role: OrgRole, prefix: string = role): Promise<Person> {
  const p = await person(prefix);
  await db.insertInto("memberships").values({ org_id: orgId, account_id: p.id, role }).execute();
  return p;
}

/** An org owned by a fresh account, with a member, and that owner. */
async function org(): Promise<{ orgId: string; owner: Person; member: Person }> {
  const owner = await person("owner");
  const orgId = await createOrg(owner.req, `Org ${seq}`);
  return { orgId, owner, member: await join(orgId, "member") };
}

/** `p`'s stream of `orgId`, closed after the test. */
async function watch(orgId: string, p: Person): Promise<HintWatch> {
  const w = await openHintWatch(k, p.jar.header() as string, p.id, orgId);
  open.push(w);
  return w;
}

describe("hint publishers", () => {
  it("catalog requests: the requester and the org's admins get requests, nobody else", async () => {
    const a = await org();
    const other = await join(a.orgId, "member", "other");
    const b = await org();
    const admin = await watch(a.orgId, a.owner);
    const asker = await watch(a.orgId, a.member);
    const bystander = await watch(a.orgId, other);
    const elsewhere = await watch(b.orgId, b.owner);
    const itemId = randomUUID();
    await sql`INSERT INTO capybara.catalog_items (id, name, publisher, description, latest_version, scope)
      VALUES (${itemId}, 'hint-plugin', 'test', 'test', '1.0.0', 'optional')`.execute(raw);
    const filed = await a.member.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/catalog-requests/enable`,
      payload: { subject: { kind: "plugin", id: itemId } },
    });
    expect(filed.statusCode, filed.body).toBe(201);
    const id = (filed.json() as { request: { id: string } }).request.id;
    await expectHints(admin, ["requests"]);
    await expectHints(asker, ["requests"]);
    await expectNoHints(k, bystander, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");

    const decided = await a.owner.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/catalog-requests/${id}/decide`,
      payload: { approve: false, reason: "not now" },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    await expectHints(asker, ["requests"]);
    await expectHints(admin, ["requests"]);
    await expectNoHints(k, bystander, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");
  });

  it("tool approvals: a role escalation reaches the role, a personal one its person", async () => {
    const a = await org();
    const b = await org();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const runId = randomUUID();
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agentId}, ${a.orgId}, ${a.member.id}, 'org', 1)`.execute(raw);
    await sql`INSERT INTO capybara.agent_versions (agent_id, version, definition, created_by)
      VALUES (${agentId}, 1, ${JSON.stringify({ name: "Writer" })}::jsonb, ${a.member.id})`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      VALUES (${conversationId}, ${a.orgId}, ${agentId}, ${a.member.id})`.execute(raw);
    await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version, trigger_account_id, trigger_seq)
      VALUES (${runId}, ${conversationId}, 'running', 1, ${a.member.id}, 0)`.execute(raw);
    const ask = (
      callId: string,
      to: { requestedFor: string | null; approverRole: OrgRole | null },
    ) =>
      withOrgScope(a.orgId, () =>
        k.app.get(ApprovalsService).request({
          orgId: a.orgId,
          conversationId,
          runId,
          step: 1,
          callId,
          toolKey: "Bash",
          specHash: "h",
          connectorId: null,
          input: { command: "ls" },
          ...to,
        }),
      );
    const admin = await watch(a.orgId, a.owner);
    const starter = await watch(a.orgId, a.member);
    const elsewhere = await watch(b.orgId, b.owner);

    const escalation = await ask("c-role", { requestedFor: null, approverRole: "admin" });
    await expectHints(admin, ["inbox"]);
    await expectNoHints(k, starter, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");

    await ask("c-person", { requestedFor: a.member.id, approverRole: null });
    await expectHints(starter, ["inbox"]);
    await expectNoHints(k, admin, "capabilities");

    const denied = await a.owner.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/approvals/${escalation.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(denied.statusCode, denied.body).toBe(200);
    await expectHints(admin, ["inbox"]);
    await expectNoHints(k, starter, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");
  });

  it("personal inbox items: the item's person gets inbox on post and dismiss", async () => {
    const a = await org();
    const mine = await watch(a.orgId, a.member);
    const admin = await watch(a.orgId, a.owner);
    const { itemId } = await withOrgScope(a.orgId, () =>
      k.app
        .get(InboxItemsService)
        .post(
          { kind: "kernel" },
          { orgId: a.orgId, accountId: a.member.id, kind: "notice", title: "Hello" },
        ),
    );
    await expectHints(mine, ["inbox"]);
    await expectNoHints(k, admin, "capabilities");
    const dismissed = await a.member.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/inbox/items/${itemId}/dismiss`,
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    await expectHints(mine, ["inbox"]);
    await expectNoHints(k, admin, "capabilities");
  });

  it("org notices: the org's admins get inbox, members and other orgs nothing", async () => {
    const a = await org();
    const b = await org();
    const admin = await watch(a.orgId, a.owner);
    const member = await watch(a.orgId, a.member);
    const elsewhere = await watch(b.orgId, b.owner);
    await orgKernelTransaction(k, a.orgId, () =>
      addOrgNotice(k.app.get(KernelDb).db, hints, a.orgId, "item_shared", {
        ref: { kind: "plugin", id: randomUUID() },
        name: "crm",
        displayName: null,
        org: "all_orgs",
      }),
    );
    await expectHints(admin, ["inbox"]);
    await expectNoHints(k, member, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");

    // an admin's dismissal clears it for every admin of the org
    const notice = await db
      .selectFrom("org_notices")
      .select("id")
      .where("org_id", "=", a.orgId)
      .executeTakeFirstOrThrow();
    const dismissed = await a.owner.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/inbox/notices/${notice.id}/dismiss`,
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    await expectHints(admin, ["inbox"]);
    await expectNoHints(k, member, "capabilities");
    await expectNoHints(k, elsewhere, "capabilities");
  });

  it("writes in one transaction coalesce: one hint per kind and topic, after the commit", async () => {
    const a = await org();
    await db
      .updateTable("accounts")
      .set({ is_super_admin: true })
      .where("id", "=", a.owner.id)
      .execute();
    const admin = await watch(a.orgId, a.owner);
    const member = await watch(a.orgId, a.member);
    await orgKernelTransaction(k, a.orgId, async () => {
      const t = k.app.get(KernelDb).db;
      for (let i = 0; i < 5; i++) {
        await addOrgNotice(t, hints, a.orgId, "item_shared", {
          ref: { kind: "plugin", id: randomUUID() },
          name: `crm-${i}`,
          displayName: null,
          org: "all_orgs",
        });
        await addPlatformNotice(t, hints, "push_auth_failed", { plugin: `push-c${i}` });
      }
    });
    // five notices of each: one inbox (admin role topic) and one platform-inbox, in the order
    // the transaction first owed them
    await expectHints(admin, ["inbox", "platform-inbox"]);
    await expectNoHints(k, admin, "capabilities");
    await expectNoHints(k, member, "capabilities");
  });

  it("a rolled-back write publishes nothing", async () => {
    const a = await org();
    const admin = await watch(a.orgId, a.owner);
    await expect(
      orgKernelTransaction(k, a.orgId, async () => {
        await addOrgNotice(k.app.get(KernelDb).db, hints, a.orgId, "item_shared", {
          ref: { kind: "plugin", id: randomUUID() },
          name: "crm",
          displayName: null,
          org: "all_orgs",
        });
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await expectNoHints(k, admin, "capabilities");
    const notices = await db
      .selectFrom("org_notices")
      .select("id")
      .where("org_id", "=", a.orgId)
      .execute();
    expect(notices).toEqual([]);
  });

  it("capabilities: an org's model switch and its intent event reach its members, not guests", async () => {
    const a = await org();
    const guest = await join(a.orgId, "guest");
    const b = await org();
    const member = await watch(a.orgId, a.member);
    const guests = await watch(a.orgId, guest);
    const elsewhere = await watch(b.orgId, b.member);
    const off = await a.owner.req({
      method: "PATCH",
      url: `/api/v1/orgs/${a.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(off.statusCode, off.body).toBe(200);
    await expectHints(member, ["capabilities"]);
    await expectNoHints(k, guests, "inbox");
    await expectNoHints(k, elsewhere, "inbox");

    // the in-process catalog intent event (emitted after a catalog write's commit) is bridged
    await k.app.get(KernelEvents).emit("catalog.org-intent-changed", { orgId: a.orgId });
    await expectHints(member, ["capabilities"]);
    await expectNoHints(k, elsewhere, "inbox");
  });

  it("platform notices: super admins get platform-inbox, an org owner nothing", async () => {
    const a = await org();
    const root = await join(a.orgId, "member", "root");
    await db
      .updateTable("accounts")
      .set({ is_super_admin: true })
      .where("id", "=", root.id)
      .execute();
    const admin = await watch(a.orgId, root);
    const owner = await watch(a.orgId, a.owner);
    await kernelTransaction(k, () =>
      addPlatformNotice(k.app.get(KernelDb).db, hints, "push_auth_failed", { plugin: "push-x" }),
    );
    await expectHints(admin, ["platform-inbox"]);
    await expectNoHints(k, owner, "capabilities");

    // a super admin's dismissal clears it for every super admin
    const notice = await db
      .selectFrom("platform_notices")
      .select("id")
      .where("kind", "=", "push_auth_failed")
      .where("dismissed_at", "is", null)
      .executeTakeFirstOrThrow();
    const dismissed = await root.req({
      method: "POST",
      url: `/api/v1/admin/inbox/notices/${notice.id}/dismiss`,
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    await expectHints(admin, ["platform-inbox"]);
    await expectNoHints(k, owner, "capabilities");
  });
});
