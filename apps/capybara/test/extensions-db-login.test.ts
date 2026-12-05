import { createDb, KernelConfigSchema, kernelDb } from "@capybara-hq/kernel";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  TEST_MASTER_KEY,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runCliInProcess } from "./support/cli.js";

/**
 * `capybara extensions db-login rotate <name>` (split database mode): rotation step 1 seals a new
 * pending password and owes the worker's reconcile; it prints no password and refuses while a
 * pending password exists.
 */

const NAME = "fake-lifecycle";

let pg: TestContainer;
let env: NodeJS.ProcessEnv;
let admin: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await registerTestExtensionNames([NAME]);
  const db = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
    undefined,
    { masterKey: TEST_MASTER_KEY },
  );
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("CAPYBARA_")) clean[k] = v;
  env = {
    ...clean,
    CAPYBARA_DB__URL: db.url,
    CAPYBARA_DB__MODE: "split",
    CAPYBARA_DB__RLS: "enforce",
    // the command writes PostgreSQL only; Redis is unreachable on purpose
    CAPYBARA_REDIS__URL: "redis://127.0.0.1:1",
    CAPYBARA_MASTER_KEY: TEST_MASTER_KEY,
    CAPYBARA_EXTENSIONS: "[]",
  };
  admin = createDb(pg.url, 1);
});

afterAll(async () => {
  await admin?.destroy();
  await pg?.stop();
});

const row = () =>
  kernelDb(admin)
    .selectFrom("extension_db_logins")
    .select(["password_revision", "pending_revision", "generation"])
    .where("name", "=", NAME)
    .executeTakeFirstOrThrow();

it("seals the next revision as pending, owes the reconcile and refuses a second rotation", async () => {
  const before = await row();
  const first = await runCliInProcess(["extensions", "db-login", "rotate", NAME], env);
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain(`Sealed revision 2 of the database login of ${NAME}`);
  expect(await row()).toEqual({
    password_revision: 1,
    pending_revision: 2,
    generation: before.generation + 1,
  });
  expect(
    await kernelDb(admin)
      .selectFrom("outbox")
      .select("job_id")
      .where("queue", "=", "cap-extension-db-reconcile")
      .execute(),
  ).toEqual([{ job_id: `extension-db-reconcile-${NAME}-${before.generation + 1}` }]);
  const second = await runCliInProcess(["extensions", "db-login", "rotate", NAME], env);
  expect(second.code).toBe(1);
  expect(second.stderr).toMatch(/already has a pending password \(revision 2\)/);
  const unknown = await runCliInProcess(["extensions", "db-login", "rotate", "no-such-ext"], env);
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toMatch(/no active database login/);
});
