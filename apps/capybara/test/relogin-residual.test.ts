import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createDb, KERNEL_MIGRATIONS_DIR, KERNEL_SCHEMA, migrate } from "@capybara-hq/kernel";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanEnv, runCliInProcess } from "./support/cli.js";

const sha = () => createHash("sha256").update(randomUUID()).digest("hex");
let pg: TestContainer;
let raw: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: KERNEL_SCHEMA, dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 2);
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('cli-org', 'cli-org', 'Cli')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.device_relogin
    (candidate_hash, code_hash, org_id, device_id, predecessor_id, outcome)
    VALUES (${sha()}, ${sha()}, 'cli-org', 'cli-gone', ${randomUUID()}, 'cancelled')`.execute(raw);
}, 120_000);
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});

const env = (): NodeJS.ProcessEnv => ({
  ...cleanEnv(),
  CAPYBARA_DB__URL: pg.url,
  CAPYBARA_REDIS__URL: "redis://127.0.0.1:1",
  CAPYBARA_MASTER_KEY: randomBytes(32).toString("base64"),
});
const count = async () =>
  Number(
    (await sql<{ n: string }>`SELECT count(*) AS n FROM capybara.device_relogin`.execute(raw))
      .rows[0]?.n,
  );

describe("capybara relogin residual", () => {
  it("lists in a dry run and changes nothing", async () => {
    const r = await runCliInProcess(["relogin", "residual"], env());
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("cli-org\tcli-gone\tcancelled");
    expect(r.stdout).toContain("1 unattributable");
    expect(await count()).toBe(1);
  }, 60_000);

  it("erases with --apply and a reason, and audits it", async () => {
    const r = await runCliInProcess(
      ["relogin", "residual", "--apply", "--reason", "gate 1C"],
      env(),
    );
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("erased 1 unattributable");
    expect(await count()).toBe(0);
    const { rows } = await sql<{ detail: { reason: string } }>`SELECT detail FROM
      capybara.audit_events WHERE action = 'device.relogin_residual_erased'`.execute(raw);
    expect(rows.map((x) => x.detail.reason)).toEqual(["gate 1C"]);
  }, 60_000);
});
