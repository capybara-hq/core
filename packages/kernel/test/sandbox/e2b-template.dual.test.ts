import { randomUUID } from "node:crypto";
import { type FakeE2BServer, startFakeE2B, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { SuperAdminLock } from "../../src/identity/super-admin.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import {
  E2bTemplateBuilds,
  E2bTemplateUnavailableError,
} from "../../src/sandbox/e2b-template/builds.js";
import {
  E2bEndpoint,
  e2bEndpointDigest,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { databaseHandles } from "../helpers/database.js";

const api = "https://api.e2b.invalid";
const domain = "e2b.invalid";
const admin = randomUUID();
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  fake: FakeE2BServer,
  a: ReturnType<typeof replica>,
  b: ReturnType<typeof replica>;
let available = true,
  mayApply = true,
  refused = false;
let configVersion = "1";
const writes: string[] = [];
function replica() {
  const pool = createDb(pg.url, 4);
  const h = databaseHandles(pool, createLogger("error"));
  const endpoint = new E2bEndpoint({
    config: async () => ({ apiUrl: refused ? "https://other.invalid" : api, domain }),
    net: { fetch: async (url, init) => fetch(String(url).replace(api, fake.url), init) },
  });
  const builds = new E2bTemplateBuilds(
    h.db,
    h.txHost,
    new OutboxService(h.txHost, h.db, async () => {}),
    new SuperAdminLock(h.db, h.xactLock, h.txHost),
    { e2bEndpoint: () => endpoint },
    {
      read: async () =>
        available
          ? {
              apiKey: fake.apiKey,
              endpointDigest: Buffer.from(e2bEndpointDigest(api, domain)).toString("hex"),
              configVersion,
            }
          : undefined,
      apply: async (build) => {
        if (mayApply) writes.push(build.alias);
        return mayApply;
      },
    },
  );
  return { pool, db: h.db, builds };
}
beforeAll(async () => {
  [pg, fake] = await Promise.all([startTestPostgres(), startFakeE2B({ templates: ["seed"] })]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  a = replica();
  b = replica();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    a.pool,
  );
});
afterAll(async () => {
  await Promise.all([a?.pool.destroy(), b?.pool.destroy(), fake?.close()]);
  await pg?.stop();
});
async function run(id: string) {
  for (let i = 0; i < 24; i++) {
    const row = await a.db
      .selectFrom("device_e2b_template_builds")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    if (row.step === "done") return row;
    const data = { id, attempt: row.attempt };
    const job = await a.db
      .selectFrom("outbox")
      .selectAll()
      .where(
        "job_id",
        "=",
        row.attempt === 0
          ? `e2b-template-build-${id}`
          : `e2b-template-build-${id}-${row.step}-${row.attempt}`,
      )
      .executeTakeFirstOrThrow();
    expect(job.data).toEqual(data);
    await Promise.all([a.builds.process(data), b.builds.process(data)]);
  }
  throw new Error("Build did not settle");
}
it("serializes clicks, sends each step once and applies a verified private alias", async () => {
  expect(await orgCatalogDrift(a.db.db)).toBeUndefined();
  const [left, right] = await Promise.all([a.builds.request(admin), b.builds.request(admin)]);
  expect(right.id).toBe(left.id);
  const row = await run(left.id);
  expect(row.phase).toBe("applied");
  expect(writes).toEqual([left.alias]);
  expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(2);
});
it("reuses the same idempotency key after losing a create reply", async () => {
  fake.dropReplyNext({ path: /^\/v3\/templates$/ });
  const build = await a.builds.request(admin);
  expect((await run(build.id)).phase).toBe("applied");
  expect(fake.calls.filter((c) => c.idempotencyKey === build.id)).toHaveLength(2);
});
it("keeps a verified build ready and disallows a superseded apply", async () => {
  mayApply = false;
  const first = await a.builds.request(admin);
  expect((await run(first.id)).phase).toBe("ready");
  mayApply = true;
  const newer = await a.builds.request(admin);
  await expect(a.builds.apply(first.id, admin)).rejects.toThrow(E2bTemplateUnavailableError);
  configVersion = "2";
  expect((await run(newer.id)).failure).toBe("config_changed");
});
it("refuses unavailable config and expires overdue work without a provider call", async () => {
  available = false;
  await expect(a.builds.request(admin)).rejects.toThrow(E2bTemplateUnavailableError);
  available = true;
  const { id } = await a.builds.request(admin);
  const count = fake.calls.length;
  await sql`UPDATE capybara.device_e2b_template_builds SET deadline_at=now() WHERE id=${id}`.execute(
    a.pool,
  );
  expect((await run(id)).failure).toBe("timeout");
  expect(fake.calls).toHaveLength(count);
});
it.each([
  "endpoint_refused",
  "alias_taken",
  "provider_error",
  "concurrent_build",
  "alias_mismatch",
  "build_failed",
])("fails closed on %s", async (code) => {
  const { id } = await a.builds.request(admin);
  const before = writes.length;
  if (code === "endpoint_refused") refused = true;
  if (code === "alias_taken") fake.replyNext({ path: /aliases/ }, 200, {});
  if (code === "provider_error") fake.failNext({ path: /aliases/ }, 503, "private");
  if (code === "concurrent_build") fake.replyNext({ path: /\/builds$/ }, 200, []);
  if (code === "alias_mismatch")
    fake.replyNext({ path: /\/v3\/templates$/ }, 202, { public: true });
  if (code === "build_failed") fake.replyNext({ path: /\/status$/ }, 200, { status: "unknown" });
  const row = await run(id);
  refused = false;
  expect(row.failure).toBe(code);
  expect(JSON.stringify(row)).not.toContain("private");
  expect(writes).toHaveLength(before);
});

it("rechecks the actor before scheduling and allows another admin to apply a ready row", async () => {
  const other = randomUUID();
  await expect(a.builds.request(other)).rejects.toMatchObject({ code: "forbidden" });
  mayApply = false;
  const { id } = await a.builds.request(admin);
  expect((await run(id)).phase).toBe("ready");
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${other},'Other','active',true)`.execute(
    a.pool,
  );
  mayApply = true;
  expect((await b.builds.apply(id, other)).phase).toBe("applied");
});
it("recovers a lost create even when a replay reports a conflict", async () => {
  const build = await a.builds.request(admin);
  fake.dropReplyNext({ path: /^\/v3\/templates$/ });
  // Advance the first three steps, losing the create reply.
  for (const attempt of [0, 2, 4]) await a.builds.process({ id: build.id, attempt });
  fake.failNext({ path: /^\/v3\/templates$/ }, 409);
  expect((await run(build.id)).phase).toBe("applied");
  expect(fake.calls.filter((c) => c.idempotencyKey === build.id)).toHaveLength(2);
});

it("expires an undelivered request and fences a late delivery", async () => {
  const lost = await a.builds.request(admin);
  await a.db
    .updateTable("device_e2b_template_builds")
    .set({ deadline_at: sql<Date>`clock_timestamp() - interval '1 second'` })
    .where("id", "=", lost.id)
    .execute();
  const next = await b.builds.request(admin);
  expect(next.id).not.toBe(lost.id);
  await a.builds.process({ id: lost.id, attempt: 0 });
  expect((await run(lost.id)).failure).toBe("timeout");
  expect((await run(next.id)).phase).toBe("applied");
});
