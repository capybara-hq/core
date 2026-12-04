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
import { acctTopic, type Hint, type HintKind } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { asUser, type CookieJar, cookieJar } from "../helpers/http.js";
import { accountsFor, kernelTransaction, orgKernelTransaction } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { openSse, type SseClient, type SseMessage } from "../helpers/sse.js";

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
const open: SseClient[] = [];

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
        // a member may ask for hosts outside the platform's allowlist (network requests)
        sandbox: { limits: { egress: "allowlist", allowHosts: ["pypi.org"] } },
      },
    ),
  );
  hints = k.app.get(InvalidationHints);
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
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

async function stream(orgId: string, p: Person): Promise<SseClient> {
  const s = await openSse(`http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/me/stream`, {
    cookie: p.jar.header() as string,
  });
  expect(s.status).toBe(200);
  open.push(s);
  return s;
}

const hintsIn = (msgs: SseMessage[]): HintKind[] =>
  msgs.filter((m) => m.event === "hint").map((m) => (JSON.parse(m.data as string) as Hint).kind);

/** A stream and the message index its assertions start from. */
interface Watch {
  s: SseClient;
  p: Person;
  from: number;
}
const watch = (s: SseClient, p: Person): Watch => ({ s, p, from: s.messages.length });
const since = (w: Watch) => hintsIn(w.s.messages.slice(w.from));

/** Waits until `w` received `kinds` (in order) since its mark, and asserts nothing else came. */
async function gets(w: Watch, kinds: HintKind[]): Promise<void> {
  await w.s.until(
    (m) => hintsIn(m.slice(w.from)).length >= kinds.length,
    5_000,
    `hints ${kinds.join(", ")}`,
  );
  expect(since(w)).toEqual(kinds);
  w.from = w.s.messages.length;
}

/** Proves `w` got no hint since its mark: a sentinel on its own account topic arrives alone. */
async function getsNothing(w: Watch, sentinel: HintKind): Promise<void> {
  await hints.publish([acctTopic(w.p.id)], { kind: sentinel });
  await gets(w, [sentinel]);
}

describe("hint publishers", () => {
  it("catalog requests: the requester and the org's admins get requests, nobody else", async () => {
    const a = await org();
    const other = await join(a.orgId, "member", "other");
    const b = await org();
    const admin = watch(await stream(a.orgId, a.owner), a.owner);
    const asker = watch(await stream(a.orgId, a.member), a.member);
    const bystander = watch(await stream(a.orgId, other), other);
    const elsewhere = watch(await stream(b.orgId, b.owner), b.owner);
    const filed = await a.member.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/catalog-requests/network`,
      payload: { hosts: ["a.example.com"] },
    });
    expect(filed.statusCode, filed.body).toBe(201);
    const id = (filed.json() as { request: { id: string } }).request.id;
    await gets(admin, ["requests"]);
    await gets(asker, ["requests"]);
    await getsNothing(bystander, "capabilities");
    await getsNothing(elsewhere, "capabilities");

    const decided = await a.owner.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/catalog-requests/${id}/decide`,
      payload: { approve: false, reason: "not now" },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    await gets(asker, ["requests"]);
    await gets(admin, ["requests"]);
    await getsNothing(bystander, "capabilities");
    await getsNothing(elsewhere, "capabilities");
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
    const admin = watch(await stream(a.orgId, a.owner), a.owner);
    const starter = watch(await stream(a.orgId, a.member), a.member);
    const elsewhere = watch(await stream(b.orgId, b.owner), b.owner);

    const escalation = await ask("c-role", { requestedFor: null, approverRole: "admin" });
    await gets(admin, ["inbox"]);
    await getsNothing(starter, "capabilities");
    await getsNothing(elsewhere, "capabilities");

    await ask("c-person", { requestedFor: a.member.id, approverRole: null });
    await gets(starter, ["inbox"]);
    await getsNothing(admin, "capabilities");

    const denied = await a.owner.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/approvals/${escalation.id}/decision`,
      payload: { decision: "deny" },
    });
    expect(denied.statusCode, denied.body).toBe(200);
    await gets(admin, ["inbox"]);
    await getsNothing(starter, "capabilities");
    await getsNothing(elsewhere, "capabilities");
  });

  it("personal inbox items: the item's person gets inbox on post and dismiss", async () => {
    const a = await org();
    const mine = watch(await stream(a.orgId, a.member), a.member);
    const admin = watch(await stream(a.orgId, a.owner), a.owner);
    const { itemId } = await withOrgScope(a.orgId, () =>
      k.app
        .get(InboxItemsService)
        .post(
          { kind: "kernel" },
          { orgId: a.orgId, accountId: a.member.id, kind: "notice", title: "Hello" },
        ),
    );
    await gets(mine, ["inbox"]);
    await getsNothing(admin, "capabilities");
    const dismissed = await a.member.req({
      method: "POST",
      url: `/api/v1/orgs/${a.orgId}/inbox/items/${itemId}/dismiss`,
    });
    expect(dismissed.statusCode, dismissed.body).toBe(204);
    await gets(mine, ["inbox"]);
    await getsNothing(admin, "capabilities");
  });

  it("org notices: the org's admins get inbox, members and other orgs nothing", async () => {
    const a = await org();
    const b = await org();
    const admin = watch(await stream(a.orgId, a.owner), a.owner);
    const member = watch(await stream(a.orgId, a.member), a.member);
    const elsewhere = watch(await stream(b.orgId, b.owner), b.owner);
    await orgKernelTransaction(k, a.orgId, () =>
      addOrgNotice(k.app.get(KernelDb).db, hints, a.orgId, "item_shared", {
        ref: { kind: "plugin", id: randomUUID() },
        name: "crm",
        displayName: null,
        org: "all_orgs",
      }),
    );
    await gets(admin, ["inbox"]);
    await getsNothing(member, "capabilities");
    await getsNothing(elsewhere, "capabilities");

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
    await gets(admin, ["inbox"]);
    await getsNothing(member, "capabilities");
    await getsNothing(elsewhere, "capabilities");
  });

  it("a rolled-back write publishes nothing", async () => {
    const a = await org();
    const admin = watch(await stream(a.orgId, a.owner), a.owner);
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
    await getsNothing(admin, "capabilities");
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
    const member = watch(await stream(a.orgId, a.member), a.member);
    const guests = watch(await stream(a.orgId, guest), guest);
    const elsewhere = watch(await stream(b.orgId, b.member), b.member);
    const off = await a.owner.req({
      method: "PATCH",
      url: `/api/v1/orgs/${a.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(off.statusCode, off.body).toBe(200);
    await gets(member, ["capabilities"]);
    await getsNothing(guests, "inbox");
    await getsNothing(elsewhere, "inbox");

    // the in-process catalog intent event (emitted after a catalog write's commit) is bridged
    await k.app.get(KernelEvents).emit("catalog.org-intent-changed", { orgId: a.orgId });
    await gets(member, ["capabilities"]);
    await getsNothing(elsewhere, "inbox");
  });

  it("platform notices: super admins get platform-inbox, an org owner nothing", async () => {
    const a = await org();
    const root = await join(a.orgId, "member", "root");
    await db
      .updateTable("accounts")
      .set({ is_super_admin: true })
      .where("id", "=", root.id)
      .execute();
    const admin = watch(await stream(a.orgId, root), root);
    const owner = watch(await stream(a.orgId, a.owner), a.owner);
    await kernelTransaction(k, () =>
      addPlatformNotice(k.app.get(KernelDb).db, hints, "push_auth_failed", { plugin: "push-x" }),
    );
    await gets(admin, ["platform-inbox"]);
    await getsNothing(owner, "capabilities");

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
    await gets(admin, ["platform-inbox"]);
    await getsNothing(owner, "capabilities");
  });
});
