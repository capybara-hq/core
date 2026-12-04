import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, createLogger, KERNEL_MIGRATIONS_DIR, migrate } from "@capybara-hq/kernel";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryServerVersion, runMigrate } from "../src/commands/migrate.js";

// Every test gets its own fresh database, so none depends on what another one migrated.
const started: TestContainer[] = [];
async function freshPg(): Promise<TestContainer> {
  const pg = await startTestPostgres();
  started.push(pg);
  return pg;
}
afterEach(async () => {
  await Promise.all(started.splice(0).map((pg) => pg.stop()));
});

function testEnv(dbUrl: string): NodeJS.ProcessEnv {
  return {
    CAPYBARA_DB__URL: dbUrl,
    CAPYBARA_REDIS__URL: "redis://127.0.0.1:1",
    CAPYBARA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
}

function captureLog() {
  const lines: string[] = [];
  const log = createLogger("info", { write: (line) => lines.push(line) });
  return { log, lines };
}

/** Whether the kernel schema exists in the database. */
async function kernelSchemaExists(url: string): Promise<boolean> {
  const db = createDb(url, 1);
  try {
    const row = await db
      .selectNoFrom((eb) => eb.fn<string | null>("to_regnamespace", [eb.val("capybara")]).as("ns"))
      .executeTakeFirstOrThrow();
    return row.ns !== null;
  } finally {
    await db.destroy();
  }
}

describe("capybara migrate: PostgreSQL version check", () => {
  it("refuses PostgreSQL older than 15 before running any migration", async () => {
    const pg = await freshPg();
    const { log, lines } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 140_013, text: "14.13" }));
    const code = await runMigrate(log, testEnv(pg.url), { serverVersion });
    expect(code).toBe(1);
    expect(serverVersion).toHaveBeenCalledOnce();
    expect(lines.join("\n")).toContain("PostgreSQL 15 or newer is required (found 14.13)");
    expect(await kernelSchemaExists(pg.url)).toBe(false);
  }, 120_000);

  it("refuses split database roles on PostgreSQL older than 16 before running any migration", async () => {
    const pg = await freshPg();
    const { log, lines } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 150_008, text: "15.8" }));
    const code = await runMigrate(
      log,
      {
        ...testEnv(pg.url),
        CAPYBARA_DB__MODE: "split",
        CAPYBARA_DB__EXTENSIONS_URL: "postgres://capybara_extensions@127.0.0.1:1/unused",
        CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR: "/nonexistent",
      },
      { serverVersion },
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain(
      "Split database roles need PostgreSQL 16 or newer (server is 15.8); upgrade PostgreSQL or unset db.provisionerUrl to run with one login",
    );
    expect(await kernelSchemaExists(pg.url)).toBe(false);
  }, 120_000);

  it("migrates on PostgreSQL 15 or newer", async () => {
    const pg = await freshPg();
    const { log } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 150_000, text: "15.0" }));
    expect(await kernelSchemaExists(pg.url)).toBe(false);
    const code = await runMigrate(log, testEnv(pg.url), { serverVersion });
    expect(code).toBe(0);
    expect(await kernelSchemaExists(pg.url)).toBe(true);
  }, 120_000);

  it("uses the owner URL for the version check and migration when a runtime URL is configured", async () => {
    const owner = await freshPg();
    const runtime = await freshPg();
    const { log } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 150_000, text: "15.0" }));
    const result = await runMigrate(
      log,
      {
        ...testEnv(runtime.url),
        CAPYBARA_DB__MIGRATION_URL: owner.url,
      },
      { serverVersion },
    );
    expect(result).toBe(0);
    expect(serverVersion).toHaveBeenCalledWith(owner.url, 5_000);
    expect(await kernelSchemaExists(owner.url)).toBe(true);
    expect(await kernelSchemaExists(runtime.url)).toBe(false);
  });

  it("reads the real server version", async () => {
    const pg = await freshPg();
    const v = await queryServerVersion(pg.url, 5000);
    expect(v.num).toBeGreaterThanOrEqual(150_000);
    expect(v.text).toMatch(/^\d+/);
  }, 120_000);
});

it("stops a populated pre-0215 upgrade before applying migrations and accepts backfilled events", async () => {
  const pg = await freshPg();
  const db = createDb(pg.url, 1);
  const earlier = mkdtempSync(join(tmpdir(), "capybara-event-org-upgrade-"));
  try {
    const files = readdirSync(KERNEL_MIGRATIONS_DIR).filter((name) => name.endsWith(".sql"));
    const copyBefore = (until: string) => {
      for (const name of files.filter((name) => name < until)) {
        copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(earlier, name));
      }
    };
    copyBefore("0215");
    await migrate(pg.url, { schema: "capybara", dir: earlier });
    const schema = db.withSchema("capybara");
    await schema.insertInto("accounts").values({ id: "owner", display_name: "Owner" }).execute();
    await schema.insertInto("orgs").values({ id: "org", slug: "org", name: "Org" }).execute();
    await schema
      .insertInto("agents")
      .values({
        id: "agent",
        org_id: "org",
        owner_account_id: "owner",
        visibility: "org",
        current_version: 1,
      })
      .execute();
    await schema
      .insertInto("conversations")
      .values({
        id: "conv",
        org_id: "org",
        agent_id: "agent",
        account_id: "owner",
        last_seq: 1,
      })
      .execute();
    await schema
      .insertInto("conversation_events")
      .values({
        conversation_id: "conv",
        seq: 1,
        type: "user_message",
        payload: "{}",
      })
      .execute();

    const journal = () => schema.selectFrom("_migrations").select("name").orderBy("name").execute();
    const before = await journal();
    const { log, lines } = captureLog();
    expect(await runMigrate(log, testEnv(pg.url))).toBe(1);
    expect(lines.join("\n")).toContain("0.1.0-rc.159");
    expect(lines.join("\n")).toContain("EventOrgBackfillJob");
    expect(await journal()).toEqual(before);

    copyBefore("0219");
    await migrate(pg.url, { schema: "capybara", dir: earlier });
    lines.length = 0;
    expect(await runMigrate(log, testEnv(pg.url))).toBe(1);
    expect(lines.join("\n")).toContain("0.1.0-rc.159");

    await schema
      .updateTable("conversation_events")
      .set({ org_id: "org" })
      .where("conversation_id", "=", "conv")
      .execute();
    expect(await runMigrate(log, testEnv(pg.url))).toBe(0);
    expect(await runMigrate(log, testEnv(pg.url))).toBe(0);
  } finally {
    await db.destroy();
    rmSync(earlier, { recursive: true, force: true });
  }
});
