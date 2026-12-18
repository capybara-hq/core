import { createDb, createLogger, KernelConfigSchema } from "@capybara-hq/kernel";
import {
  prepareRlsTestDb,
  startTestPostgres,
  type TestContainer,
  testDbRolesEnv,
  testMigrationUrl,
} from "@capybara-hq/testing";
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
  it("refuses PostgreSQL older than 16 before running any migration", async () => {
    const pg = await freshPg();
    const { log, lines } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 150_008, text: "15.8" }));
    const code = await runMigrate(log, testEnv(pg.url), { serverVersion });
    expect(code).toBe(1);
    expect(serverVersion).toHaveBeenCalledOnce();
    expect(lines.join("\n")).toContain(
      "Split database roles need PostgreSQL 16 or newer (server is 15.8); upgrade PostgreSQL",
    );
    expect(await kernelSchemaExists(pg.url)).toBe(false);
  }, 120_000);

  it("refuses to run without the provisioner URL before running any migration", async () => {
    const pg = await freshPg();
    const { log, lines } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 170_002, text: "17.2" }));
    const code = await runMigrate(log, testEnv(pg.url), { serverVersion });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain(
      "db.provisionerUrl is required for init: init reconciles the extension logins",
    );
    expect(await kernelSchemaExists(pg.url)).toBe(false);
  });

  it("checks the version and migrates through the owner URL when a runtime URL is configured", async () => {
    const pg = await freshPg();
    const db = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
    );
    const owner = await testMigrationUrl(pg.url);
    const { log } = captureLog();
    const serverVersion = vi.fn(async () => ({ num: 160_000, text: "16.0" }));
    const result = await runMigrate(
      log,
      {
        ...testEnv(db.url),
        ...testDbRolesEnv(db.url),
        CAPYBARA_DB__MIGRATION_URL: owner,
      },
      { serverVersion },
    );
    expect(result).toBe(0);
    expect(serverVersion).toHaveBeenCalledWith(owner, 5_000);
    expect(await kernelSchemaExists(pg.url)).toBe(true);
  }, 120_000);

  it("reads the real server version", async () => {
    const pg = await freshPg();
    const v = await queryServerVersion(pg.url, 5000);
    expect(v.num).toBeGreaterThanOrEqual(160_000);
    expect(v.text).toMatch(/^\d+/);
  }, 120_000);
});
