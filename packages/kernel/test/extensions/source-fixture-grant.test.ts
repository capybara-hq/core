import { fileURLToPath, pathToFileURL } from "node:url";
import { credentialPlacementKey } from "@capybara-hq/plugin-sdk";
import {
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  testKernelConfig,
} from "@capybara-hq/testing";
import { expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { declaredRevisionFacts } from "../../src/extensions/host.js";
import { computePermissionSet } from "../../src/extensions/permission-set.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import {
  matchesSourceGrant,
  pinSourceFixture,
  sourceGrantPin,
} from "../../src/extensions/source-fixture-grant.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { KERNEL_FIXTURE_TRUST, KERNEL_SOURCE_FIXTURE_GRANT } from "../../src/lifecycle/tokens.js";
import fixture, { placement } from "../fixtures/extensions/sensitive-directory.js";

const entry = fileURLToPath(
  new URL("../fixtures/extensions/sensitive-directory.ts", import.meta.url),
);
const expectedKeys = [credentialPlacementKey(placement)];
it("serves a source directory only under an explicit fixture grant", async () => {
  const [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  try {
    await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    const config = testKernelConfig(
      { pg: pg.url, redis: redis.url },
      {
        extensions: [
          entry,
          fileURLToPath(new URL("../fixtures/extensions/unpinned-directory.ts", import.meta.url)),
        ],
        roles: ["api"],
        extensionConfig: {
          [fixture.name]: { token: "fixture-only" },
          "unpinned-directory": { token: "fixture-only" },
        },
      },
    );
    const k = await startTestKernel(config, {
      sourceFixtureGrant: { entry, plugin: fixture.name, version: fixture.version, expectedKeys },
    });
    try {
      expect(k.app.get(ExtensionRegistry).current(fixture.name)).toBeDefined();
      expect(k.app.get(ExtensionRegistry).current("unpinned-directory")).toBeUndefined();
      const audit = await asPlatform("check the source fixture audit", () =>
        // org-filter: deployment-wide fixture revision grant
        k.app
          .get(KernelDb)
          .db.selectFrom("audit_events")
          .select(["actor_account_id", "detail"])
          .where("target", "=", fixture.name)
          .where("action", "=", "extension.revision_granted")
          .where("org_id", "is", null)
          .executeTakeFirstOrThrow(),
      );
      expect(audit).toMatchObject({
        actor_account_id: null,
        detail: {
          source: "auto",
          authority: "auto",
          actor: "auto",
          fixtureGrant: true,
          expectedKeys,
        },
      });
    } finally {
      await k.close();
    }
  } finally {
    await Promise.all([pg.stop(), redis.stop()]);
  }
});

const url = pathToFileURL(entry).href;
const pin = {
  entryUrl: url,
  setup: fixture.setup,
  plugin: fixture.name,
  version: fixture.version,
  expectedKeys,
};
const options = { [KERNEL_FIXTURE_TRUST]: true, [KERNEL_SOURCE_FIXTURE_GRANT]: pin } as const;
const source = { manifest: fixture, url };
it("keeps an explicit grant local to the exact source load, even against the same database", async () => {
  const granted = pinSourceFixture(options, source, "config");
  expect(sourceGrantPin(granted)).toBe(pin);
  expect(sourceGrantPin(fixture)).toBeUndefined();
  const set = await computePermissionSet(fixture, import.meta.dirname);
  const digest = (m: typeof fixture) => declaredRevisionFacts(m, set, undefined).revision.sha512;
  expect(digest(granted)).not.toBe(digest(fixture));
  for (const other of [
    { [KERNEL_FIXTURE_TRUST]: true as const },
    { [KERNEL_SOURCE_FIXTURE_GRANT]: pin },
    JSON.parse(JSON.stringify(options)),
  ]) {
    expect(pinSourceFixture(other, source, "config")).toBe(fixture);
  }
  for (const change of [
    { version: "0.0.0" },
    { plugin: "different" },
    { entryUrl: `${url}.other` },
    { setup: () => {} },
  ]) {
    expect(
      pinSourceFixture(
        { ...options, [KERNEL_SOURCE_FIXTURE_GRANT]: { ...pin, ...change } },
        source,
        "config",
      ),
    ).toBe(fixture);
  }
});
it("refuses catalog and bootstrap installs and isolated config revisions with identical pins", () => {
  expect(pinSourceFixture(options, source, "install")).toBe(fixture);
  expect(pinSourceFixture(options, { ...source, isolated: {} }, "config")).toBe(fixture);
});
it("checks every sensitive permission against the exact explicit list", () => {
  expect(matchesSourceGrant(options, pin, expectedKeys)).toBe(true);
  expect(matchesSourceGrant(options, { ...pin }, expectedKeys)).toBe(false);
  for (const keys of [
    [],
    ["other"],
    [...expectedKeys, "extra"],
    [...expectedKeys, ...expectedKeys],
  ]) {
    expect(matchesSourceGrant(options, pin, keys)).toBe(false);
    const changed = { ...pin, expectedKeys: keys };
    expect(
      matchesSourceGrant(
        { ...options, [KERNEL_SOURCE_FIXTURE_GRANT]: changed },
        changed,
        expectedKeys,
      ),
    ).toBe(false);
  }
});
