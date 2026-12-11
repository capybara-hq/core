import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { Agent, buildConnector } from "undici";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createExtensionNet } from "../../src/ctx/net.js";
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
    epoch,
    cache,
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

it("serves the kernel's ctx.net from the same cache: once per epoch, a removal within the bound, every call without an epoch", async () => {
  // A private upstream: internal.example.com resolves to a private address, reached on loopback.
  const upstream = createServer((_req, res) => res.end("ok"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as AddressInfo).port;
  const origin = `http://internal.example.com:${port}`;
  const connect = buildConnector({});
  const life = new AbortController();
  try {
    await allow("org-a", origin);
    const r = replica();
    await vi.waitFor(() => expect(r.epoch.fresh()).toBeDefined());
    const net = createExtensionNet({
      config: {
        get: () =>
          KernelConfigSchema.parse({
            db: { url: "postgresql://fixture@localhost/db" },
            redis: { url: "redis://localhost" },
            masterKey: Buffer.alloc(32, 7).toString("base64"),
            marketplaces: { official: { enabled: false } },
          }),
      },
      // as the extension host wires it (plan task 2.7c, B2)
      allowances: { policyFor: (org) => r.cache.get(org) },
      log: { warn() {} },
      plugin: "net-fixture",
      signal: life.signal,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      seams: {
        lookup: async () => [{ address: "10.20.30.40", family: 4 }],
        dispatcherFor: () =>
          new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
      },
    });
    const fetchA = () => net.fetch(`${origin}/x`, {}, { orgId: "org-a" });
    const readsOfA = () => r.read.mock.calls.filter(([org]) => org === "org-a").length;
    expect(await (await fetchA()).text()).toBe("ok");
    expect(await (await fetchA()).text()).toBe("ok");
    // One read for both requests at the same fresh epoch.
    expect(readsOfA()).toBe(1);

    // The allowance is removed: ctx.net refuses within the revocation bound.
    await disallow("org-a", origin);
    await within(async () => {
      try {
        await fetchA();
        return false;
      } catch (error) {
        return (error as Error).name === "NetDeniedError";
      }
    });

    // Without a fresh epoch (no grant epoch running or readable), every request reads PostgreSQL,
    // as before the cache: an allowance added back applies to the very next request.
    r.epoch.stop();
    await vi.waitFor(() => expect(r.epoch.fresh()).toBeUndefined(), { timeout: 5_000 });
    await allow("org-a", origin);
    const before = readsOfA();
    expect(await (await fetchA()).text()).toBe("ok");
    expect(await (await fetchA()).text()).toBe("ok");
    expect(readsOfA() - before).toBe(2);
  } finally {
    life.abort();
    upstream.close();
  }
});
