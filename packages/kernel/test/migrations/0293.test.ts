import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>, dir: string;
const files = readdirSync(KERNEL_MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
/** Copies the migrations before `number` (or all) into the scratch directory. */
function stage(before?: string) {
  for (const f of files)
    if (before === undefined || f < before) cpSync(join(KERNEL_MIGRATIONS_DIR, f), join(dir, f));
}

beforeAll(async () => {
  pg = await startTestPostgres();
  dir = mkdtempSync(join(tmpdir(), "capybara-0293-"));
  stage("0293");
  await migrate(pg.url, { schema: "capybara", dir });
  db = createDb(pg.url, 2);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One')`.execute(db);
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("backfills credential_origin by provider and route, and drops the pin of a retired allocation whose version is gone", async () => {
  const dockerEngine = randomUUID();
  const e2bEngine = randomUUID();
  const orgEngine = randomUUID();
  const deployment = randomUUID();
  const platformRoute = randomUUID();
  const orgRoute = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes
 (route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin) VALUES
 (${platformRoute},'device-docker',${dockerEngine},${deployment},${Buffer.alloc(32, 1)},'platform'),
 (${orgRoute},'device-docker',${orgEngine},${deployment},${Buffer.alloc(32, 2)},'org')`.execute(db);
  const kept = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_credentials(version_id,route_version,master_key_id,ciphertext)
 VALUES (${kept},${platformRoute},'test-master',${Buffer.from([1])})`.execute(db);
  const alloc = (engine: string, provider: string, ref: string | null, state: string) => {
    const id = randomUUID();
    return sql`INSERT INTO capybara.device_provider_allocations
 (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,cleanup_credential_ref,state)
 VALUES ('one',${id},${randomUUID()},${provider},${deployment},${engine},repeat('a',64),'instance',gen_random_uuid(),1,${ref},${state})`
      .execute(db)
      .then(() => id);
  };
  const keyless = await alloc(dockerEngine, "device-docker", null, "reserved");
  const platform = await alloc(dockerEngine, "device-docker", kept, "reserved");
  const releasedDocker = await alloc(dockerEngine, "device-docker", randomUUID(), "retired");
  const releasedE2b = await alloc(e2bEngine, "device-e2b", randomUUID(), "retired");
  const org = await alloc(orgEngine, "device-docker", randomUUID(), "reserved");

  stage();
  await migrate(pg.url, { schema: "capybara", dir });

  const rows = await sql<{
    allocation_id: string;
    credential_origin: string;
    cleanup_credential_ref: string | null;
    platform_credential_ref: string | null;
  }>`SELECT allocation_id,credential_origin,cleanup_credential_ref,platform_credential_ref
 FROM capybara.device_provider_allocations`.execute(db);
  const by = new Map(rows.rows.map((r) => [r.allocation_id, r]));
  expect(by.get(keyless)).toMatchObject({
    credential_origin: "keyless",
    cleanup_credential_ref: null,
  });
  expect(by.get(platform)).toMatchObject({
    credential_origin: "platform",
    platform_credential_ref: kept,
  });
  for (const id of [releasedDocker, releasedE2b])
    expect(by.get(id)).toMatchObject({
      credential_origin: "platform",
      cleanup_credential_ref: null,
      platform_credential_ref: null,
    });
  expect(by.get(org)).toMatchObject({ credential_origin: "org", platform_credential_ref: null });
});
