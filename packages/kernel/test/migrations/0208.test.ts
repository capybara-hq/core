import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

const FILE = "0208_convert_stored_permission_settings.sql";
const closed = { default: "allowlist", ceiling: "allowlist", base: "none" };
const off = { outsideSandbox: "off", deviceNetwork: { ceiling: "allowlist" } };
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-permissions-migration-"));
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

async function apply() {
  const source = readFileSync(join(KERNEL_MIGRATIONS_DIR, FILE), "utf8");
  await db.transaction().execute(async (trx) => {
    await sql.raw(`SET LOCAL search_path TO capybara, public; ${source}`).execute(trx);
  });
}

it("converts each org setting, taking the narrower network and outside-sandbox choice", async () => {
  const cases = [
    ["auto-off", { autoMode: "off", other: true }, { ...off, other: true }],
    ["full-off", { fullAccess: "off", outsideSandbox: "allowed" }, off],
    ["both", { autoMode: "allowed", fullAccess: "off" }, off],
    ["allowed", { fullAccess: "allowed" }, { outsideSandbox: "allowed" }],
    ["current-off", { autoMode: "allowed", outsideSandbox: "off" }, { outsideSandbox: "off" }],
    ["malformed-permission", { autoMode: null }, off],
    [
      "old-list",
      { cloudNetwork: { mode: "allowlist", allowHosts: ["one.example"] } },
      { deviceNetwork: closed },
    ],
    [
      "old-open-list",
      { cloudNetwork: { mode: "open", allowHosts: ["one.example"] } },
      { deviceNetwork: closed },
    ],
    [
      "empty-list",
      { cloudNetwork: { mode: "allowlist", allowHosts: [] } },
      { deviceNetwork: closed },
    ],
    [
      "delta",
      { cloudNetwork: { mode: "allowlist", base: "none", extraHosts: ["one.example"] } },
      {
        deviceNetwork: { ceiling: "allowlist", base: "none", extraHosts: ["one.example"] },
      },
    ],
    ["old-open", { cloudNetwork: { mode: "open" } }, {}],
    [
      "invalid",
      { cloudNetwork: { mode: "allowlist", extraHosts: ["localhost"] } },
      { deviceNetwork: closed },
    ],
    [
      "invalid-current",
      {
        deviceNetwork: { extraHosts: ["localhost"] },
        cloudNetwork: { mode: "open" },
      },
      { deviceNetwork: closed },
    ],
    [
      "clash",
      {
        outsideSandbox: "off",
        fullAccess: "allowed",
        deviceNetwork: {
          default: "open",
          extraHosts: ["shared.example", "new.example"],
          excludedHosts: ["new-block.example"],
        },
        cloudNetwork: {
          mode: "allowlist",
          base: "none",
          extraHosts: ["shared.example", "old.example"],
          excludedHosts: ["old-block.example"],
        },
      },
      {
        outsideSandbox: "off",
        deviceNetwork: {
          default: "allowlist",
          ceiling: "allowlist",
          base: "none",
          extraHosts: ["shared.example"],
          excludedHosts: ["new-block.example", "old-block.example"],
        },
      },
    ],
    [
      "wildcard-disagreement",
      {
        deviceNetwork: { ceiling: "allowlist", base: "none", extraHosts: ["*.example.com"] },
        cloudNetwork: { mode: "allowlist", base: "none", extraHosts: ["api.example.com"] },
      },
      { deviceNetwork: { ceiling: "allowlist", base: "none" } },
    ],
    [
      "current-network",
      {
        deviceNetwork: { default: "allowlist", ceiling: "allowlist" },
        cloudNetwork: { mode: "open" },
      },
      { deviceNetwork: { default: "allowlist", ceiling: "allowlist" } },
    ],
    [
      "current-only",
      { outsideSandbox: "allowed", deviceNetwork: { default: "open" } },
      {
        outsideSandbox: "allowed",
        deviceNetwork: { default: "open" },
      },
    ],
  ] as const;
  for (const [id, input] of cases) {
    await sql`INSERT INTO capybara.orgs (id, slug, name, settings)
      VALUES (${id}, ${id}, ${id}, ${JSON.stringify(input)}::jsonb)`.execute(db);
  }
  await apply();
  await apply();
  const { rows } = await sql<{
    id: string;
    settings: unknown;
  }>`SELECT id, settings FROM capybara.orgs`.execute(db);
  for (const [id, , expected] of cases) {
    expect.soft(rows.find((row) => row.id === id)?.settings, id).toEqual(expected);
  }
});

it.each([
  [
    { devicesAutoMode: { mode: "off" } },
    { devicesOutsideSandbox: { permission: "off" }, devicesNetwork: { ceiling: "allowlist" } },
  ],
  [
    {
      devicesFullAccess: { permission: "off" },
      devicesAutoMode: { mode: "allowed" },
      devicesOutsideSandbox: { permission: "allowed" },
      devicesNetwork: { default: "open", ceiling: "open" },
    },
    {
      devicesOutsideSandbox: { permission: "off" },
      devicesNetwork: { default: "open", ceiling: "allowlist" },
    },
  ],
  [
    { devicesFullAccess: { permission: "allowed" } },
    { devicesOutsideSandbox: { permission: "allowed" } },
  ],
  [
    {
      devicesAutoMode: { mode: "allowed" },
      devicesOutsideSandbox: { permission: "off" },
      devicesNetwork: { default: "allowlist", ceiling: "allowlist" },
    },
    {
      devicesOutsideSandbox: { permission: "off" },
      devicesNetwork: { default: "allowlist", ceiling: "allowlist" },
    },
  ],
  [
    { devicesFullAccess: ["invalid"] },
    { devicesOutsideSandbox: { permission: "off" }, devicesNetwork: { ceiling: "allowlist" } },
  ],
  [{ devicesAutoMode: {} }, {}],
])("converts deployment settings %j without widening", async (input, expected) => {
  const keys = ["devicesAutoMode", "devicesFullAccess", "devicesOutsideSandbox", "devicesNetwork"];
  await sql`DELETE FROM capybara.deployment_settings WHERE key = ANY(${keys})`.execute(db);
  for (const [key, value] of Object.entries(input)) {
    await sql`INSERT INTO capybara.deployment_settings (key, value)
      VALUES (${key}, ${JSON.stringify(value)}::jsonb)`.execute(db);
  }
  await apply();
  await apply();
  const { rows } = await sql<{ key: string; value: unknown }>`SELECT key, value
    FROM capybara.deployment_settings WHERE key = ANY(${keys})`.execute(db);
  expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual(expected);
});

it("pins a device's snapshot and closes an empty, unreadable or disjoint allowlist", async () => {
  const { orgId, accountId } = await seedConversation(db);
  const cases = [
    ["valid", null, ["old.example"], [], "allowlist", ["old.example"]],
    [
      "narrow",
      null,
      ["*.old.example"],
      ["kept.old.example", "other.example"],
      "allowlist",
      ["kept.old.example"],
    ],
    ["disjoint", null, ["old.example"], ["other.example"], "none", []],
    ["empty", null, [], [], "none", []],
    ["malformed", null, ["old.example", 17], [], "none", []],
    ["scalar", null, "old.example", [], "none", []],
    ["explicit", "allowlist", ["old.example"], ["chosen.example"], "allowlist", ["chosen.example"]],
  ] as const;
  for (const [id, mode, oldHosts, ownHosts] of cases) {
    await sql`INSERT INTO capybara.devices
      (id, org_id, owner_kind, owner_account_id, mode, outer_network, network_mode, network_hosts)
      VALUES (${id}, ${orgId}, 'personal', ${accountId}, 'sandbox',
        ${JSON.stringify({ kind: "allowlist", hosts: oldHosts })}::jsonb,
        ${mode}, ${JSON.stringify(ownHosts)}::jsonb)`.execute(db);
  }
  await apply();
  await apply();
  for (const [id, initialMode, hosts, , network_mode, network_hosts] of cases) {
    const { rows } = await sql`SELECT network_mode, network_hosts, outer_network
      FROM capybara.devices WHERE id = ${id}`.execute(db);
    expect(rows, id).toEqual([
      {
        network_mode,
        network_hosts,
        outer_network: initialMode === null ? null : { kind: "allowlist", hosts },
      },
    ]);
  }
});
