import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { GrantEpoch, REVOCATION_BOUND_MS } from "../../src/extensions/grant-epoch.js";
import { isolatedDestinationAllowed } from "../../src/extensions/isolated/network-allowance.js";
import { NetworkPolicyCache } from "../../src/extensions/isolated/network-policy-cache.js";
import { readOrgNetworkPolicy } from "../../src/orgs/network-allowances.service.js";

/**
 * Two replicas' isolated network policy caches over one PostgreSQL (plan task 2.7c, network policy
 * cache): each with its own grant epoch, polled as a replica polls it, and its own cache. An
 * allowance change commits through the real trigger (migration 0261), and both replicas follow it
 * within the 5 s revocation bound; another org's cached policy is untouched.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
const epochs: GrantEpoch[] = [];

const internal = new URL("https://internal.example.com/api");

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 4);
  db = kernelDb(raw);
  for (const id of ["org-a", "org-b"]) {
    await db.insertInto("orgs").values({ id, slug: id, name: id }).execute();
  }
});

afterAll(async () => {
  for (const epoch of epochs) epoch.stop();
  await raw?.destroy();
  await pgc?.stop();
});

/** A replica: its grant epoch (polled every second, trusted for 3 s) and its policy cache. */
function replica() {
  const epoch = new GrantEpoch({
    read: async () =>
      String(
        (
          await db
            .selectFrom("extension_grant_epoch")
            .select("epoch")
            .where("id", "=", 1)
            .executeTakeFirstOrThrow()
        ).epoch,
      ),
    maxAgeMs: 3_000,
    onChange: () => {},
    onSettleDeadline: () => {},
    onExpired: () => {},
  });
  epoch.start();
  epochs.push(epoch);
  const read = vi.fn((orgId: string) => readOrgNetworkPolicy(db, orgId));
  const cache = new NetworkPolicyCache(read, () => epoch.fresh());
  return {
    read,
    allowed: (orgId: string) =>
      isolatedDestinationAllowed([], internal, orgId, (org) => cache.get(org)),
  };
}

const allow = (orgId: string, entry: string) =>
  db
    .insertInto("org_network_allowances")
    .values({ id: crypto.randomUUID(), org_id: orgId, entry })
    .execute();
const disallow = (orgId: string, entry: string) =>
  db
    .deleteFrom("org_network_allowances")
    .where("org_id", "=", orgId)
    .where("entry", "=", entry)
    .execute();

/** Waits until `check` holds, within the revocation bound counted from now. */
async function within(check: () => Promise<boolean>): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await check()).toBe(true);
    },
    { timeout: REVOCATION_BOUND_MS, interval: 100 },
  );
}

it("serves a changed allowance on both replicas within the bound, and leaves another org's cache", async () => {
  await allow("org-a", "internal.example.com");
  await allow("org-b", "internal.example.com");
  const r0 = replica();
  const r1 = replica();
  // Each replica reads once per org at its fresh epoch, then serves from its cache.
  await vi.waitFor(() => expect(epochs.every((epoch) => epoch.fresh() !== undefined)).toBe(true));
  for (const r of [r0, r1]) {
    expect(await r.allowed("org-a")).toBe(true);
    expect(await r.allowed("org-b")).toBe(true);
    expect(await r.allowed("org-a")).toBe(true);
    expect(r.read.mock.calls.map(([org]) => org).sort()).toEqual(["org-a", "org-b"]);
  }

  // Org a's allowance is removed: both replicas refuse within the bound.
  await disallow("org-a", "internal.example.com");
  await within(async () => !(await r0.allowed("org-a")));
  await within(async () => !(await r1.allowed("org-a")));
  // Org b is still allowed on both. The epoch is deployment-wide, so org b's entry is read again
  // once after the change, never served stale and never refused.
  expect(await r0.allowed("org-b")).toBe(true);
  expect(await r1.allowed("org-b")).toBe(true);
  const readsOfB = (r: ReturnType<typeof replica>) =>
    r.read.mock.calls.filter(([org]) => org === "org-b").length;
  const settled = [readsOfB(r0), readsOfB(r1)];
  expect(await r0.allowed("org-b")).toBe(true);
  expect(await r1.allowed("org-b")).toBe(true);
  expect([readsOfB(r0), readsOfB(r1)]).toEqual(settled);

  // Added back: both replicas allow it again within the bound.
  await allow("org-a", "internal.example.com");
  await within(() => r0.allowed("org-a"));
  await within(() => r1.allowed("org-a"));
});

it("reads PostgreSQL on every call while a replica's epoch is stale, refusing nothing new", async () => {
  const r = replica();
  await vi.waitFor(() => expect(epochs.at(-1)?.fresh()).toBeDefined());
  expect(await r.allowed("org-b")).toBe(true);
  // The replica can no longer read its epoch: past the trusted age it caches nothing.
  epochs.at(-1)?.stop();
  await vi.waitFor(() => expect(epochs.at(-1)?.fresh()).toBeUndefined(), { timeout: 5_000 });
  const before = r.read.mock.calls.length;
  expect(await r.allowed("org-b")).toBe(true);
  expect(await r.allowed("org-b")).toBe(true);
  expect(r.read.mock.calls.length - before).toBe(2);
  // And a removal is seen on the very next call.
  await disallow("org-b", "internal.example.com");
  expect(await r.allowed("org-b")).toBe(false);
});
