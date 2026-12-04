import { fileURLToPath } from "node:url";
import {
  type FakeChannelServer,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { AccountsService } from "../../src/identity/accounts.js";
import { DirectorySyncStates } from "../../src/orgs/directory-sync-state.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * The directory sync state routes (multi-capability extension pages spec §3): the org's state
 * (`org.members.manage`) and the platform's per-extension list of orgs (super admin).
 */

const DIR_MINI = fileURLToPath(new URL("../fixtures/plugins/dir-mini/index.ts", import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let fd: FakeChannelServer;
let accounts: AccountsService;
let ownerReq: Req;
let memberReq: Req;
let rootReq: Req;
let memberId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  fd = await startFakeChannelServer();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { extensions: [MODEL_FAKE, DIR_MINI], auth: { cookieSecure: false } },
    ),
  );
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  accounts = accountsFor(db);
  await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  memberId = (await accounts.createLocal({ login: "member", password: PW, displayName: "M" })).id;
  const root = await accounts.createLocal({ login: "root", password: PW, displayName: "Root" });
  await sql`update capybara.accounts set is_super_admin = true where id = ${root.id}`.execute(raw);
  ownerReq = await session(k, "owner");
  memberReq = await session(k, "member");
  rootReq = await session(k, "root");
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await fd?.stop();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** A new org (named `name`) with dir-mini enabled; `copy` saves the org's own directory URL. */
async function orgWithDirectory(name: string, copy: boolean): Promise<string> {
  const orgId = await createOrgWithProviders(k, ownerReq, name);
  const res = await ownerReq({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/dir-mini`,
    payload: { enabled: true },
  });
  expect(res.statusCode, res.body).toBe(200);
  if (copy) {
    const put = await ownerReq({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/overrides`,
      payload: { values: { directoryUrl: fd.book(name).url } },
    });
    expect(put.statusCode, put.body).toBe(200);
  }
  return orgId;
}

/** Seeds the state row of (org, dir-mini) as an admin. */
async function seedState(orgId: string, outcome: string, error: string | null = null) {
  await sql`insert into capybara.directory_sync_state
      (org_id, plugin, last_started_at, last_finished_at, last_trigger, last_outcome, last_counts,
       last_error_code, last_error, consecutive_failures)
    values (${orgId}, 'dir-mini', now(), now(), 'schedule', ${outcome},
      ${JSON.stringify({ added: 1, removed: 0, failed: 0, total: 1, skippedLastOwner: 0 })}::jsonb,
      ${outcome === "failed" ? "list_failed" : outcome === "partial" ? "member_failures" : null},
      ${error}, ${outcome === "failed" ? 1 : 0})`.execute(raw);
}

describe("GET /api/v1/orgs/:orgId/extensions/:extension/directory", () => {
  it("org admin reads the org's state; null before the first run", async () => {
    const orgId = await orgWithDirectory("Dir http A", true);
    const before = await ownerReq({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`,
    });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toEqual({ state: null });
    await seedState(orgId, "failed", "directory returned 500");
    const res = await ownerReq({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      orgId,
      plugin: "dir-mini",
      running: false,
      runningSince: null,
      lastTrigger: "schedule",
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "directory returned 500",
      consecutiveFailures: 1,
      people: 0,
    });
  });

  it("member gets 403", async () => {
    const orgId = await orgWithDirectory("Dir http member", true);
    await sql`insert into capybara.memberships (org_id, account_id, role)
      values (${orgId}, ${memberId}, 'member')`.execute(raw);
    const res = await memberReq({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/extensions/dir-mini/directory`,
    });
    expect(res.statusCode, res.body).toBe(403);
  });
});

describe("GET /api/v1/admin/extensions/:name/directory/orgs", () => {
  it("super admin lists orgs with the attention filter; config kind own when the org saved a copy", async () => {
    const synced = await orgWithDirectory("Dir list 1 synced", true);
    const failed = await orgWithDirectory("Dir list 2 failed", true);
    const partial = await orgWithDirectory("Dir list 3 partial", false);
    await seedState(synced, "synced");
    await seedState(failed, "failed", "boom");
    await seedState(partial, "partial");
    const all = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs",
    });
    expect(all.statusCode, all.body).toBe(200);
    const rows = (all.json() as { items: { orgId: string }[] }).items;
    const ours = rows.filter((r) => [synced, failed, partial].includes(r.orgId));
    expect(ours.map((r) => r.orgId)).toEqual([synced, failed, partial]);

    const attention = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs?attention=1",
    });
    expect(attention.statusCode, attention.body).toBe(200);
    const body = attention.json() as {
      items: Record<string, unknown>[];
      next: string | null;
    };
    const flagged = body.items.filter((r) => [synced, failed, partial].includes(r.orgId as string));
    expect(flagged).toHaveLength(2);
    expect(flagged[0]).toMatchObject({
      orgId: failed,
      orgName: "Dir list 2 failed",
      config: { kind: "own" },
      people: 0,
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "boom",
    });
    expect((flagged[0]?.config as { since?: string }).since).toEqual(expect.any(String));
    expect(flagged[1]).toMatchObject({
      orgId: partial,
      config: { kind: "platform" },
      lastOutcome: "partial",
      lastErrorCode: "member_failures",
    });
    expect(body.next).toBeNull();
  });

  it("pages by cursor (org name, id) and refuses a malformed one", async () => {
    await orgWithDirectory("Dir page x", false);
    const states = k.app.get(DirectorySyncStates);
    const all = await states.listForPlugin("dir-mini");
    expect(all.next).toBeNull();
    const walked: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await states.listForPlugin("dir-mini", { cursor, limit: 1 });
      walked.push(...page.items.map((r) => r.orgId));
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(walked).toEqual(all.items.map((r) => r.orgId));
    expect(all.items.map((r) => r.orgName)).toEqual(all.items.map((r) => r.orgName).sort());
    const bad = await rootReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs?cursor=nope",
    });
    expect(bad.statusCode, bad.body).toBe(400);
  });

  it("an org admin who is no super admin gets 403", async () => {
    const res = await ownerReq({
      method: "GET",
      url: "/api/v1/admin/extensions/dir-mini/directory/orgs",
    });
    expect(res.statusCode, res.body).toBe(403);
  });
});
