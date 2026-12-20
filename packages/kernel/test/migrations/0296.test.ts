import { randomBytes, randomUUID } from "node:crypto";
import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { recordOrphan } from "../../src/erasure/cloud-outcomes.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

// 0296 (#2312 PR 4, spec §5.2): a platform intent ends abandoned_unresolved from pending under the
// reconcile's live claim only at the failure cap, the time cap or after a create_multiple record;
// the failure counter never goes down.

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  runtime: ReturnType<typeof createDb>,
  h: DatabaseHandles,
  admin: string;
const log = createLogger("error");

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 4);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 4, undefined, { rls: "enforce" });
  h = databaseHandles(runtime, log);
  admin = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One')`.execute(pool);
});
afterAll(async () => {
  await runtime?.destroy();
  await pool?.destroy();
  await pg?.stop();
});

/** A pending platform intent on a fresh route, its version live. */
async function pending(initial = 0) {
  const route = randomUUID();
  const engine = randomUUID();
  const deployment = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes
 (route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin)
 VALUES (${route},'device-e2b',${engine},${deployment},${Buffer.alloc(32, 7)},'platform')`.execute(
    pool,
  );
  const { version } = await seedCloudVersion(pool, { route });
  const device = randomUUID();
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${device},'one','personal',${admin},'device-e2b')`.execute(pool);
  const { row } = await withOrgScope("one", () =>
    h.txHost.run(() =>
      reserveDeviceAllocation(h.db, {
        org_id: "one",
        device_id: device,
        provider: "device-e2b",
        deployment_id: deployment,
        engine_id: engine,
        profile_digest: "a".repeat(64),
        resource_role: "instance",
        instance_generation: randomUUID(),
        fence: 1,
        credential_origin: "platform",
        cleanup_credential_ref: version,
        parent_fs_allocation_id: null,
      }),
    ),
  );
  const allocation = row.allocation_id;
  await scoped(sql`INSERT INTO capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
 route_version,credential_origin,platform_version,request_digest,dispatch_lease,dispatch_until,reconcile_failures)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,
 fence,${route},'platform',cleanup_credential_ref,${randomBytes(32)},gen_random_uuid(),now()+interval '1 hour',${initial}
 FROM capybara.device_provider_allocations WHERE allocation_id=${allocation}`);
  return { allocation, engine, deployment, row };
}
const scoped = (query: ReturnType<typeof sql>) => withOrgScope("one", () => query.execute(runtime));
const claim = (allocation: string, until = "now()+interval '60 seconds'") =>
  scoped(sql`UPDATE capybara.device_create_intents SET claim_generation=claim_generation+1,
 claim_until=${sql.raw(until)} WHERE allocation_id=${allocation}`);
const abandon = (allocation: string, extra = sql``, platform = false) => {
  const query = sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' ${extra}
 WHERE allocation_id=${allocation}`;
  return platform
    ? asPlatform("settle multiple matches", () => query.execute(runtime))
    : scoped(query);
};
const failures = (allocation: string, n: number) =>
  scoped(
    sql`UPDATE capybara.device_create_intents SET reconcile_failures=${n},claim_until=NULL WHERE allocation_id=${allocation}`,
  );

it("rejects preloaded failures", async () => {
  await expect(pending(20)).rejects.toThrow(/Invalid device reservation/);
});
it("charges at most one failure to a live claim and refuses a jump to abandonment", async () => {
  const { allocation } = await pending();
  await claim(allocation);
  await expect(abandon(allocation, sql`,reconcile_failures=20,claim_until=NULL`)).rejects.toThrow(
    /Cannot rewrite/,
  );
  await expect(failures(allocation, 2)).rejects.toThrow();
  await failures(allocation, 1);
  await expect(failures(allocation, 2)).rejects.toThrow();
  await expect(
    scoped(
      sql`UPDATE capybara.device_create_intents SET claim_until=now()+interval '1 minute' WHERE allocation_id=${allocation}`,
    ),
  ).rejects.toThrow();
});
it("abandons only at the failure cap under the live twentieth claim", async () => {
  const { allocation } = await pending();
  await expect(failures(allocation, 1)).rejects.toThrow();
  for (let i = 1; i < 20; i++) {
    await claim(allocation);
    await failures(allocation, i);
  }
  await expect(abandon(allocation)).rejects.toThrow(/terminal erasure authority/);
  await claim(allocation, "now()-interval '1 second'");
  await expect(abandon(allocation, sql`,reconcile_failures=20,claim_until=NULL`)).rejects.toThrow();
  await claim(allocation);
  await expect(abandon(allocation)).rejects.toThrow(/terminal erasure authority/);
  await expect(abandon(allocation, sql`,claim_generation=claim_generation+1`)).rejects.toThrow(
    /terminal erasure authority/,
  );
  await abandon(allocation, sql`,reconcile_failures=20,claim_until=NULL`);
});

it("abandons under the live claim at the time cap", async () => {
  const { allocation } = await pending();
  await claim(allocation);
  await expect(abandon(allocation)).rejects.toThrow(/terminal erasure authority/);
  // created_at is immutable on the intent; age it on both rows together through the owner pool
  await sql`ALTER TABLE capybara.device_create_intents DISABLE TRIGGER guard_device_create_intent`.execute(
    pool,
  );
  await sql`UPDATE capybara.device_create_intents SET created_at=now()-interval '169 hours' WHERE allocation_id=${allocation}`.execute(
    pool,
  );
  await sql`ALTER TABLE capybara.device_create_intents ENABLE TRIGGER guard_device_create_intent`.execute(
    pool,
  );
  await abandon(allocation);
});

it("abandons under the live claim after a create_multiple record, and only that reason", async () => {
  const { allocation, row } = await pending();
  await claim(allocation);
  const record = (reason: "create_multiple" | "create_unresolved") =>
    asPlatform("test orphan", () =>
      h.txHost.run(() =>
        recordOrphan(h.db.db, reason, {
          provider: row.provider,
          deployment_id: row.deployment_id,
          engine_id: row.engine_id,
          allocation_id: row.allocation_id,
          instance_generation: row.instance_generation,
          resource_role: row.resource_role,
          created_at: row.created_at,
        } as never),
      ),
    );
  await record("create_unresolved");
  await expect(abandon(allocation)).rejects.toThrow(/terminal erasure authority/);
  const other = await pending();
  await claim(other.allocation);
  await asPlatform("test orphan", () =>
    h.txHost.run(() =>
      recordOrphan(h.db.db, "create_multiple", {
        provider: other.row.provider,
        deployment_id: other.row.deployment_id,
        engine_id: other.row.engine_id,
        allocation_id: other.row.allocation_id,
        instance_generation: other.row.instance_generation,
        resource_role: other.row.resource_role,
        created_at: other.row.created_at,
      } as never),
    ),
  );
  await expect(abandon(other.allocation)).rejects.toThrow(/terminal erasure authority/);
  await abandon(other.allocation, sql``, true);
});

it("never lowers the failure counter", async () => {
  const { allocation } = await pending();
  await claim(allocation);
  await failures(allocation, 1);
  await expect(failures(allocation, 0)).rejects.toThrow(/Cannot rewrite device request/);
  await expect(failures(allocation, -1)).rejects.toThrow();
});
