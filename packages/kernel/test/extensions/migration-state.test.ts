import { isDeepStrictEqual } from "node:util";
import {
  createFreshDatabase,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startPostgresContainer,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { migrationState } from "../helpers/reviewed-migrations.js";

const plugin = "archive-host";
const schema = "plugin_archive_host";
const config = (url: string) => KernelConfigSchema.shape.db.parse({ url, rls: "enforce" });
const login = (url: string) => extensionLoginName(new URL(url).pathname.slice(1), plugin);
type Snapshot = Awaited<ReturnType<typeof migrationState>>;

function entry(kind: string, name: string) {
  return (row: unknown) =>
    typeof row === "object" &&
    row !== null &&
    "kind" in row &&
    row.kind === kind &&
    "name" in row &&
    row.name === name;
}

let shared: TestContainer;
let isolated: TestContainer;
let redis: TestContainer;

beforeAll(async () => {
  // Late registration would provision every active fixture database, including the controls.
  await registerTestExtensionNames([plugin]);
  shared = await startPostgresContainer();
  isolated = await startPostgresContainer();
  redis = await startTestRedis();
  for (const server of [shared, isolated]) {
    await prepareRlsTestDb(config(server.url), undefined, { redisUrl: redis.url });
  }
});

afterAll(async () => {
  await Promise.all([shared?.stop(), isolated?.stop(), redis?.stop()]);
});

it("sees a sibling database login only on its own cluster and still detects target DDL", async () => {
  const sibling = await createFreshDatabase(shared.url);
  onTestFinished(() => sibling.drop());
  const a = kernelDb(createDb(shared.url, 1));
  onTestFinished(() => a.destroy());
  const control = kernelDb(createDb(isolated.url, 1));
  onTestFinished(() => control.destroy());

  const bRole = entry("role", login(sibling.url));
  let before!: Snapshot;
  let baseline!: Snapshot;
  await prepareRlsTestDb(
    config(sibling.url),
    async () => {
      // B has committed its cluster bootstrap. Its worker cannot provision until we return.
      before = await migrationState(a, schema);
      baseline = await migrationState(control, schema);
      expect(before.metadata.some(entry("role", login(shared.url)))).toBe(true);
      expect(baseline.metadata.some(entry("role", login(isolated.url)))).toBe(true);
      expect(before.metadata.some(bRole)).toBe(false);
      expect(baseline.metadata.some(bRole)).toBe(false);
    },
    { redisUrl: redis.url },
  );

  const after = await migrationState(a, schema);
  expect(isDeepStrictEqual(after, before)).toBe(false);
  // Account for exactly one insertion at its sorted position, including every original stamp.
  const index = after.metadata.findIndex(bRole);
  expect(index).toBeGreaterThanOrEqual(0);
  const expected = structuredClone(before);
  expected.metadata.splice(index, 0, after.metadata[index]);
  expect(isDeepStrictEqual(after, expected)).toBe(true);

  expect(await migrationState(control, schema)).toEqual(baseline);
  const probe = entry("relation", "snapshot_probe");
  expect(baseline.metadata.some(probe)).toBe(false);
  await sql`CREATE TABLE plugin_archive_host.snapshot_probe (id integer)`.execute(control);
  const changed = await migrationState(control, schema);
  expect(changed.metadata.some(probe)).toBe(true);
  expect(changed).not.toEqual(baseline);
});
