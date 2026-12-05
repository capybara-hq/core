import { createDb, extensionLoginName, KernelConfigSchema, kernelDb } from "@capybara-hq/kernel";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  TEST_MASTER_KEY,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runCliInProcess } from "./support/cli.js";

/**
 * `capybara extensions db-login rotate <name>` (split database mode): rotation step 1 seals a new
 * pending password and owes the worker's reconcile; it prints no password and refuses while a
 * pending password exists. `capybara extensions db-login reconcile`: init's pass over every active
 * login, whose exit code says whether all are ready.
 */

const NAME = "fake-lifecycle";
const OTHER = "fake-push";

let pg: TestContainer;
let redis: TestContainer;
let env: NodeJS.ProcessEnv;
let provisionerUrl: string;
let admin: ReturnType<typeof createDb>;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await registerTestExtensionNames([NAME, OTHER]);
  const db = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
    undefined,
    { masterKey: TEST_MASTER_KEY },
  );
  provisionerUrl = db.provisionerUrl ?? "";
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
  await Promise.all([pg?.stop(), redis?.stop()]);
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

it("reconciles every active login at init, fails only for a required bootstrap extension and prints no password", async () => {
  const reconcileEnv = {
    ...env,
    CAPYBARA_DB__PROVISIONER_URL: provisionerUrl,
    CAPYBARA_REDIS__URL: redis.url,
  };
  const ready = await runCliInProcess(["extensions", "db-login", "reconcile"], reconcileEnv);
  expect(ready.code, ready.stderr).toBe(0);
  expect(ready.stdout).toContain(`${NAME}: ready`);
  expect(ready.stdout).toContain(`${OTHER}: ready`);
  expect(ready.stdout).toMatch(/Every active extension login is ready \(\d+\)/);
  // the rotation sealed by the first case is applied and promoted
  expect(await row()).toMatchObject({ password_revision: 2, pending_revision: null });
  const sealed = await kernelDb(admin)
    .selectFrom("extension_db_logins")
    .select("password_sealed")
    .where("name", "=", NAME)
    .executeTakeFirstOrThrow();
  expect(ready.stdout).not.toContain(Buffer.from(sealed.password_sealed ?? []).toString("base64"));

  // a login another hand changed fails alone and the others are still reconciled. An optional
  // extension only warns (exit 0, it stays off); a required bootstrap extension fails init.
  const database = new URL(pg.url).pathname.slice(1);
  const login = extensionLoginName(database, NAME);
  const marker = await sql<{ comment: string }>`
    select shobj_description(oid, 'pg_authid') as comment from pg_roles where rolname = ${login}`
    .execute(admin)
    .then((r) => r.rows[0]?.comment ?? "");
  await sql`comment on role ${sql.id(login)} is 'not ours'`.execute(admin);
  try {
    const optional = await runCliInProcess(["extensions", "db-login", "reconcile"], reconcileEnv);
    expect(optional.code, optional.stderr).toBe(0);
    expect(optional.stdout).toContain(`${NAME}: failed: role_marker`);
    expect(optional.stdout).toContain(`${OTHER}: ready`);
    expect(optional.stderr).toContain(
      `capybara: warning: the database login of extension ${NAME} is not ready (failed: role_marker); it stays off`,
    );

    // the same failure on a required bootstrap install
    const digest = "c".repeat(64);
    await kernelDb(admin)
      .insertInto("extension_packages")
      .values({
        sha256: digest,
        name: NAME,
        package_name: `@test/${NAME}`,
        version: "1.0.0",
        size: 1,
        section: JSON.stringify({}),
        blob_store: "pg",
        source: "file",
        source_ref: "fixture",
      })
      .execute();
    await kernelDb(admin)
      .insertInto("extension_installs")
      .values({
        name: NAME,
        sha256: digest,
        version: "1.0.0",
        source: "bootstrap",
        desired_state: "enabled",
        required: true,
      })
      .execute();
    try {
      const required = await runCliInProcess(["extensions", "db-login", "reconcile"], reconcileEnv);
      expect(required.code).toBe(1);
      expect(required.stdout).toContain(
        `${NAME}: failed: role_marker (required bootstrap extension)`,
      );
      expect(required.stdout).toContain(`${OTHER}: ready`);
      expect(required.stderr).toContain(
        `the database login of required bootstrap extension ${NAME} (failed: role_marker) is not ready`,
      );
    } finally {
      await kernelDb(admin).deleteFrom("extension_installs").where("name", "=", NAME).execute();
      await kernelDb(admin).deleteFrom("extension_packages").where("sha256", "=", digest).execute();
    }
  } finally {
    await sql`comment on role ${sql.id(login)} is ${sql.lit(marker)}`.execute(admin);
  }
  const recovered = await runCliInProcess(["extensions", "db-login", "reconcile"], reconcileEnv);
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(recovered.stdout).toMatch(/Every active extension login is ready \(\d+\)/);

  // init in split mode needs the provisioner URL
  const missing = await runCliInProcess(["extensions", "db-login", "reconcile"], {
    ...env,
    CAPYBARA_REDIS__URL: redis.url,
  });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("db.provisionerUrl is required for init in split mode");
});

it("reconciles nothing in single mode", async () => {
  const single = await startTestPostgres();
  try {
    const result = await runCliInProcess(["extensions", "db-login", "reconcile"], {
      ...env,
      CAPYBARA_DB__URL: single.url,
      CAPYBARA_DB__MODE: "single",
      CAPYBARA_DB__RLS: "off",
      CAPYBARA_REDIS__URL: redis.url,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Single database mode: there are no extension logins to reconcile.",
    );
  } finally {
    await single.stop();
  }
});
