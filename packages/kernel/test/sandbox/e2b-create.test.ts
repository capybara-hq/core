import { randomUUID } from "node:crypto";
import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import {
  type FakeE2BServer,
  prepareRlsTestDb,
  startFakeE2B,
  startTestPostgres,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { E2bCreateReconcile } from "../../src/erasure/e2b-create-reconcile.js";
import { E2bInventory, E2bInventoryHost } from "../../src/erasure/e2b-inventory.js";
import { e2bCreateEngine } from "../../src/extensions/isolated/device-e2b-host.js";
import { resolveCloudCredentials } from "../../src/extensions/isolated/device-provider-credentials.js";
import type { ReviewedE2bConfig } from "../../src/extensions/isolated/e2b-config.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import type { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import {
  CREATE_FENCE_MS,
  E2bCreateIntents,
  E2bCreateLock,
  E2bCreateRefusedError,
  E2bRouteLock,
} from "../../src/sandbox/e2b-create.js";
import { E2bMarkerLock, E2bMarkerSet, E2bMarkers } from "../../src/sandbox/e2b-markers.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { e2bTransport } from "../../src/sandbox/provider-transports/e2b.js";
import { E2bEndpoint } from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { e2bRequestDigest } from "../../src/sandbox/provider-transports/e2b-profile.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

// E2B create finality (#2312 PR 4, spec §5.1, §5.2, §10): the intent before the send, the caps,
// the PG-time claim, the definite settles, and the lost-create reconcile with its PG gate, claim,
// three outcomes and exhaustion, against the fake E2B through the kernel-owned endpoint.

const API = "https://api.e2b.invalid";
const DOMAIN = "e2b.invalid";
const TEMPLATE = "capybara-v2";
const SECRET = Buffer.alloc(32, 3);
let configuredSecret = SECRET;
const MARKERS = new E2bMarkerSet(SECRET);
const DEPLOYMENT = randomUUID();
const ring = createKeyring(Buffer.alloc(32, 9), []);
const log = createLogger("error");

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  runtime: ReturnType<typeof createDb>,
  h: DatabaseHandles,
  fake: FakeE2BServer,
  keys: CloudKeys,
  credentials: CloudCredentials,
  markers: E2bMarkers,
  endpoint: E2bEndpoint,
  intents: E2bCreateIntents,
  admin: string,
  org: string;
type Job = { name: string; jobId: string; data: unknown; runAt?: Date; inTransaction: boolean };
const jobs: Job[] = [];
const outbox = {
  addMany: async (batch: Omit<Job, "inTransaction">[]) => {
    for (const job of batch) await outbox.add(job);
    return batch.length;
  },
  add: async (job: Omit<Job, "inTransaction">) => {
    jobs.push({ ...job, inTransaction: h.txHost.current() !== undefined });
    return true;
  },
};
const dues: Date[] = [];
/** Runs once after E2B answered the next request, before its caller goes on. */
let afterReply: (() => Promise<void>) | undefined;
/** Replaces the first reply it returns a response for (a proxy or a misbehaving E2B), once. */
let rewrite: ((url: string, response: Response) => Promise<Response | undefined>) | undefined;
const schedule = { due: async (_key: unknown, date: Date) => void dues.push(date) };
const config = (): ReviewedE2bConfig => ({
  apiKey: fake.apiKey,
  apiUrl: `${API}/`,
  apiOrigin: API,
  domain: DOMAIN,
  template: TEMPLATE,
  timeoutSeconds: 300,
  domainAllowlist: false,
});

beforeAll(async () => {
  [pg, fake] = await Promise.all([
    startTestPostgres(),
    startFakeE2B({ domain: DOMAIN, templates: [TEMPLATE] }),
  ]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 8);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 4, undefined, { rls: "enforce" });
  h = databaseHandles(runtime, log);
  keys = new CloudKeys(h.db, ring, h.txHost);
  credentials = new CloudCredentials(h.db, h.txHost, keys);
  const settings = {
    get: () => ({ devices: { e2b: { markerSecret: configuredSecret.toString("base64") } } }),
  };
  markers = new E2bMarkers(
    settings as unknown as KernelConfigService,
    h.db,
    h.txHost,
    new E2bMarkerLock(h.xactLock, h.txHost),
  );
  // The fake speaks plain http on loopback: the endpoint's https origin is mapped onto it.
  endpoint = new E2bEndpoint({
    config: async () => ({ apiUrl: API, domain: DOMAIN }),
    net: {
      fetch: async (url, init) => {
        let response = await fetch(String(url).replace(API, fake.url), init);
        const changed = await rewrite?.(String(url), response);
        if (changed) {
          rewrite = undefined;
          response = changed;
        }
        const hook = afterReply;
        afterReply = undefined;
        await hook?.();
        return response;
      },
    },
  });
  intents = new E2bCreateIntents(
    h.db,
    h.txHost,
    credentials,
    markers,
    outbox as unknown as OutboxService,
    new E2bCreateLock(h.xactLock, h.txHost),
    new E2bRouteLock(h.xactLock, h.txHost),
  );
  admin = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    pool,
  );
});
afterAll(async () => {
  await fake?.close();
  await runtime?.destroy();
  await pool?.destroy();
  await pg?.stop();
});
beforeEach(async () => {
  jobs.length = 0;
  dues.length = 0;
  fake.calls.length = 0;
  // Each test its own org: the per-org cap counts every pending create.
  org = `o${randomUUID().slice(0, 8)}`;
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES (${org},${org},'Org')`.execute(pool);
});

async function device(owner = org) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${id},${owner},'personal',${admin},'device-e2b')`.execute(pool);
  return id;
}
function bound(deviceId: string, owner = org): BoundDeviceCall<"create"> {
  return {
    revision: "rev",
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    orgId: owner,
    principal: { kind: "worker" },
    provider: "device-e2b",
    deviceId,
    instanceId: "pending",
    generation: randomUUID(),
    holder: "holder",
    method: "create",
    parentDeadline: performance.now() + 60_000,
    signal: new AbortController().signal,
    dispose: () => {},
    check: async () => {},
  };
}
const deps = () => ({
  db: h.db,
  endpoint,
  deploymentId: () => DEPLOYMENT,
  create: intents,
});
const profile = { alias: TEMPLATE, templateID: "", timeout: 300 };
const templateID = () => fake.templates.get(TEMPLATE)?.templateID as string;
const begin = (deviceId: string, owner = org, call = bound(deviceId, owner)) =>
  withOrgScope(owner, () =>
    intents.begin({
      orgId: owner,
      deviceId,
      allocationId: call.generation,
      deploymentId: DEPLOYMENT,
      apiOrigin: API,
      domain: DOMAIN,
      apiKey: fake.apiKey,
      profile: { ...profile, templateID: templateID() },
    }),
  );
/** The create through the device-e2b row's engine and the transport, as the broker runs it. */
async function create(call: BoundDeviceCall<"create">) {
  return withOrgScope(call.orgId, async () => {
    const engine = await e2bCreateEngine(deps(), call, config());
    const auth = await resolveCloudCredentials(call, engine, credentials);
    if (auth.kind !== "device-e2b") throw new Error("unexpected engine");
    const host = {
      ...engine.host,
      db: h.db,
      route: { ...engine.host.route, apiKey: auth.apiKey, userAuth: auth.userAuth },
    };
    return e2bTransport(host, call, engine.work, engine.generation, "").dispatch(call, {
      step: "create",
      localIds: [],
    });
  });
}
async function row(allocation: string) {
  const {
    rows: [r],
  } = await sql<{
    phase: string;
    state: string;
    engine_resource_id: string | null;
    intent_resource: string | null;
    reconcile_failures: number;
    claim_generation: string;
  }>`SELECT i.phase,a.state,a.engine_resource_id,i.engine_resource_id AS intent_resource,
 i.reconcile_failures,i.claim_generation FROM capybara.device_create_intents i
 JOIN capybara.device_provider_allocations a USING (org_id,allocation_id) WHERE i.allocation_id=${allocation}`.execute(
    pool,
  );
  return r;
}
/** Ages the intent past the send budget and the fence (immutable columns: trigger off). */
async function pastFence(allocation: string, hours = 0) {
  await sql`ALTER TABLE capybara.device_create_intents DISABLE TRIGGER guard_device_create_intent`.execute(
    pool,
  );
  try {
    await sql`UPDATE capybara.device_create_intents SET dispatch_until=now()-interval '181 seconds',
 created_at=created_at-${hours}*interval '1 hour', retry_at=now()-interval '1 second'
 WHERE allocation_id=${allocation}`.execute(pool);
  } finally {
    await sql`ALTER TABLE capybara.device_create_intents ENABLE TRIGGER guard_device_create_intent`.execute(
      pool,
    );
  }
}
const reconcile = () =>
  new E2bCreateReconcile(
    h.db,
    h.txHost,
    keys,
    schedule as unknown as CloudSchedule,
    markers,
    outbox as unknown as OutboxService,
    { e2bEndpoint: () => endpoint },
  );
const run = (allocation: string, owner = org) =>
  withOrgScope(owner, () => reconcile().run({ orgId: owner, allocationId: allocation }));
function sandboxFor(allocation: string, template = templateID()) {
  const id = `s${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  fake.sandboxes.set(id, {
    id,
    templateID: template,
    metadata: {
      "capybara-sandbox-name": MARKERS.sandbox(allocation),
      "capybara-deployment": MARKERS.deployment(DEPLOYMENT),
    },
    state: "running",
    timeout: 300,
    autoPause: true,
    envdAccessToken: "token",
    root: "/nonexistent",
  });
  return id;
}

it("initializes an empty deployment before snapshot and refuses another marker secret", async () => {
  await expect(markers.markers()).rejects.toThrow("E2B markers unavailable");
  const initialize = vi.spyOn(markers, "ensureInitialized");
  const snapshot = vi.spyOn(credentials, "snapshot");
  try {
    await expect(create(bound(await device()))).resolves.toEqual({ state: "accepted" });
    expect(initialize).toHaveBeenCalledBefore(snapshot);
    expect((await markers.markers()).check()).toEqual(MARKERS.check());

    configuredSecret = Buffer.alloc(32, 4);
    await expect(create(bound(await device()))).rejects.toThrow();
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(
      fake.calls.filter((c) => c.method === "POST" && c.path === "/v2/sandboxes"),
    ).toHaveLength(1);
  } finally {
    configuredSecret = SECRET;
    initialize.mockRestore();
    snapshot.mockRestore();
  }
});

describe("the intent", () => {
  it("writes route, pin, reservation, pending intent and its reconcile job in one transaction", async () => {
    const calls: string[] = [];
    const initialize = markers.ensureInitialized.bind(markers);
    const snapshot = credentials.snapshot.bind(credentials);
    const order = vi.spyOn(markers, "ensureInitialized").mockImplementation(async () => {
      calls.push("markers");
      return initialize();
    });
    const pin = vi.spyOn(credentials, "snapshot").mockImplementation(async (route, key) => {
      calls.push("snapshot");
      return snapshot(route, key);
    });
    try {
      const id = await device();
      const call = bound(id);
      const intent = await begin(id, org, call);
      expect(calls).toEqual(["markers", "snapshot"]);
      expect(intent.allocationId).toBe(call.generation);
      const {
        rows: [written],
      } = await sql<{
        phase: string;
        state: string;
        request_digest: Buffer;
        budget: number;
        dispatch_until: Date;
        profile_digest: string;
      }>`SELECT i.phase,a.state,i.request_digest,a.profile_digest,i.dispatch_until,
 extract(epoch FROM i.dispatch_until-i.created_at)::float8 AS budget
 FROM capybara.device_create_intents i JOIN capybara.device_provider_allocations a USING (org_id,allocation_id)
 WHERE i.allocation_id=${call.generation}`.execute(pool);
      expect(written).toMatchObject({ phase: "pending", state: "reserved" });
      expect(written?.profile_digest).toBe(intent.profileDigest);
      expect(written?.budget).toBeGreaterThan(59);
      expect(written?.budget).toBeLessThanOrEqual(61);
      expect(
        written?.request_digest.equals(
          e2bRequestDigest({
            templateID: templateID(),
            domain: DOMAIN,
            sandboxMarker: MARKERS.sandbox(call.generation),
            deploymentMarker: MARKERS.deployment(DEPLOYMENT),
          }),
        ),
      ).toBe(true);
      expect(jobs).toEqual([
        {
          queue: "cap-kernel-maintenance",
          name: "device-create-reconcile",
          jobId: `device-create-reconcile-${call.generation}`,
          data: { orgId: org, allocationId: call.generation },
          runAt: new Date((written?.dispatch_until.getTime() ?? 0) + CREATE_FENCE_MS + 1),
          inTransaction: true,
        },
      ]);
      // One route for the endpoint: a second org's create finds it.
      const other = await begin(await device("two"), "two");
      expect(other.engineId).toBe(intent.engineId);
    } finally {
      order.mockRestore();
      pin.mockRestore();
    }
  });

  it("caps pending creates at one per device and four per org, before any effect", async () => {
    const first = await device();
    await begin(first);
    await expect(begin(first)).rejects.toThrow(E2bCreateRefusedError);
    const more = [await device(), await device(), await device()];
    const settled = await begin(more[0] as string);
    await begin(more[1] as string);
    await begin(more[2] as string);
    const fifth = await device();
    await expect(begin(fifth)).rejects.toThrow(/\(cap\)/);
    // A settled intent no longer counts.
    await withOrgScope(org, () => settled.refused());
    await begin(fifth);
  });

  it("refuses inside a caller's transaction, out of scope, and a reused allocation id", async () => {
    const id = await device();
    await expect(withOrgScope(org, () => h.txHost.run(() => begin(id)))).rejects.toThrow(
      /\(transaction\)/,
    );
    await expect(
      withOrgScope("two", () =>
        intents.begin({
          orgId: org,
          deviceId: id,
          allocationId: randomUUID(),
          deploymentId: DEPLOYMENT,
          apiOrigin: API,
          domain: DOMAIN,
          apiKey: fake.apiKey,
          profile: { ...profile, templateID: templateID() },
        }),
      ),
    ).rejects.toThrow(/\(scope\)/);
    const call = bound(id);
    await begin(id, org, call);
    await withOrgScope(org, async () => {
      const { rows } =
        await sql`SELECT 1 FROM capybara.device_create_intents WHERE allocation_id=${call.generation}`.execute(
          pool,
        );
      expect(rows).toHaveLength(1);
    });
    await expect(begin(await device(), org, call)).rejects.toThrow();
  });
});

describe("the dispatch", () => {
  it("claims once with the PG budget, then binds on a definite reply", async () => {
    const call = bound(await device());
    await expect(create(call)).resolves.toEqual({ state: "accepted" });
    const r = await row(call.generation);
    expect(r).toMatchObject({ phase: "identified", state: "bound" });
    expect(r?.engine_resource_id).toBe(r?.intent_resource);
    expect(fake.sandboxes.has(r?.engine_resource_id as string)).toBe(true);
    const created = fake.calls.find((c) => c.method === "POST" && c.path === "/v2/sandboxes");
    expect(created?.body).toMatchObject({
      templateID: templateID(),
      metadata: {
        "capybara-sandbox-name": MARKERS.sandbox(call.generation),
        "capybara-deployment": MARKERS.deployment(DEPLOYMENT),
      },
      secure: true,
      allow_internet_access: false,
    });
  });

  it("returns the remaining PG budget once, and nothing once it ran out", async () => {
    const id = await device();
    const intent = await begin(id);
    const budget = await withOrgScope(org, () => intent.claim());
    expect(budget).toBeGreaterThan(50_000);
    expect(budget).toBeLessThanOrEqual(60_000);
    expect(await withOrgScope(org, () => intent.claim())).toBe(0);
    await withOrgScope(org, () => intent.refused());
    const late = await begin(await device());
    await pastFence(late.allocationId);
    expect(await withOrgScope(org, () => late.claim())).toBe(0);
  });

  it("settles a definite E2B refusal as no effect and keeps anything else pending", async () => {
    const refusedCall = bound(await device());
    fake.failNext({ method: "POST", path: /^\/v2\/sandboxes$/ }, 400, "bad request");
    await expect(create(refusedCall)).rejects.toThrow();
    expect(await row(refusedCall.generation)).toMatchObject({
      phase: "no_effect",
      state: "retired",
    });
    for (const [status, raw] of [
      [500, false],
      [429, false],
      [400, true],
    ] as const) {
      const call = bound(await device());
      fake.failNext({ method: "POST", path: /^\/v2\/sandboxes$/ }, status, "unclear", { raw });
      await expect(create(call)).rejects.toThrow();
      expect(await row(call.generation)).toMatchObject({ phase: "pending", state: "reserved" });
    }
    // A JSON 4xx that is not E2B's own error format (a proxy in between) proves nothing either.
    const proxied = bound(await device());
    fake.failNext({ method: "POST", path: /^\/v2\/sandboxes$/ }, 400, "bad request");
    rewrite = async (url) =>
      url.endsWith("/v2/sandboxes")
        ? Response.json({ error: "rejected by the gateway" }, { status: 400 })
        : undefined;
    await expect(create(proxied)).rejects.toThrow();
    expect(await row(proxied.generation)).toMatchObject({ phase: "pending", state: "reserved" });
  });

  it("refuses before writing anything when the template alias does not resolve", async () => {
    const call = bound(await device());
    fake.failNext({ method: "GET", path: /^\/templates\/aliases\// }, 404, "not found");
    await expect(create(call)).rejects.toThrow();
    const { rows } =
      await sql`SELECT 1 FROM capybara.device_provider_allocations WHERE allocation_id=${call.generation}`.execute(
        pool,
      );
    expect(rows).toEqual([]);
  });
});

describe("the lost-create reconcile", () => {
  it("re-delays an early fire to the PG gate and touches nothing (clock skew)", async () => {
    const intent = await begin(await device());
    jobs.length = 0;
    expect(await run(intent.allocationId)).toBe("early");
    expect(await row(intent.allocationId)).toMatchObject({
      phase: "pending",
      claim_generation: "0",
    });
    const {
      rows: [gate],
    } = await sql<{ at: Date }>`SELECT dispatch_until+interval '120 seconds' AS at
 FROM capybara.device_create_intents WHERE allocation_id=${intent.allocationId}`.execute(pool);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.runAt?.getTime()).toBe((gate?.at.getTime() ?? 0) + 1);
    expect(jobs[0]?.jobId).toMatch(
      new RegExp(`^device-create-reconcile-${intent.allocationId}-\\d+$`),
    );
    // Past the send budget but inside the fence: still early.
    await sql`ALTER TABLE capybara.device_create_intents DISABLE TRIGGER guard_device_create_intent`.execute(
      pool,
    );
    await sql`UPDATE capybara.device_create_intents SET dispatch_until=now()-interval '60 seconds'
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
    await sql`ALTER TABLE capybara.device_create_intents ENABLE TRIGGER guard_device_create_intent`.execute(
      pool,
    );
    expect(await run(intent.allocationId)).toBe("early");
  });

  it("acts under one claim at a time and settles nothing on a stale claim", async () => {
    const intent = await begin(await device());
    sandboxFor(intent.allocationId);
    await pastFence(intent.allocationId);
    let second: string | undefined;
    let third: string | undefined;
    afterReply = async () => {
      // The first reconcile is mid-lookup under its claim: a second one waits.
      second = await run(intent.allocationId);
      // Its claim lapses (a paused replica); a third claims anew and settles.
      await sql`UPDATE capybara.device_create_intents SET claim_until=now()-interval '1 second'
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
      third = await run(intent.allocationId);
    };
    expect(await run(intent.allocationId)).toBe("lost");
    expect(second).toBe("early");
    expect(third).toBe("bound");
    expect(await row(intent.allocationId)).toMatchObject({
      phase: "identified",
      claim_generation: "2",
    });
  });

  it("settles nothing under a claim superseded or lapsed while the row is still pending", async () => {
    for (const change of [
      // Another replica claimed anew and is still mid-lookup.
      sql`claim_generation=claim_generation+1`,
      // This replica paused past its claim; nobody claimed since.
      sql`claim_until=now()-interval '1 second'`,
    ]) {
      const intent = await begin(await device());
      sandboxFor(intent.allocationId);
      await pastFence(intent.allocationId);
      afterReply = async () => {
        await sql`UPDATE capybara.device_create_intents SET ${change}
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
      };
      expect(await run(intent.allocationId)).toBe("lost");
      expect(await row(intent.allocationId)).toMatchObject({
        phase: "pending",
        state: "reserved",
      });
    }
  });

  it("trusts no listing that holds another allocation's marker", async () => {
    const intent = await begin(await device());
    sandboxFor(intent.allocationId);
    await pastFence(intent.allocationId);
    rewrite = async (url, response) => {
      if (!new URL(url).pathname.endsWith("/v2/sandboxes")) return;
      const body = (await response.json()) as { metadata: Record<string, string> }[];
      for (const item of body) item.metadata["capybara-sandbox-name"] = "another";
      return Response.json(body);
    };
    expect(await run(intent.allocationId)).toBe("retry");
    expect(await row(intent.allocationId)).toMatchObject({ phase: "pending", state: "reserved" });
  });

  it("adopts the sandbox of a create whose reply was lost (§10)", async () => {
    const call = bound(await device());
    fake.dropReplyNext({ method: "POST", path: /^\/v2\/sandboxes$/ });
    await expect(create(call)).rejects.toThrow();
    expect(await row(call.generation)).toMatchObject({ phase: "pending", state: "reserved" });
    await pastFence(call.generation);
    expect(await run(call.generation)).toBe("bound");
    const r = await row(call.generation);
    expect(r).toMatchObject({ phase: "identified", state: "bound" });
    expect(fake.sandboxes.get(r?.engine_resource_id as string)?.metadata).toMatchObject({
      "capybara-sandbox-name": MARKERS.sandbox(call.generation),
    });
  });

  it("settles no effect, then a late commit is found by the inventory sweep (§10)", async () => {
    const call = bound(await device());
    fake.failNext({ method: "POST", path: /^\/v2\/sandboxes$/ }, 503, "unavailable");
    await expect(create(call)).rejects.toThrow();
    await pastFence(call.generation);
    expect(await run(call.generation)).toBe("no_effect");
    expect(await row(call.generation)).toMatchObject({ phase: "no_effect", state: "retired" });
    // E2B commits the create after the fence: the sweep sees a marker of a retired allocation.
    const late = sandboxFor(call.generation);
    const sweep = new E2bInventory(
      h.db,
      h.txHost,
      markers,
      keys,
      schedule as unknown as CloudSchedule,
      new E2bInventoryHost({ e2bEndpoint: () => endpoint }),
      {
        acquire: async () => ({ lost: new AbortController().signal, release: async () => {} }),
      } as unknown as LockService,
      log,
    );
    await sweep.run();
    await sql`UPDATE capybara.device_e2b_inventory_sightings SET first_seen_at=now()-interval '11 minutes'`.execute(
      pool,
    );
    expect(await sweep.run()).toMatchObject({ staged: 1 });
    const { rows } = await sql<{ engine_resource_id: string }>`SELECT engine_resource_id
 FROM capybara.device_cleanup_resources WHERE engine_resource_id=${late}`.execute(pool);
    expect(rows).toEqual([{ engine_resource_id: late }]);
  });

  it("recovers a dropped reconcile job on the locked inventory tick and skips live claims", async () => {
    const lost = await begin(await device());
    const leased = await begin(await device());
    const early = await begin(await device());
    await pastFence(lost.allocationId);
    await pastFence(leased.allocationId);
    await sql`UPDATE capybara.device_create_intents SET claim_generation=claim_generation+1,claim_until=now()+interval '1 hour' WHERE allocation_id=${leased.allocationId}`.execute(
      pool,
    );
    jobs.length = 0;
    const inventory = new E2bInventory(
      h.db,
      h.txHost,
      markers,
      keys,
      new CloudSchedule(outbox as unknown as OutboxService),
      new E2bInventoryHost({ e2bEndpoint: () => endpoint }),
      undefined as never,
      log,
    );
    const { LOCKED_JOB_BODY } = await import("../../src/infra/schedule/locked-tick.js");
    const tick = () => Reflect.getMetadata(LOCKED_JOB_BODY, inventory.sweep).body.call(inventory);
    const listed = vi.spyOn(inventory, "run").mockResolvedValue({} as never);
    try {
      await tick();
      const job = jobs.find((j) => j.jobId.endsWith(lost.allocationId));
      expect(job).toMatchObject({
        name: "device-create-reconcile",
        jobId: "device-create-reconcile-backstop-" + lost.allocationId,
        data: { orgId: org, allocationId: lost.allocationId },
        inTransaction: true,
      });
      expect(
        jobs.some(
          (j) => j.jobId.includes(early.allocationId) || j.jobId.includes(leased.allocationId),
        ),
      ).toBe(false);
      jobs.length = 0;
      await tick();
      expect(jobs).toContainEqual(job);
      expect(await run(lost.allocationId)).toBe("no_effect");
      jobs.length = 0;
      await tick();
      expect(jobs).not.toContainEqual(job);
    } finally {
      listed.mockRestore();
    }
  });
  it.each([0, 100])("retries an incomplete listing with %i items per page", async (count) => {
    const intent = await begin(await device());
    await pastFence(intent.allocationId);
    let pages = 0;
    const request = vi.spyOn(endpoint, "requestFor").mockImplementation(async () => ({
      status: 200,
      nextToken: String(++pages),
      body: Array.from({ length: count }, (_, n) => ({
        sandboxID: "s" + pages + "x" + n,
        metadata: { "capybara-sandbox-name": MARKERS.sandbox(intent.allocationId) },
      })),
    }));
    try {
      expect(await run(intent.allocationId)).toBe("retry");
      expect(await row(intent.allocationId)).toMatchObject({
        phase: "pending",
        reconcile_failures: 1,
      });
      expect(dues).toEqual([]);
    } finally {
      request.mockRestore();
    }
  });
  it("binds none of two matches: both handed to recovery, a create_multiple record (§10)", async () => {
    const intent = await begin(await device());
    const a = sandboxFor(intent.allocationId);
    const b = sandboxFor(intent.allocationId);
    await pastFence(intent.allocationId);
    expect(await run(intent.allocationId)).toBe("multiple");
    expect(await row(intent.allocationId)).toMatchObject({
      phase: "abandoned_unresolved",
      state: "retired",
      engine_resource_id: null,
    });
    const { rows: staged } = await sql<{ id: string }>`SELECT r.engine_resource_id AS id
 FROM capybara.device_cleanup_resources r JOIN capybara.device_cleanup_recovery c USING (key_version,digest)
 WHERE r.engine_resource_id IN (${a},${b}) ORDER BY 1`.execute(pool);
    expect(staged.map((s) => s.id)).toEqual([a, b].sort());
    const { rows: orphans } = await sql`SELECT reason FROM capybara.device_orphan_records
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
    expect(orphans).toEqual([{ reason: "create_multiple" }]);
  });

  it("never adopts a match made by another request", async () => {
    const intent = await begin(await device());
    sandboxFor(intent.allocationId, "another-template");
    await pastFence(intent.allocationId);
    expect(await run(intent.allocationId)).toBe("multiple");
    expect(await row(intent.allocationId)).toMatchObject({ state: "retired" });
  });

  it("backs off failed lookups and ends unresolved at the failure cap and the time cap", async () => {
    const intent = await begin(await device());
    await pastFence(intent.allocationId);
    fake.failNext({ method: "GET", path: /^\/v2\/sandboxes$/ }, 500, "down");
    jobs.length = 0;
    expect(await run(intent.allocationId)).toBe("retry");
    expect(await row(intent.allocationId)).toMatchObject({
      phase: "pending",
      reconcile_failures: 1,
    });
    const {
      rows: [wait],
    } = await sql<{ seconds: number }>`SELECT extract(epoch FROM retry_at-now())::float8 AS seconds
 FROM capybara.device_create_intents WHERE allocation_id=${intent.allocationId}`.execute(pool);
    expect(wait?.seconds).toBeGreaterThan(50);
    expect(wait?.seconds).toBeLessThanOrEqual(60);
    expect(jobs.at(-1)?.jobId).toMatch(/^device-create-reconcile-.+-\d+$/);
    // Still backing off: nothing runs.
    expect(await run(intent.allocationId)).toBe("early");
    for (let failure = 2; failure <= 20; failure++) {
      await sql`UPDATE capybara.device_create_intents SET retry_at=now()-interval '1 second'
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
      if (failure === 20) break;
      fake.failNext({ method: "GET", path: /^\/v2\/sandboxes$/ }, 500, "down");
      expect(await run(intent.allocationId)).toBe("retry");
    }
    fake.failNext({ method: "GET", path: /^\/v2\/sandboxes$/ }, 500, "down");
    expect(await run(intent.allocationId)).toBe("unresolved");
    expect(await row(intent.allocationId)).toMatchObject({
      phase: "abandoned_unresolved",
      state: "retired",
      reconcile_failures: 20,
    });
    const { rows } = await sql`SELECT reason FROM capybara.device_orphan_records
 WHERE allocation_id=${intent.allocationId}`.execute(pool);
    expect(rows).toEqual([{ reason: "create_unresolved" }]);

    const old = await begin(await device());
    await pastFence(old.allocationId, 169);
    expect(await run(old.allocationId)).toBe("unresolved");
    expect(await row(old.allocationId)).toMatchObject({ phase: "abandoned_unresolved" });
  });

  it("loses to a definite reply that settled first, and settles nothing twice", async () => {
    const intent = await begin(await device());
    const sandbox = sandboxFor(intent.allocationId);
    await withOrgScope(org, () => intent.claim());
    await withOrgScope(org, () => intent.record(sandbox));
    await pastFence(intent.allocationId);
    expect(await run(intent.allocationId)).toBe("settled");
    expect(await row(intent.allocationId)).toMatchObject({ phase: "identified", state: "bound" });
    await expect(withOrgScope(org, () => intent.record(sandbox))).rejects.toThrow();
  });
});
