import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedAcknowledgedTask } from "../helpers/background-reservation.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

const FILE = "0207_confirm_device_instance_destruction.sql";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-revoke-migration-"));
  for (const file of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < FILE) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(earlier, file));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: earlier });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (earlier) rmSync(earlier, { recursive: true, force: true });
});

it("queues only existing owed stops and leaves previous destruction evidence unconfirmed", async () => {
  const seed = await seedConversation(db);
  for (const [id, operationId] of [
    ["bt_aaaaaa", "owed"],
    ["bt_bbbbbb", "unrequested"],
    ["bt_cccccc", "other-org"],
  ] as const) {
    const deviceId = randomUUID();
    await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
      VALUES (${deviceId}, ${seed.orgId}, 'personal', ${seed.accountId}, 'device-fake')`.execute(
      db,
    );
    await seedAcknowledgedTask(db, {
      ...seed,
      id,
      operationId,
      deviceId,
      triggerAccountId: seed.accountId,
    });
  }
  await sql`UPDATE capybara.background_tasks SET launch_state = 'cancel-pending'
    WHERE operation_id IN ('owed', 'other-org')`.execute(db);
  await sql`INSERT INTO capybara.sandbox_operation_intents (
    operation_id, org_id, account_id, device_id, ordinal, method, input_hash, admission_hash,
    input, scope, epochs, provider, provider_version, instance_generation, deadline, retain_until,
    state, execution_id, execution_ref
  )
  SELECT operation_id, CASE WHEN operation_id = 'other-org' THEN 'other' ELSE org_id END,
    trigger_account_id, device_id, 0, 'backgroundStart', 'input', 'admission',
    '{}', '{}', '{}', instance_provider, instance_provider_version, instance_generation,
    deadline_at, retain_until, 'background-running', run_execution_id, execution_ref
  FROM capybara.background_tasks WHERE org_id = ${seed.orgId}`.execute(db);
  await sql`INSERT INTO capybara.device_instance_destructions
    (device_id, provider, instance_generation) VALUES ('device', 'device-fake', '42')`.execute(db);

  copyFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), join(earlier, FILE));
  await migrate(pg.url, { schema: "capybara", dir: earlier });
  const text = readFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), "utf8");
  await sql.raw(`SET search_path TO capybara; ${text}`).execute(db);

  const jobs = await sql`SELECT job_id, queue, data, org_id FROM capybara.outbox
    WHERE job_name = 'sandbox-operation-revoke'`.execute(db);
  expect(jobs.rows).toEqual([
    {
      job_id: "sandbox-operation-revoke-owed-stop",
      queue: "cap-kernel-maintenance",
      data: { operationId: "owed", orgId: seed.orgId, attempt: 0 },
      org_id: seed.orgId,
    },
  ]);
  const evidence = await sql`SELECT confirmed FROM capybara.device_instance_destructions
    WHERE device_id = 'device'`.execute(db);
  expect(evidence.rows).toEqual([{ confirmed: false }]);
});
