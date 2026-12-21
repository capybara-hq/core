import { randomUUID } from "node:crypto";
import { type FakeE2BServer, startFakeE2B, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import type { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { E2bCreateReconcile } from "../../src/erasure/e2b-create-reconcile.js";
import { E2bInventoryHost } from "../../src/erasure/e2b-inventory.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { E2bCreateIntents, E2bCreateLock, E2bRouteLock } from "../../src/sandbox/e2b-create.js";
import { E2bMarkerLock, E2bMarkerSet, E2bMarkers } from "../../src/sandbox/e2b-markers.js";
import { E2bEndpoint } from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

// Spec §10 (#2312 PR 4): the lost-create reconcile on replica B racing the definite reply of the
// create on replica A, at each interleaving: the reply first, the reply landing while B's E2B
// lookup is in flight (B holds no lock then), and the reconcile first; each with the sandbox
// listed and with a listing that lags. The intent settles once: the reply binds and the reconcile
// finds it settled or loses its claim, or the reconcile settles first (adopts the same sandbox, or
// no effect) and the late reply is refused (its sandbox is then the inventory's late orphan).

const API = "https://api.e2b.invalid";
const DOMAIN = "e2b.invalid";
const TEMPLATE = "capybara-v2";
const SECRET = Buffer.alloc(32, 4);
const MARKERS = new E2bMarkerSet(SECRET);
const DEPLOYMENT = randomUUID();
const log = createLogger("error");

type Replica = { h: DatabaseHandles; intents: E2bCreateIntents; reconcile: E2bCreateReconcile };
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  fake: FakeE2BServer,
  pools: ReturnType<typeof createDb>[],
  replicas: [Replica, Replica],
  admin: string;
const outbox = { add: async () => true } as unknown as OutboxService;
const schedule = { due: async () => {} } as unknown as CloudSchedule;
let midLookup: (() => Promise<void>) | undefined;

function replica(pool: ReturnType<typeof createDb>): Replica {
  const h = databaseHandles(pool, log);
  const keys = new CloudKeys(h.db, createKeyring(Buffer.alloc(32, 9), []), h.txHost);
  const credentials = new CloudCredentials(h.db, h.txHost, keys);
  const settings = {
    get: () => ({ devices: { e2b: { markerSecret: SECRET.toString("base64") } } }),
  };
  const markers = new E2bMarkers(
    settings as unknown as KernelConfigService,
    h.db,
    h.txHost,
    new E2bMarkerLock(h.xactLock, h.txHost),
  );
  const endpoint = new E2bEndpoint({
    config: async () => ({ apiUrl: API, domain: DOMAIN }),
    net: {
      fetch: async (url, init) => {
        const response = await fetch(String(url).replace(API, fake.url), init);
        // The interleaving point: E2B has answered, the reconcile has not settled yet.
        const hook = midLookup;
        midLookup = undefined;
        await hook?.();
        return response;
      },
    },
  });
  return {
    h,
    intents: new E2bCreateIntents(
      h.db,
      h.txHost,
      credentials,
      markers,
      outbox,
      new E2bCreateLock(h.xactLock, h.txHost),
      new E2bRouteLock(h.xactLock, h.txHost),
    ),
    reconcile: new E2bCreateReconcile(
      h.db,
      h.txHost,
      keys,
      schedule,
      markers,
      outbox,
      new E2bInventoryHost({ e2bEndpoint: () => endpoint }),
      {
        e2bEndpoint: () => endpoint,
      },
    ),
  };
}

beforeAll(async () => {
  [pg, fake] = await Promise.all([startTestPostgres(), startFakeE2B({ templates: [TEMPLATE] })]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pools = [createDb(pg.url, 4), createDb(pg.url, 4)];
  replicas = [replica(pools[0] as never), replica(pools[1] as never)];
  admin = randomUUID();
  const pool = pools[0] as ReturnType<typeof createDb>;
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
});
afterAll(async () => {
  await fake?.close();
  for (const pool of pools ?? []) await pool.destroy();
  await pg?.stop();
});

async function pastFence(allocation: string) {
  const pool = pools[0] as ReturnType<typeof createDb>;
  await sql`ALTER TABLE capybara.device_create_intents DISABLE TRIGGER guard_device_create_intent`.execute(
    pool,
  );
  try {
    await sql`UPDATE capybara.device_create_intents SET dispatch_until=now()-interval '181 seconds'
 WHERE allocation_id=${allocation}`.execute(pool);
  } finally {
    await sql`ALTER TABLE capybara.device_create_intents ENABLE TRIGGER guard_device_create_intent`.execute(
      pool,
    );
  }
}

type Order = "reply first" | "reply during lookup" | "reconcile first";
const cases = (["reply first", "reply during lookup", "reconcile first"] as const).flatMap(
  (order) => [true, false].map((listed) => ({ order: order as Order, listed })),
);

it.each(cases)("settles once: $order, listed $listed", async ({ order, listed }) => {
  const [a, b] = replicas;
  const pool = pools[0] as ReturnType<typeof createDb>;
  const templateID = fake.templates.get(TEMPLATE)?.templateID as string;
  const org = `race-${randomUUID().slice(0, 8)}`;
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES (${org},${org},'Race')`.execute(pool);
  const device = randomUUID();
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${device},${org},'personal',${admin},'device-e2b')`.execute(pool);
  const intent = await withOrgScope(org, () =>
    a.intents.begin({
      orgId: org,
      deviceId: device,
      allocationId: randomUUID(),
      deploymentId: DEPLOYMENT,
      apiOrigin: API,
      domain: DOMAIN,
      apiKey: fake.apiKey,
      profile: { alias: TEMPLATE, templateID, timeout: 300 },
    }),
  );
  expect(await withOrgScope(org, () => intent.claim())).toBeGreaterThan(0);
  // E2B committed the create; a lagging listing does not show it yet.
  const sandbox = `r${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  if (listed)
    fake.sandboxes.set(sandbox, {
      id: sandbox,
      templateID,
      metadata: {
        "capybara-sandbox-name": MARKERS.sandbox(intent.allocationId),
        "capybara-deployment": MARKERS.deployment(DEPLOYMENT),
      },
      state: "running",
      timeout: 300,
      autoPause: true,
      envdAccessToken: "token",
      root: "/nonexistent",
    });
  await pastFence(intent.allocationId);
  const reply = () => withOrgScope(org, () => intent.record(sandbox));
  const reconcile = () =>
    withOrgScope(org, () => b.reconcile.run({ orgId: org, allocationId: intent.allocationId }));
  let replied: PromiseSettledResult<void>;
  let reconciled: string;
  if (order === "reply first") {
    replied = (await Promise.allSettled([reply()]))[0] as PromiseSettledResult<void>;
    reconciled = await reconcile();
  } else if (order === "reply during lookup") {
    let during: Promise<PromiseSettledResult<void>> | undefined;
    midLookup = async () => {
      during = Promise.allSettled([reply()]).then((r) => r[0] as PromiseSettledResult<void>);
      await during;
    };
    reconciled = await reconcile();
    replied = await (during as Promise<PromiseSettledResult<void>>);
  } else {
    reconciled = await reconcile();
    replied = (await Promise.allSettled([reply()]))[0] as PromiseSettledResult<void>;
  }
  midLookup = undefined;
  fake.sandboxes.delete(sandbox);
  const {
    rows: [row],
  } = await sql<{ phase: string; state: string; engine_resource_id: string | null }>`SELECT
 i.phase,a.state,a.engine_resource_id FROM capybara.device_create_intents i
 JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
 WHERE i.allocation_id=${intent.allocationId}`.execute(pool);
  const bound = { phase: "identified", state: "bound", engine_resource_id: sandbox };
  if (order !== "reconcile first") {
    expect(replied.status).toBe("fulfilled");
    expect(row).toEqual(bound);
    expect(reconciled).toBe(order === "reply first" ? "settled" : "lost");
  } else {
    expect(replied.status).toBe("rejected");
    expect(reconciled).toBe(listed ? "bound" : "no_effect");
    expect(row).toEqual(
      listed ? bound : { phase: "no_effect", state: "retired", engine_resource_id: null },
    );
  }
});

it("fences network publication and command tombstones across replicas", async () => {
  const [a, b] = replicas;
  expect(await orgCatalogDrift(a.h.db.db)).toBeUndefined();
  const pool = pools[0] as ReturnType<typeof createDb>;
  const orgId = "network",
    deviceId = randomUUID();
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES (${orgId},${orgId},'Network')`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${deviceId},${orgId},'personal',${admin},'device-e2b')`.execute(pool);
  const key = { orgId, deviceId };
  await withOrgScope(orgId, async () => {
    const first = await a.intents.reserveNetwork(key, 3);
    await expect(b.intents.reserveNetwork(key, 4)).rejects.toThrow();
    await a.intents.checkWriter(key, first.writer);
    await a.intents.publishNetwork(key, first.writer, "open");
    await expect(a.intents.checkWriter(key, first.writer)).rejects.toThrow();
    const second = await b.intents.reserveNetwork(key, 4);
    expect(second.previous).toBe("open");
    await expect(a.intents.publishNetwork(key, first.writer, "open")).rejects.toThrow();
    await b.intents.publishNetwork(key, second.writer, "closed");
    await expect(a.intents.reserveNetwork(key, 3)).rejects.toThrow(/stale/i);
    await expect(a.intents.reserveNetwork(key, NaN)).rejects.toThrow();
    const same = await a.intents.reserveNetwork(key, 4);
    expect(same.previous).toBe("closed");
    await a.intents.publishNetwork(key, same.writer, "closed");
    const tag = "01d1a949-e568-7000-8000-000000000007";
    await expect(b.intents.stopTags(key, [tag])).rejects.toThrow();
    await a.intents.admitTag(key, tag);
    await b.intents.stopTags(key, [tag]);
    await expect(a.intents.admitTag(key, tag)).rejects.toThrow();
  });
});
