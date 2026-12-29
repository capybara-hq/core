import { sql } from "kysely";
import { beforeAll, expect, it } from "vitest";
import {
  commit,
  consume,
  db,
  issue,
  observe,
  restartFixture,
  update,
  verify,
} from "./restart-fixture.js";

restartFixture("0320");

// Seed the source before the per-test cursor exists. Exercise the source triggers
// and the final decision guard together, without writing the generation directly.
beforeAll(async () => {
  await sql`INSERT INTO capybara.device_service_placements
    (org_id, device_id, account_id, machine_id, epoch, extension, service, digest,
     placement_id, generation, status, spec)
    SELECT org_id, device_id, account_id, id, 'epoch', 'local-agents', 'agents',
           'sha256:' || repeat('b',64), 'placement', 1, 'sealed', '{}'::jsonb
    FROM capybara.device_machines WHERE org_id='one' AND device_id='dev'`.execute(db);
});

async function confirmProof() {
  await observe();
  await issue();
  await consume();
  await verify("confirm", 3);
}

const changes = {
  "placement seal": sql`
    UPDATE capybara.device_service_placements SET status='ready' WHERE placement_id='placement';
    UPDATE capybara.device_service_placements SET status='sealed' WHERE placement_id='placement'`,
  "enrollment revocation": sql`
    UPDATE capybara.device_machines SET revoked_at=now() WHERE org_id='one' AND device_id='dev';
    UPDATE capybara.device_machines SET revoked_at=NULL WHERE org_id='one' AND device_id='dev'`,
};

for (const [source, mutation] of Object.entries(changes)) {
  it(`refuses to commit after a transient change to the ${source} following proof`, async () => {
    await confirmProof();
    await mutation.execute(db);
    await expect(commit()).rejects.toMatchObject({
      code: "23514",
      message: "stale restart authority",
    });
    await update().set({ phase: "abandoned" }).execute();
  });
}

it("allows the same proof after a rolled back change and routine last-seen traffic", async () => {
  await confirmProof();
  const rollback = new Error("rollback");
  await expect(
    db.transaction().execute(async (trx) => {
      for (const mutation of Object.values(changes)) await mutation.execute(trx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  await sql`UPDATE capybara.device_machines SET last_seen_at=clock_timestamp()
      WHERE org_id='one' AND device_id='dev'`.execute(db);
  await commit();
});
