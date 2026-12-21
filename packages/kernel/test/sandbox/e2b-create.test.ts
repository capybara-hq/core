import { randomUUID } from "node:crypto";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  deviceExecTag,
  PRIVATE_ENDPOINT_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import {
  type FakeE2BServer,
  prepareRlsTestDb,
  startFakeE2B,
  startTestPostgres,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { Agent } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { stopBinding } from "../../src/devices/grant-lifecycle.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { CloudRecovery } from "../../src/erasure/cloud-recovery.js";
import { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { CloudStaging } from "../../src/erasure/cloud-staging.js";
import { E2bCloudErasure } from "../../src/erasure/e2b-cloud-erasure.js";
import { E2bCreateReconcile } from "../../src/erasure/e2b-create-reconcile.js";
import { E2bInventory, E2bInventoryHost } from "../../src/erasure/e2b-inventory.js";
import { kernelE2bEndpoint } from "../../src/extensions/e2b-endpoint-host.js";
import type { DeviceCall } from "../../src/extensions/isolated/codecs/device-provider.js";
import { e2bCreateEngine } from "../../src/extensions/isolated/device-e2b-host.js";
import { resolveCloudCredentials } from "../../src/extensions/isolated/device-provider-credentials.js";
import type { ReviewedE2bConfig } from "../../src/extensions/isolated/e2b-config.js";
import { e2bDispatch } from "../../src/extensions/isolated/e2b-work.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import type { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import {
  CREATE_FENCE_MS,
  E2bCreateIntents,
  E2bCreateLock,
  E2bCreateRefusedError,
  E2bRouteLock,
} from "../../src/sandbox/e2b-create.js";
import { E2bMaintenance } from "../../src/sandbox/e2b-maintenance.js";
import { E2bMarkerLock, E2bMarkerSet, E2bMarkers } from "../../src/sandbox/e2b-markers.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import {
  DeviceStopHost,
  ProviderEmergencyStop,
} from "../../src/sandbox/provider-emergency-stop.js";
import { e2bTransport } from "../../src/sandbox/provider-transports/e2b.js";
import { AGENT_DIGEST } from "../../src/sandbox/provider-transports/e2b-agent.js";
import {
  E2bEndpoint,
  E2bEndpointError,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";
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
function conflict(id: string, domain: string | null) {
  rewrite = async (url, r) =>
    url.endsWith("/sandboxes/" + id)
      ? Response.json({ ...((await r.json()) as object), domain })
      : undefined;
}
const schedule = { due: async (_key: unknown, date: Date) => void dues.push(date) };
let configuredTemplate = TEMPLATE;
let configuredTimeout = 300;
const config = (): ReviewedE2bConfig => ({
  apiKey: fake.apiKey,
  apiUrl: `${API}/`,
  apiOrigin: API,
  domain: DOMAIN,
  template: configuredTemplate,
  timeoutSeconds: configuredTimeout,
  domainAllowlist: false,
});

beforeAll(async () => {
  [pg, fake] = await Promise.all([
    startTestPostgres(),
    startFakeE2B({
      templates: [TEMPLATE, "next"],
      supervisor: async (args: string[], input: Buffer) => {
        const body = JSON.parse(input.subarray(4).toString());
        if (
          body.agentDigest !== AGENT_DIGEST ||
          body.v !== 2 ||
          input.readUInt32BE() !== input.length - 4
        )
          throw new Error("bad frame");
        const value =
          args[0] === "kill"
            ? { killed: [], stopped: args.slice(1) }
            : args[0] === "harden"
              ? { hardened: true, incarnation: "one" }
              : args[0] === "version"
                ? { contract: 2, treeSha256: AGENT_DIGEST }
                : args[0] === "settle"
                  ? { incarnation: "one", swept: 0 }
                  : args[0] === "status"
                    ? { state: "running" }
                    : args[0] === "file.commit"
                      ? {}
                      : null;
        if (!value) throw new Error("bad verb");
        const data = Buffer.from(JSON.stringify({ ok: true, t: "result", value }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(data.length);
        return Buffer.concat([header, data]);
      },
    }),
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
        const target = new URL(String(url));
        const sb = target.hostname.match(/^49983-([a-z0-9]+)\./)?.[1];
        let response = sb
          ? await fetch(fake.url + target.pathname + target.search, {
              ...init,
              headers: { ...init?.headers, "e2b-sandbox-id": sb },
            })
          : await fetch(String(url).replace(API, fake.url), init);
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
  configuredTemplate = TEMPLATE;
  configuredTimeout = 300;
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
const waitForOutput = vi.fn(async (_ms: number, _signal: AbortSignal) => {});
const deps = () => ({
  idleMinutes: () => 10,
  waitForOutput,
  db: h.db,
  endpoint,
  deploymentId: () => DEPLOYMENT,
  create: intents,
});
const profile = { alias: TEMPLATE, templateID: "", timeout: 300 };
const templateID = () => fake.templates.get(TEMPLATE)?.templateID as string;
const begin = (
  deviceId: string,
  owner = org,
  call = bound(deviceId, owner),
  apiKey = fake.apiKey,
) =>
  withOrgScope(owner, () =>
    intents.begin({
      orgId: owner,
      deviceId,
      allocationId: call.generation,
      deploymentId: DEPLOYMENT,
      apiOrigin: API,
      domain: DOMAIN,
      apiKey,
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
    new E2bInventoryHost({ e2bEndpoint: () => endpoint }),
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

  it.each(["foreign.invalid", null])(
    "keeps a lost create pending on conflicting domain %j",
    async (domain) => {
      const c = bound(await device());
      await begin(c.deviceId, org, c);
      conflict(sandboxFor(c.generation), domain);
      await pastFence(c.generation);
      expect(await run(c.generation)).toBe("retry");
      expect(rewrite).toBeUndefined();
      expect(await row(c.generation)).toMatchObject({ phase: "pending", state: "reserved" });
    },
  );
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
    const retired = await begin(await device(), org, undefined, randomUUID());
    await pastFence(retired.allocationId);
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=(
      SELECT platform_version FROM capybara.device_create_intents WHERE allocation_id=${retired.allocationId})`.execute(
      pool,
    );
    await sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' WHERE allocation_id=${retired.allocationId}`.execute(
      pool,
    );
    const lost = await begin(await device());
    const frozen = await begin(await device());
    await pastFence(frozen.allocationId, 169);
    expect(await run(frozen.allocationId)).toBe("unresolved");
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
      expect(jobs.some((j) => j.jobId.endsWith(retired.allocationId))).toBe(false);
      const job = jobs.find((j) => j.jobId.endsWith(lost.allocationId));
      expect(jobs.some((j) => j.jobId.endsWith(frozen.allocationId))).toBe(true);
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
      expect(jobs.some((j) => j.jobId.endsWith(frozen.allocationId))).toBe(false);
      expect(await row(frozen.allocationId)).toMatchObject({ phase: "abandoned_unresolved" });
      await sql`UPDATE capybara.device_e2b_backstop SET retry_at=now() WHERE allocation_id=${frozen.allocationId}`.execute(
        pool,
      );
      jobs.length = 0;
      await tick();
      expect(jobs.some((j) => j.jobId.endsWith(frozen.allocationId))).toBe(true);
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

describe("E2B destroyByName", () => {
  const destroy = (call: BoundDeviceCall) =>
    withOrgScope(call.orgId, () =>
      e2bDispatch(
        deps(),
        { ...call, method: "destroyByName" },
        { method: "destroyByName", args: { name: `cap-device-${call.deviceId}`, fence: null } },
        config(),
        () => {},
        {},
      ),
    );
  it("creates and inspects using the reviewed domain when E2B omits the field", async () => {
    const call = bound(await device());
    await create(call);
    const id = (await row(call.generation))?.engine_resource_id as string;
    await destroy(call);
    expect(fake.sandboxes.get(id)?.state).toBe("paused");
  });
  it.each(["foreign.invalid", null, ""])(
    "refuses an explicit unreviewed domain %s on create and inspect",
    async (domain) => {
      const call = bound(await device());
      await create(call);
      const id = (await row(call.generation))?.engine_resource_id as string;
      const altered = async (r: Response) =>
        Response.json({ ...((await r.json()) as object), domain }, { status: r.status });
      rewrite = async (url, r) => (url.endsWith("/sandboxes/" + id) ? altered(r) : undefined);
      await expect(destroy(call)).rejects.toThrow();
      expect(fake.sandboxes.get(id)?.state).toBe("running");
      rewrite = async (url, r) => (url.endsWith("/v2/sandboxes") ? altered(r) : undefined);
      const other = bound(await device());
      await expect(create(other)).rejects.toThrow();
      expect((await row(other.generation))?.phase).toBe("pending");
    },
  );
  it("does nothing without a record, closes before cold pause and accepts repeat and absent calls", async () => {
    const call = bound(await device());
    await destroy(call);
    expect(fake.calls).toEqual([]);
    await create(call);
    const id = (await row(call.generation))?.engine_resource_id as string;
    fake.calls.length = 0;
    await destroy(call);
    await destroy(call);
    expect(fake.calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual([
      `/sandboxes/${id}/network`,
      `/sandboxes/${id}/pause`,
    ]);
    expect(fake.sandboxes.get(id)?.pausedWithMemory).toBe(false);
    await fake.removeSandbox(id);
    await destroy(call);
    expect(fake.calls.at(-1)?.path).toBe(`/sandboxes/${id}`);
  });
  it("rejects a stale binding, an untrusted 404 and a foreign marker before changing the VM", async () => {
    const call = bound(await device());
    await create(call);
    fake.calls.length = 0;
    await expect(destroy({ ...call, generation: randomUUID() })).rejects.toThrow();
    await expect(destroy({ ...call, deviceId: await device() })).rejects.toThrow();
    rewrite = async (url) =>
      url.includes("/sandboxes/") ? new Response(null, { status: 404 }) : undefined;
    await expect(destroy(call)).rejects.toThrow();
    rewrite = async (url, r) =>
      url.includes("/sandboxes/")
        ? Response.json({ ...((await r.json()) as object), metadata: {} })
        : undefined;
    await expect(destroy(call)).rejects.toThrow();
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("isolated lifecycle", () => {
  const rules = { writeRoots: "instance", publicNetwork: "open", privateHosts: [] } as const;
  const tag = "01d1a949-e568-7000-8000-000000000007";
  const run = (
    call: BoundDeviceCall,
    method: DeviceCall["method"],
    args: unknown,
    secureInput?: () => string,
  ) =>
    withOrgScope(call.orgId, () =>
      e2bDispatch(
        deps(),
        { ...call, method },
        { method, args } as DeviceCall,
        config(),
        () => {},
        secureInput ? { secureInput } : {},
      ),
    );
  function agent() {
    return vi.spyOn(endpoint, "runAgent").mockImplementation(async (_pin, _id, [verb], frame) => {
      const data = JSON.parse(frame.subarray(4).toString());
      expect(data.agentDigest).toBe(AGENT_DIGEST);
      switch (verb) {
        case "harden":
          return { hardened: true, incarnation: "one" };
        case "version":
          return { contract: 2, treeSha256: AGENT_DIGEST };
        case "settle":
          return { incarnation: "one", swept: 0 };
        case "kill":
          return { killed: [], stopped: [] };
        case "kill.all":
          return { matched: 1, remaining: 0 };
        case "file.read":
          return { bytes: "YQ==", truncated: false };
        case "exec":
        case "background.start":
          return { accepted: true, startedAt: "2026-12-19T00:00:00.000Z" };
        case "status":
          return { state: "exited", exitCode: 0 };
        case "tail":
          return {
            chunks: [{ stream: "stdout", text: "ok" }],
            next: 2,
            done: true,
            truncated: false,
          };
        default:
          throw new Error("unexpected verb");
      }
    });
  }
  async function instance() {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const vm = fake.sandboxes.get(id);
    if (!vm) throw new Error("Missing sandbox");
    return { call: { ...c, instanceId: id }, h: { id, networkFence: { token: 4 } }, vm };
  }
  it("pins the template across work, pause and restart while new creates switch", async () => {
    const { call, h, vm } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      configuredTemplate = "next";
      await run(call, "readFile", { h, rules, path: "/workspace/a", maxBytes: 2 });
      await run(call, "suspend", { h });
      expect(vm.state).toBe("paused");
      await run(call, "resume", { h, rules });
      expect(vm.state).toBe("running");
      expect(vm.templateID).toBe(templateID());
      expect((await instance()).vm.templateID).toBe(fake.templates.get("next")?.templateID);
    } finally {
      spy.mockRestore();
    }
  });
  it("keeps working after the configured timeout changes", async () => {
    const { call, h, vm } = await instance();
    const spy = agent();
    try {
      configuredTimeout = 3600;
      await run(call, "resume", { h, rules });
      await run(call, "readFile", { h, rules, path: "/workspace/a", maxBytes: 2 });
      expect(vm.timeout).toBe(3600);
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    "missing",
    "repointed",
    "transient",
    "public",
    "building",
    "unrecorded",
    "mismatched VM",
  ])("allows stops but refuses work and boot with a %s template pin", async (mode) => {
    const { call, h, vm } = await instance();
    const other = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      await withOrgScope(org, () => intents.admitTag(call, tag));
      if (mode === "unrecorded") {
        await pool.transaction().execute(async (tx) => {
          await sql`ALTER TABLE capybara.device_provider_allocations DISABLE TRIGGER guard_device_provider_allocation`.execute(
            tx,
          );
          await sql`UPDATE capybara.device_provider_allocations SET e2b_template_alias=NULL,e2b_template_id=NULL,e2b_timeout_seconds=NULL WHERE org_id=${org}`.execute(
            tx,
          );
          await sql`ALTER TABLE capybara.device_provider_allocations ENABLE TRIGGER guard_device_provider_allocation`.execute(
            tx,
          );
        });
      }
      if (mode === "mismatched VM") {
        vm.templateID = "foreign";
        other.vm.templateID = "foreign";
      }
      for (const method of ["resume", "readFile"] as const) {
        if (mode === "missing" || mode === "transient")
          fake.failNext(
            { method: "GET", path: /^\/templates\/aliases\// },
            mode === "missing" ? 404 : 503,
            "unavailable",
          );
        if (["repointed", "public", "building"].includes(mode))
          rewrite = async (url) =>
            url.endsWith(`/templates/aliases/${TEMPLATE}`)
              ? Response.json({
                  templateID: mode === "repointed" ? "other" : templateID(),
                  public: mode === "public",
                  status: mode === "building" ? "building" : "ready",
                })
              : undefined;
        await expect(
          run(call, method, { h, rules, path: "/workspace/a", maxBytes: 2 }),
        ).rejects.toMatchObject({
          name: "E2bTemplatePinError",
          code: "e2b_template_pin",
        });
      }
      fake.calls.length = 0;
      spy
        .mockResolvedValueOnce({ contract: 2, treeSha256: AGENT_DIGEST })
        .mockResolvedValueOnce({ stopped: [tag], killed: [tag] });
      expect(await run(call, "kill", { h, tags: [tag] })).toEqual({
        stopped: [tag],
        killed: [tag],
      });
      await run(call, "suspend", { h });
      expect(vm.state).toBe("paused");
      await run(other.call, "destroy", { h: other.h, fence: null });
      expect(other.vm.state).toBe("paused");
      const name = `cap-device-${call.deviceId}`;
      await run(call, "destroyByName", { name, fence: null });
      await run(call, "destroyFileSystemByName", { name });
      await run(other.call, "destroyFileSystem", { fileSystem: { id: other.h.id } });
      expect(fake.sandboxes.has(h.id)).toBe(false);
      expect(fake.sandboxes.has(other.h.id)).toBe(false);
      expect(fake.calls.some((c) => c.path.startsWith("/templates/"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  it("rejects incomplete, malformed or non-E2B template pins independently of the guard", async () => {
    const { call } = await instance();
    for (const change of [
      sql`e2b_template_alias=NULL`,
      sql`e2b_template_id=NULL`,
      sql`e2b_timeout_seconds=NULL`,
      sql`e2b_template_alias='../other'`,
      sql`e2b_template_id='bad/id'`,
      sql`e2b_timeout_seconds=59`,
      sql`provider='device-docker'`,
    ]) {
      await expect(
        pool.transaction().execute(async (tx) => {
          await sql`ALTER TABLE capybara.device_provider_allocations DISABLE TRIGGER guard_device_provider_allocation`.execute(
            tx,
          );
          await sql`UPDATE capybara.device_provider_allocations SET ${change} WHERE allocation_id=${call.generation}`.execute(
            tx,
          );
          throw new Error("Invalid pin accepted");
        }),
      ).rejects.toMatchObject({ constraint: "device_provider_allocations_e2b_profile" });
    }
  });
  it("pins the template columns immutably", async () => {
    const { call } = await instance();
    for (const column of ["e2b_template_alias", "e2b_template_id", "e2b_timeout_seconds"])
      await expect(
        sql`UPDATE capybara.device_provider_allocations SET ${sql.id(column)}=NULL WHERE allocation_id=${call.generation}`.execute(
          pool,
        ),
      ).rejects.toThrow("Cannot rebind a device allocation");
  });
  it("keeps the vendor timeout beyond idle suspend on create, connect and ordinary activity", async () => {
    const { call, h, vm } = await instance();
    expect(vm.timeout).toBeGreaterThan(600);
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      expect(fake.calls.find((c) => c.path.endsWith("/connect"))?.body).toMatchObject({
        timeout: vm.timeout,
      });
      vm.timeout = 1;
      await run(call, "readFile", { h, rules, path: "/workspace/a", maxBytes: 2 });
      expect(vm.timeout).toBeGreaterThan(600);
    } finally {
      spy.mockRestore();
    }
  });
  it("does not certify a vendor pause and closes immediately after cold connect before any other call", async () => {
    const { call, h, vm } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      expect(vm.network).toMatchObject({ allow_internet_access: true });
      vm.state = "paused";
      await run(call, "suspend", { h });
      const { rows } =
        await sql`SELECT policy FROM capybara.device_e2b_network WHERE org_id=${org}`.execute(pool);
      expect(rows).toEqual([{ policy: null }]);
      fake.calls.length = 0;
      await run(call, "resume", { h, rules });
      const i = fake.calls.findIndex((c) => c.path.endsWith("/connect"));
      expect(i).toBeGreaterThanOrEqual(0);
      expect(fake.calls[i + 1]).toMatchObject({
        method: "PUT",
        path: "/sandboxes/" + h.id + "/network",
        body: { allow_internet_access: false },
      });
      await run(call, "suspend", { h });
      await run(call, "suspend", { h });
      expect(
        (
          await sql`SELECT policy FROM capybara.device_e2b_network WHERE org_id=${org}`.execute(
            pool,
          )
        ).rows,
      ).toEqual([{ policy: "closed:" + call.generation }]);
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses a cold boot that swept processes without opening the network", async () => {
    const { call, h, vm } = await instance();
    vm.state = "paused";
    vm.network = { allow_internet_access: true };
    const spy = agent().mockResolvedValueOnce({ incarnation: "one", swept: 1 });
    try {
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      expect(vm.network).toEqual({ allow_internet_access: false });
      expect(spy.mock.calls.map((c) => c[2][0])).toEqual(["settle"]);
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
  it("preserves verified state on a transient version wire failure but rejects a definite mismatch", async () => {
    const { call, h } = await instance();
    const spy = agent();
    const read = () => run(call, "readFile", { h, rules, path: "/workspace/a", maxBytes: 2 });
    try {
      await run(call, "resume", { h, rules });
      spy.mockRejectedValueOnce(new E2bEndpointError("wire"));
      await expect(read()).rejects.toThrow();
      await expect(read()).resolves.toMatchObject({ data: Uint8Array.of(97) });
      spy.mockResolvedValueOnce({ contract: 2, treeSha256: "other" });
      await expect(read()).rejects.toThrow();
      await expect(read()).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
  it("checks the version and rejects incomplete kill receipts for known commands", async () => {
    const { call, h } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      await withOrgScope(org, () => intents.admitTag(call, tag));
      spy.mockClear();
      await expect(run(call, "kill", { h, tags: [tag] })).rejects.toThrow();
      expect(spy.mock.calls.map((c) => c[2][0])).toEqual(["version", "kill"]);
      spy
        .mockResolvedValueOnce({ contract: 2, treeSha256: AGENT_DIGEST })
        .mockResolvedValueOnce({ stopped: [tag], killed: [tag] });
      await expect(run(call, "kill", { h, tags: [tag] })).resolves.toEqual({
        stopped: [tag],
        killed: [tag],
      });
    } finally {
      spy.mockRestore();
    }
  });
  it("does not store unknown command stops even in a full batch", async () => {
    const { call, h } = await instance();
    const tags = Array.from(
      { length: 1000 },
      (_, i) => "01800000-0000-7000-8000-" + String(i).padStart(12, "0"),
    );
    await expect(run(call, "kill", { h, tags })).rejects.toThrow();
    expect(await withOrgScope(org, () => intents.stoppedTags(call))).toEqual([]);
  });
  it("bounds stop replay at settle and rejects a delayed command below the retained watermark", async () => {
    const { call, h } = await instance();
    await sql`INSERT INTO capybara.device_e2b_network(org_id,device_id) VALUES(${org},${call.deviceId})`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.device_e2b_tags(org_id,device_id,tag,stopped)
      SELECT ${org},${call.deviceId},'01800000-' || lpad(to_hex(i),4,'0') || '-7000-8000-000000000000', true FROM generate_series(1,4100) i`.execute(
      pool,
    );
    const spy = agent();
    const send = spy.getMockImplementation();
    if (!send) throw new Error("No agent");
    spy.mockImplementation(async (...args) =>
      args[2][0] === "kill" ? { stopped: args[2].slice(1), killed: [] } : send(...args),
    );
    try {
      await run(call, "resume", { h, rules });
      expect(
        spy.mock.calls.filter((c) => c[2][0] === "kill").reduce((n, c) => n + c[2].length - 1, 0),
      ).toBe(4096);
      expect(await withOrgScope(org, () => intents.stoppedTags(call))).toHaveLength(4096);
      await expect(
        withOrgScope(org, () => intents.admitTag(call, "01800000-0001-7000-8000-000000000000")),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
  it("classifies a files endpoint 404 as a wire failure", async () => {
    const { call, h } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      rewrite = async (url) =>
        new URL(url).pathname === "/files"
          ? Response.json({ code: 404, message: "unsupported" }, { status: 404 })
          : undefined;
      await expect(
        run(call, "writeFile", { h, rules, path: "/workspace/out", bytes: Uint8Array.of(1) }),
      ).rejects.toMatchObject({ reason: "wire" });
    } finally {
      rewrite = undefined;
      spy.mockRestore();
    }
  });
  it("inspects the sandbox once per status poll after version verification", async () => {
    const { call, h } = await instance();
    await run(call, "resume", { h, rules });
    fake.calls.length = 0;
    await expect(run(call, "backgroundStatus", { h, tag })).resolves.toEqual({ state: "running" });
    // Version retains three independent checks. Status reuses the access token
    // within the poll and still checks the allocation before and after input.
    expect(
      fake.calls.filter((c) => c.method === "GET" && c.path === "/sandboxes/" + h.id),
    ).toHaveLength(5);
  });
  it("backs off empty output polls, caps the delay and resets after progress", async () => {
    const { call, h } = await instance();
    const spy = agent();
    const send = spy.getMockImplementation();
    if (!send) throw new Error("No agent");
    let polls = 0;
    spy.mockImplementation(async (...args) => {
      if (args[2][0] !== "tail") return send(...args);
      polls++;
      return { chunks: [], next: polls >= 8 ? 1 : 0, done: polls === 10, truncated: false };
    });
    try {
      await run(call, "resume", { h, rules });
      waitForOutput.mockClear();
      await run(call, "exec", {
        h,
        req: { tag, command: "true", rules, maxOutputBytes: 100, timeoutMs: 30000 },
      });
      expect(waitForOutput.mock.calls.map((c) => c[0])).toEqual([
        250, 500, 1000, 2000, 4000, 5000, 5000, 250,
      ]);
    } finally {
      spy.mockRestore();
    }
  });
  it("bounds host uploads independently of a local machine socket", async () => {
    const { deviceWriteLimit } = await import("../../src/extensions/isolated/revision.js");
    expect(deviceWriteLimit("device-local")).toBe(0);
    expect(deviceWriteLimit("device-e2b")).toBe(8 * 1024 * 1024);
  });
  it("kills on both sides of recovery after a writer loses its lease", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      await withOrgScope(org, () => intents.reserveNetwork(call, 4));
      await sql`UPDATE capybara.device_e2b_network SET expires_at=now() WHERE org_id=${org}`.execute(
        pool,
      );
      spy.mockClear();
      await run(call, "resume", { h, rules });
      expect(spy.mock.calls.filter((c) => c[2][0] === "kill.all")).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
  it("streams v2 verbs through envd and uploads binary input only to root staging", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 1 } };
    await run(call, "resume", { h, rules });
    await run(call, "writeFile", {
      h,
      path: "/workspace/private-file",
      bytes: Uint8Array.of(0, 255),
      rules,
    });
    const upload = fake.calls.find((c) => c.path === "/files");
    expect(upload?.query.username).toBe("root");
    expect(upload?.query.path).toMatch(/^\/var\/lib\/capybara\/root\/staging\/[a-f0-9-]{36}$/);
    expect(fake.calls.filter((c) => c.path.endsWith("/StreamInput"))).toHaveLength(5);
    expect(JSON.stringify(fake.calls)).not.toContain("private-file");
  });
  it("opens the instance credential for a file system reservation", async () => {
    const c = bound(await device());
    await withOrgScope(org, async () => {
      const engine = await e2bCreateEngine(deps(), c, config());
      await expect(
        resolveCloudCredentials({ ...c, method: "createFileSystem" }, engine, credentials),
      ).resolves.toMatchObject({ kind: "device-e2b" });
    });
  });
  it("replays paused tombstones on resume and refuses an incomplete receipt", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const h = { id, networkFence: { token: 1 } };
    const call = { ...c, instanceId: id };
    const spy = agent();
    try {
      await withOrgScope(org, () => intents.admitTag(call, tag));
      await run(call, "suspend", { h });
      await run(call, "kill", { h, tags: [tag] });
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      expect(spy.mock.calls.at(-1)?.[2]).toEqual(["kill", tag]);
    } finally {
      spy.mockRestore();
    }
  });
  // The pinned P2 sub_settle and its helpers start no non-root process. Review that
  // property again when changing the tree, before accepting a new digest here.
  it("pins the supervisor reviewed for root-only settle without a user process", () => {
    expect(AGENT_DIGEST).toBe("589f5fdb82ab0db3dd84fbdf914a96c32f6da3ba77c55e84bea7581edbb6fd67");
  });
  it("keeps the network closed through root-only settle, harden and version on create and every resume", async () => {
    const call = bound(await device());
    const fs = (await run(call, "createFileSystem", { name: "cap-device-" + call.deviceId })) as {
      id: string;
    };
    const h = { id: fs.id, networkFence: { token: 2 } };
    const active = { ...call, instanceId: h.id };
    for (const phase of ["create", "running resume", "cold resume"]) {
      if (phase === "cold resume") await run(active, "suspend", { h });
      const index = fake.calls.length;
      if (phase === "create")
        await expect(
          run(active, "create", { fileSystem: fs, fence: { token: 1 }, rules }),
        ).resolves.toEqual({ id: h.id });
      else await expect(run(active, "resume", { h, rules })).resolves.toBe("resumed");
      const events = fake.calls.slice(index).flatMap((c) => {
        if (c.method === "PUT")
          return [
            (c.body as { allow_internet_access: boolean }).allow_internet_access
              ? "open"
              : "closed",
          ];
        if (c.path.endsWith("/Start")) {
          const { process } = c.body as { process: { cmd: string; args: string[] } };
          expect(process.cmd).toBe("/opt/cap/supervisor");
          return [[c.user, ...process.args].join(" ")];
        }
        return [];
      });
      expect(events, phase).toEqual([
        "closed",
        "root settle",
        "root harden",
        "root version",
        "open",
      ]);
    }
    expect(fake.calls.filter((c) => c.path === "/v2/sandboxes")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.path.endsWith("/connect")).at(-1)?.body).toMatchObject({
      memory: false,
    });
    await run(active, "destroyFileSystem", { fileSystem: fs });
    expect(fake.sandboxes.has(h.id)).toBe(false);
  });
  it("keeps both kill barriers when a running resume narrows policy", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      spy.mockClear();
      await run(call, "resume", { h, rules: { ...rules, publicNetwork: { allowlist: [] } } });
      expect(spy.mock.calls.map((c) => c[2][0])).toEqual([
        "settle",
        "harden",
        "version",
        "kill.all",
        "kill.all",
      ]);
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses non-root exec before the first hardening without starting any process", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await expect(
        run({ ...c, instanceId: id }, "exec", {
          h,
          req: { tag, command: "true", rules, maxOutputBytes: 100, timeoutMs: 1000 },
        }),
      ).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it.each(["harden", "version", "incarnation"])(
    "keeps the incarnation unusable after failed %s even across dispatches",
    async (failure) => {
      const c = bound(await device());
      await create(c);
      const id = (await row(c.generation))?.engine_resource_id as string;
      const call = { ...c, instanceId: id };
      const h = { id, networkFence: { token: 4 } };
      const spy = agent();
      try {
        const send = spy.getMockImplementation();
        if (!send) throw new Error("Missing supervisor");
        spy.mockImplementation(async (...args) => {
          const verb = args[2][0];
          if (verb === "harden" && failure === "incarnation")
            return { hardened: true, incarnation: "other" };
          if (verb === failure)
            return verb === "harden"
              ? { hardened: false, incarnation: "one" }
              : { contract: 2, treeSha256: "wrong" };
          return send(...args);
        });
        await expect(run(call, "resume", { h, rules })).rejects.toThrow();
        expect(fake.sandboxes.get(id)?.network).toEqual({ allow_internet_access: false });
        spy.mockImplementation(send).mockClear();
        await expect(
          run(call, "exec", {
            h,
            req: { tag, command: "true", rules, maxOutputBytes: 100, timeoutMs: 1000 },
          }),
        ).rejects.toThrow();
        await expect(run(call, "resume", { h, rules })).rejects.toThrow();
        expect(spy).not.toHaveBeenCalled();
        await run(call, "suspend", { h });
        await expect(run(call, "resume", { h, rules })).resolves.toBe("resumed");
      } finally {
        spy.mockRestore();
      }
    },
  );
  it("does not mistake an ordinary file failure for an unusable incarnation", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      const read = () => run(call, "readFile", { h, path: "/workspace/a", rules, maxBytes: 2 });
      spy
        .mockResolvedValueOnce({ contract: 2, treeSha256: AGENT_DIGEST })
        .mockRejectedValueOnce(new Error("File unavailable"));
      await expect(read()).rejects.toThrow("File unavailable");
      await expect(read()).resolves.toMatchObject({ data: Uint8Array.of(97) });
    } finally {
      spy.mockRestore();
    }
  });
  it("leaves a failed hardening blocked after writer expiry", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      spy
        .mockResolvedValueOnce({ incarnation: "one", swept: 0 })
        .mockImplementationOnce(async () => {
          await sql`UPDATE capybara.device_e2b_network SET expires_at=now() WHERE org_id=${org} AND device_id=${call.deviceId}`.execute(
            pool,
          );
          return { hardened: false };
        });
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      spy.mockClear();
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses private hosts, stale policies and restricted exec writes", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      await expect(
        run(call, "resume", { h: { ...h, networkFence: { token: 3 } }, rules }),
      ).rejects.toThrow();
      await expect(
        run(call, "resume", { h, rules: { ...rules, privateHosts: ["local"] } }),
      ).rejects.toThrow();
      await expect(
        run(call, "exec", {
          h,
          req: { tag, command: "true", rules: { ...rules, writeRoots: [] } },
        }),
      ).rejects.toThrow();
      expect(spy.mock.calls.some((c) => c[2][0] === "exec")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  it("checks connect against the allocation route even when the current config changes", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const h = { id, networkFence: { token: 1 } };
    const spy = agent();
    try {
      const domain = "foreign.invalid";
      rewrite = async (url, r) =>
        url.endsWith("/connect")
          ? Response.json({ ...((await r.json()) as object), domain })
          : undefined;
      await expect(
        withOrgScope(org, () =>
          e2bDispatch(
            deps(),
            { ...c, instanceId: id, method: "resume" },
            { method: "resume", args: { h, rules: { ...rules, privateHosts: [] } } },
            { ...config(), domain },
            () => {},
            {},
          ),
        ),
      ).rejects.toThrow();
      expect(rewrite).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it.each([{ domain: "foreign.invalid" }, { envdAccessToken: "another" }])(
    "refuses changed connect evidence before any root verb (%j)",
    async (override) => {
      const c = bound(await device());
      await create(c);
      const id = (await row(c.generation))?.engine_resource_id as string;
      const h = { id, networkFence: { token: 1 } };
      const spy = agent();
      try {
        rewrite = async (url, r) =>
          url.endsWith("/connect")
            ? Response.json({ ...((await r.json()) as object), ...override })
            : undefined;
        await expect(run({ ...c, instanceId: id }, "resume", { h, rules })).rejects.toThrow();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );
  it("does not treat a network route 404 as proof the VM disappeared", async () => {
    const c = bound(await device());
    await create(c);
    rewrite = async (url) =>
      url.endsWith("/network")
        ? Response.json({ code: 404, message: "no route" }, { status: 404 })
        : undefined;
    await expect(
      run(c, "destroyByName", { name: "cap-device-" + c.deviceId, fence: null }),
    ).rejects.toThrow();
  });
  it.each([404, 409])(
    "refuses network PUT %i if the VM pauses immediately after connect",
    async (status) => {
      const { call, h, vm } = await instance();
      const spy = agent();
      let observed: number | undefined;
      try {
        rewrite = async (url, response) => {
          if (url.endsWith("/connect")) vm.state = "paused";
          if (url.endsWith("/network")) {
            observed = response.status;
            if (status === 409)
              return Response.json({ code: 409, message: "Sandbox changing state" }, { status });
          }
          return undefined;
        };
        await expect(run(call, "resume", { h, rules })).rejects.toMatchObject({ code: "refused" });
        expect(observed).toBe(404);
        expect(fake.calls.at(-1)?.method).toBe("PUT");
        expect(spy).not.toHaveBeenCalled();
      } finally {
        rewrite = undefined;
        spy.mockRestore();
      }
    },
  );
  it("checks sandbox details immediately after each PUT, never GET network", async () => {
    const { call, h } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      const writes = fake.calls.filter((c) => c.method === "PUT");
      expect(writes).toHaveLength(2);
      for (const write of writes)
        expect(fake.calls[fake.calls.indexOf(write) + 1]).toMatchObject({
          method: "GET",
          path: "/sandboxes/" + h.id,
        });
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    ["wrong switch", { allowInternetAccess: true }],
    ["missing switch", { allowInternetAccess: undefined }],
    ["no network", { network: undefined }],
    ["unexpected destinations", { network: { allowOut: ["example.com"] } }],
    ["unexpected proxy", { network: { egressProxy: { address: "example.com" } } }],
    ["unexpected rules", { network: { rules: { "example.com": [] } } }],
    ["unknown field", { network: { newPolicy: true } }],
    ["different sandbox", { sandboxID: "another" }],
    ["different owner", { metadata: {} }],
    ["paused", { state: "paused" }],
  ] as const)("refuses %s on close readback before any root verb", async (_, change) => {
    const { call, h } = await instance();
    const spy = agent();
    try {
      rewrite = async (url, r) =>
        url.endsWith("/sandboxes/" + h.id) && fake.calls.at(-2)?.method === "PUT"
          ? Response.json({ ...((await r.json()) as object), ...change })
          : undefined;
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      rewrite = undefined;
      spy.mockRestore();
    }
  });
  it("disables internet when narrowing open to an allowlist without a reboot", async () => {
    const { call, h, vm } = await instance();
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      expect(vm.allowInternetAccess).toBe(true);
      fake.calls.length = 0;
      const scoped = { ...rules, privateHosts: [], publicNetwork: { allowlist: ["example.com"] } };
      await withOrgScope(org, () =>
        e2bDispatch(
          deps(),
          { ...call, method: "readFile" },
          { method: "readFile", args: { h, path: "/workspace/a", maxBytes: 2, rules: scoped } },
          { ...config(), domainAllowlist: true },
          () => {},
          {},
        ),
      );
      expect(fake.calls.some((c) => c.path.endsWith("/connect"))).toBe(false);
      expect(vm.allowInternetAccess).toBe(false);
      expect(fake.calls.find((c) => c.method === "PUT")?.body).toMatchObject({
        allow_internet_access: false,
        allowOut: ["example.com"],
        dnsServers: ["8.8.8.8"],
      });
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    ["exact", undefined],
    ["extra destination", { allowOut: ["example.com", "other.invalid"] }],
    ["changed switch", { allowInternetAccess: true }],
    ["missing DNS", { dnsServers: undefined }],
    ["extra DNS", { dnsServers: ["8.8.8.8", "8.8.4.4"] }],
    ["different DNS", { dnsServers: ["8.8.4.4"] }],
  ] as const)("matches exact allowlist evidence (%s)", async (_, override) => {
    const { call, h, vm } = await instance();
    const spy = agent();
    const scopedRules = {
      ...rules,
      privateHosts: [],
      publicNetwork: { allowlist: ["example.com"] },
    };
    try {
      if (override)
        rewrite = async (url, r) => {
          if (
            !url.endsWith("/sandboxes/" + h.id) ||
            fake.calls.at(-2)?.method !== "PUT" ||
            !(fake.calls.at(-2)?.body as { allowOut?: string[] } | undefined)?.allowOut
          )
            return;
          const detail = (await r.json()) as { network: object };
          return Response.json(
            "allowInternetAccess" in override
              ? { ...detail, ...override }
              : { ...detail, network: { ...detail.network, ...override } },
          );
        };
      const started = withOrgScope(org, () =>
        e2bDispatch(
          deps(),
          { ...call, method: "resume" },
          { method: "resume", args: { h, rules: scopedRules } },
          { ...config(), domainAllowlist: true },
          () => {},
          {},
        ),
      );
      if (override) await expect(started).rejects.toThrow();
      else {
        await expect(started).resolves.toBe("resumed");
        expect(vm.network).toMatchObject({ dnsServers: ["8.8.8.8"] });
      }
    } finally {
      rewrite = undefined;
      spy.mockRestore();
    }
  });
  it("refuses an open readback that lost the denied ranges", async () => {
    const { call, h } = await instance();
    const spy = agent();
    try {
      rewrite = async (url, r) =>
        url.endsWith("/sandboxes/" + h.id) &&
        fake.calls.at(-2)?.method === "PUT" &&
        (fake.calls.at(-2)?.body as { allow_internet_access: boolean } | undefined)
          ?.allow_internet_access
          ? Response.json({ ...((await r.json()) as object), network: {} })
          : undefined;
      await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      expect(spy.mock.calls.some((c) => c[2][0] === "version")).toBe(true);
    } finally {
      rewrite = undefined;
      spy.mockRestore();
    }
  });
  it("rejects an invalid service id without sending, and rejects a lost writer before applying a policy", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      fake.calls.length = 0;
      await expect(run(call, "serviceStatus", { h, name: "demo" })).rejects.toThrow();
      for (const extra of [{ route: {} }, { admission: {} }])
        await expect(
          run(call, "serviceRequest", {
            h,
            name: "demo.echo",
            body: new Uint8Array(),
            timeoutMs: 100,
            ...extra,
          }),
        ).rejects.toThrow();
      await expect(
        run(call, "ensureService", { h, spec: { name: "demo.echo" }, rules, placement: {} }),
      ).rejects.toThrow();
      expect(fake.calls).toHaveLength(0);
      await run(call, "resume", { h, rules });
      fake.calls.length = 0;
      spy.mockImplementationOnce(async () => {
        await sql`UPDATE capybara.device_e2b_network SET expires_at=now() WHERE org_id=${org}`.execute(
          pool,
        );
        return { incarnation: "one", swept: 0 };
      });
      await expect(
        run(call, "resume", { h, rules: { ...rules, publicNetwork: { allowlist: [] } } }),
      ).rejects.toThrow();
      expect(fake.calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([
        { allow_internet_access: false },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
  it("accepts empty command input on background starts and keeps the bytes out of argv", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      const req = {
        tag,
        command: "true",
        rules,
        maxOutputBytes: 100,
        timeoutMs: 1000,
        background: {
          outputPath: "/workspace/out",
          retainUntilMs: Date.now() + 60000,
          taskId: "bt_aaaaaa",
        },
      };
      await run(call, "resume", { h, rules });
      await run(call, "startBackground", { h, req }, () => "");
      const start = spy.mock.calls.find((c) => c[2][0] === "background.start");
      expect(start?.[2]).toEqual(["background.start", tag]);
      expect(JSON.parse(start?.[3].subarray(4).toString() ?? "{}").stdin).toBe("");
      expect(await run(call, "backgroundStatus", { h, tag })).toMatchObject({ state: "exited" });
      expect(
        await run(call, "backgroundTail", { h, tag, fromByte: 0, maxBytes: 64 }),
      ).toMatchObject({ stdout: "ok", nextByte: 2 });
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses non-root output polling after a concurrent resume fails verification", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      const publish = intents.publishNetwork.bind(intents);
      const hook = vi.spyOn(intents, "publishNetwork").mockImplementationOnce(async (...args) => {
        await publish(...args);
        spy
          .mockResolvedValueOnce({ incarnation: "one", swept: 0 })
          .mockResolvedValueOnce({ hardened: false });
        await expect(run(call, "resume", { h, rules })).rejects.toThrow();
      });
      try {
        const req = { tag, command: "true", rules, maxOutputBytes: 100, timeoutMs: 1000 };
        await expect(run(call, "exec", { h, req })).rejects.toThrow();
        expect(spy.mock.calls.some((c) => c[2][0] === "tail")).toBe(false);
      } finally {
        hook.mockRestore();
      }
    } finally {
      spy.mockRestore();
    }
  });
  it("narrows around kill.all, delivers command input in the agent frame, and never resumes for kill", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const call = { ...c, instanceId: id };
    const h = { id, networkFence: { token: 4 } };
    const spy = agent();
    try {
      await run(call, "resume", { h, rules });
      spy.mockClear();
      const closed = { ...rules, publicNetwork: { allowlist: [] } };
      await expect(
        run(call, "readFile", { h, path: "/workspace/a", rules: closed, maxBytes: 2 }),
      ).resolves.toEqual({ data: Uint8Array.of(97), truncated: false });
      expect(spy.mock.calls.filter((c) => c[2][0] === "kill.all")).toHaveLength(2);
      const req = { tag, command: "true", rules: closed, maxOutputBytes: 100, timeoutMs: 1000 };
      const send = spy.getMockImplementation();
      if (!send) throw new Error("Missing supervisor adapter");
      spy.mockImplementation(async (...args) => {
        if (args[2][0] === "exec" || args[2][0] === "tail")
          await expect(intents.reserveNetwork(call, 5)).rejects.toThrow("writer unavailable");
        return send(...args);
      });
      await expect(run(call, "exec", { h, req }, () => "secret")).resolves.toMatchObject({
        stdout: "ok",
        exitCode: 0,
      });
      const cmd = spy.mock.calls.find((c) => c[2][0] === "exec");
      expect(cmd?.[2]).toEqual(["exec", tag]);
      expect(JSON.parse(cmd?.[3].subarray(4).toString() ?? "{}")).toMatchObject({
        stdin: "c2VjcmV0",
      });
      await run(call, "suspend", { h });
      fake.calls.length = 0;
      await run(call, "kill", { h, tags: [tag] });
      expect(fake.calls.some((c) => c.path.endsWith("/connect"))).toBe(false);
      await expect(run(call, "exec", { h, req })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("E2B terminal recovery", () => {
  const worker = () =>
    new CloudRecovery(
      h.db,
      h.txHost,
      keys,
      schedule as unknown as CloudSchedule,
      new DeviceCleanupAllowance(),
      new E2bCloudErasure(h.db, markers, { e2bEndpoint: () => endpoint }),
    );
  async function erase() {
    await sql`UPDATE capybara.orgs SET deleted_at=now()-interval '60 days' WHERE id=${org}`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.data_erasure_requests(kind,target_id,org_id,stage) VALUES ('org',${org},${org},'objects')`.execute(
      pool,
    );
    const stage = new CloudStaging(
      h.db,
      h.txHost,
      {
        get: () => ({ storage: { purgeDeletedOrgsAfterDays: 30 } }),
      } as unknown as KernelConfigService,
      keys,
      schedule as unknown as CloudSchedule,
      worker(),
    );
    for (let i = 0; i < 3; i++) {
      const action = await withOrgScope(org, () => h.txHost.run(() => stage.step(org)));
      if (!action) break;
      await withOrgScope(org, () => action());
    }
  }
  const debt = async (id: string) =>
    (
      await sql<{
        key_version: string;
        digest: Buffer;
        phase: string;
      }>`SELECT * FROM capybara.device_cleanup_resources JOIN capybara.device_cleanup_recovery USING(key_version,digest) WHERE engine_resource_id=${id}`.execute(
        pool,
      )
    ).rows[0];
  it("keeps cleanup owed without pausing when sandbox detail contradicts the close", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    await pastFence(c.generation);
    fake.calls.length = 0;
    rewrite = async (url, r) =>
      url.endsWith("/sandboxes/" + id) && fake.calls.at(-2)?.method === "PUT"
        ? Response.json({ ...((await r.json()) as object), allowInternetAccess: true })
        : undefined;
    await erase();
    expect(fake.calls.filter((c) => c.method !== "GET").map((c) => c.method)).toEqual(["PUT"]);
    expect(fake.sandboxes.get(id)?.state).toBe("running");
    expect(await debt(id)).toBeDefined();
  });
  it.each(["pending", "running", "paused"])(
    "takes %s through stopped and independently proven absent",
    async (mode) => {
      const call = bound(await device());
      let id: string;
      if (mode === "pending") {
        await begin(call.deviceId, org, call);
        id = sandboxFor(call.generation);
      } else {
        await create(call);
        id = (await row(call.generation))?.engine_resource_id as string;
        const vm = fake.sandboxes.get(id);
        if (!vm) throw new Error("Missing VM");
        if (mode === "paused") vm.state = "paused";
      }
      await pastFence(call.generation);
      fake.calls.length = 0;
      await erase();
      expect(fake.sandboxes.has(id)).toBe(false);
      expect(await debt(id)).toBeUndefined();
      const writes = fake.calls.filter((c) => c.method !== "GET");
      expect(writes.map((c) => c.method)).toEqual(
        mode === "paused" ? ["DELETE"] : ["PUT", "POST", "DELETE"],
      );
      if (mode !== "paused") expect(writes[1]?.body).toEqual({ memory: false });
      expect(fake.calls.at(-1)?.path).toBe("/v2/sandboxes");
    },
  );
  it.each(["foreign.invalid", null])("refuses erasure on conflicting domain %j", async (domain) => {
    const c = bound(await device());
    await begin(c.deviceId, org, c);
    const id = sandboxFor(c.generation);
    conflict(id, domain);
    await pastFence(c.generation);
    fake.calls.length = 0;
    await erase();
    expect(rewrite).toBeUndefined();
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
  });
  it("refuses a pending lookup whose inspected template differs from the requested digest", async () => {
    const c = bound(await device());
    await begin(c.deviceId, org, c);
    const id = sandboxFor(c.generation, "other-template");
    await pastFence(c.generation);
    fake.calls.length = 0;
    await erase();
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(fake.calls.every((call) => call.method === "GET")).toBe(true);
    expect(
      (
        await sql`SELECT FROM capybara.device_cleanup_lookups WHERE allocation_id=${c.generation}`.execute(
          pool,
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("keeps a pending lookup until the send fence expires even with a marker match", async () => {
    const c = bound(await device());
    await begin(c.deviceId, org, c);
    const id = sandboxFor(c.generation);
    await erase();
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(
      (
        await sql`SELECT FROM capybara.device_cleanup_lookups WHERE allocation_id=${c.generation}`.execute(
          pool,
        )
      ).rows,
    ).toHaveLength(1);
  });
  it.each(["proxy", "duplicate", "incomplete"])(
    "keeps deletion owed on %s absence evidence",
    async (mode) => {
      const c = bound(await device());
      await create(c);
      await pastFence(c.generation);
      const id = (await row(c.generation))?.engine_resource_id as string;
      fake.expire(id);
      if (mode === "proxy")
        fake.failNext(
          { method: "GET", path: new RegExp("^/sandboxes/" + id + "$") },
          404,
          "missing",
          { raw: true },
        );
      if (mode === "duplicate") sandboxFor(c.generation);
      if (mode === "incomplete")
        rewrite = async (url) =>
          new URL(url).pathname === "/v2/sandboxes"
            ? Response.json([], { headers: { "x-next-token": "bad token" } })
            : undefined;
      try {
        await erase();
        expect(await debt(id)).toBeDefined();
      } finally {
        rewrite = undefined;
      }
    },
  );
  it("does not infer absence before the create fence", async () => {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id as string;
    fake.expire(id);
    await erase();
    expect(await debt(id)).toBeDefined();
  });
  it("refuses a mismatched marker without touching the sandbox", async () => {
    const c = bound(await device());
    await create(c);
    await pastFence(c.generation);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const vm = fake.sandboxes.get(id);
    if (!vm) throw new Error();
    vm.metadata["capybara-sandbox-name"] = "other";
    fake.calls.length = 0;
    await erase();
    expect(fake.calls.some((c) => c.method === "GET")).toBe(true);
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(await debt(id)).toBeDefined();
  });
  it("abandons an exhausted revoked key with its exact orphan and expiry", async () => {
    const c = bound(await device());
    await create(c);
    await pastFence(c.generation);
    const id = (await row(c.generation))?.engine_resource_id as string;
    const revoke = () =>
      fake.failNext({ method: "GET", path: new RegExp("^/sandboxes/" + id + "$") }, 401, "revoked");
    revoke();
    await erase();
    const key = await debt(id);
    if (!key) throw new Error();
    await sql`UPDATE capybara.device_cleanup_recovery SET failures=19,retry_at=now() WHERE digest=${key.digest}`.execute(
      pool,
    );
    revoke();
    await worker().run(key);
    expect(await debt(id)).toBeUndefined();
    expect(
      (
        await sql`SELECT reason FROM capybara.device_orphan_records JOIN capybara.device_orphan_expiry USING(orphan_id) WHERE cleanup_resource_id=${id}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([{ reason: "erasure_abandoned" }]);
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(
      fake.calls.filter((c) => c.path === "/sandboxes/" + id && c.method === "GET").length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe("E2B worker without a plugin", () => {
  const providers = { forDevice: () => undefined } as never;
  const ceilings = { lock: async () => {}, publishLocked: async () => {} } as never;
  const locks = {
    acquire: async () => ({ lost: new AbortController().signal, release: async () => {} }),
    lease: async () => true,
  } as never;
  const revoked = () =>
    new SandboxOperationIntents(
      h.db,
      h.txHost,
      null as never,
      null as never,
      null as never,
      outbox as never,
      null as never,
    );
  const maintenance = () =>
    new E2bMaintenance(h.db, intents, keys, { e2bEndpoint: () => endpoint }, {
      get: () => ({ deployment: { id: DEPLOYMENT }, sandbox: { maxConcurrentCommands: 8 } }),
    } as unknown as KernelConfigService);
  const executor = () =>
    new ProviderEmergencyStop(
      h.db,
      h.txHost,
      outbox as never,
      revoked(),
      locks,
      new DeviceCleanupAllowance(),
      new DeviceStopHost(h.db, null as never, null as never, providers, maintenance()),
    );
  const scope = <T>(fn: () => Promise<T>) => withOrgScope(org, fn);
  async function seed() {
    const call = bound(await device());
    await create(call);
    const id = (await row(call.generation))?.engine_resource_id as string;
    return { ...call, instanceId: id };
  }
  async function command(legacyProvider = false) {
    const c = legacyProvider ? { deviceId: await device(), instanceId: "inprocess" } : await seed();
    const journal = revoked();
    const live = await scope(() =>
      h.db
        .insertInto("sandbox_operation_intents")
        .values({
          org_id: org,
          device_id: c.deviceId,
          account_id: admin,
          operation_id: randomUUID(),
          conversation_id: null,
          root_conversation_id: null,
          run_id: null,
          call_id: null,
          tag: deviceExecTag(Date.now(), randomUUID()),
          ordinal: 0,
          method: "exec",
          input_hash: "a".repeat(64),
          input: "{}",
          rules: JSON.stringify({
            publicNetwork: "open",
            privateHosts: [],
            writeRoots: "instance",
          }),
          epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
          provider: "device-e2b",
          provider_version: "1",
          instance_created_at: new Date(),
          instance_id: c.instanceId,
          instance_handle: JSON.stringify({ id: c.instanceId }),
          instance_machine_id: null,
          deadline: new Date(),
          retain_until: new Date(Date.now() + 60000),
          state: "dispatching",
          execution_id: randomUUID(),
          holder_token: randomUUID(),
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    await scope(() => journal.abandon(live));
    return scope(() => journal.read(live.operation_id));
  }
  function repair(kill?: ReturnType<typeof vi.fn>) {
    return new SandboxOperationReconcileJob(
      revoked(),
      { forDevice: () => (kill ? ({ plugin: "device-e2b", impl: { kill } } as never) : undefined) },
      null as never,
      null as never,
      null as never,
      undefined,
      executor(),
      h.db,
    );
  }
  it("keeps the in-process command and host paths without a cloud allocation", async () => {
    const op = await command(true);
    const kill = vi.fn(async () => ({ killed: [op.tag], stopped: [op.tag] }));
    await scope(() => repair(kill).revoke(op.operation_id, undefined, org));
    expect(kill).toHaveBeenCalledWith(
      { id: "inprocess" },
      { tags: [op.tag] },
      expect.any(AbortSignal),
    );
    expect((await scope(() => revoked().read(op.operation_id))).revoke_acknowledged).toBe(true);
    expect(
      await scope(() =>
        executor().e2bHost(
          {
            orgId: org,
            deviceId: op.device_id,
            extension: "test",
            service: "s",
            placementId: randomUUID(),
          },
          "0",
        ),
      ),
    ).toBe(false);
  });
  it("uses the original private route for a plugin-free kill and inventory, never for work", async () => {
    const original = endpoint;
    const controller = new AbortController();
    const hosts = new Set<string>();
    let installed = true;
    const transport = () => {
      const agent = new Agent();
      const dispatch = agent.dispatch.bind(agent);
      agent.dispatch = (opts, handler) => {
        const host = new URL(String(opts.origin)).hostname;
        const id = /^49983-([a-z0-9]+)\.e2b\.invalid$/.exec(host)?.[1];
        if (!id && host !== "api.e2b.invalid") throw Error("Unknown test origin");
        const headers = opts.headers as Record<string, string>;
        return dispatch(
          {
            ...opts,
            origin: fake.url,
            ...(id && { headers: { ...headers, "e2b-sandbox-id": id } }),
          },
          handler,
        );
      };
      return agent;
    };
    // Redirect pinned dispatchers to the local fake only after the real kernel
    // endpoint, alias policy and DNS checks have admitted each destination.
    endpoint = kernelE2bEndpoint({
      services: {
        config: {
          get: () => ({
            net: {
              allowInsecureLoopback: false,
              noProxy: [],
              maxConnectionsPerOrigin: 4,
              privateEndpoints: {
                e2b: {
                  origin: API,
                  pathPrefix: "/",
                  plugins: ["device-e2b"],
                  allowLoopback: false,
                },
              },
            },
          }),
        } as unknown as KernelConfigService,
        allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
        seams: {
          lookup: async (host) => {
            hosts.add(host);
            return [{ address: "10.9.0.5", family: 4 }];
          },
          dispatcherFor: transport,
        },
      },
      config: async () => ({ apiUrl: API, domain: DOMAIN }),
      log,
      epochs: { ensureFresh: async () => "1" },
      leases: { standing: async () => ({ allowed: false, reason: "unavailable" }) },
      deployed: async () =>
        installed
          ? {
              generation: 1,
              keys: [PRIVATE_ENDPOINT_KEY_PREFIX + "e2b"],
              disabledKeys: [],
              retiredKeys: [],
              realms: {},
              retiredForcing: {},
              state: "approved",
            }
          : undefined,
      signal: controller.signal,
    });
    try {
      const op = await command();
      const {
        rows: [route],
      } = await sql<{
        route_version: string;
        engine_id: string;
        endpoint_digest: Buffer;
        e2b_private_policy: string;
      }>`SELECT r.* FROM capybara.device_cleanup_routes r JOIN capybara.device_create_intents i USING(route_version) JOIN capybara.device_provider_allocations a ON a.allocation_id=i.allocation_id WHERE a.device_id=${op.device_id}`.execute(
        pool,
      );
      if (!route?.e2b_private_policy) throw Error("Missing decision");
      installed = false;
      const inventory = new E2bInventoryHost({ e2bEndpoint: () => endpoint });
      const pin = {
        routeVersion: route.route_version,
        engineId: route.engine_id,
        deploymentId: DEPLOYMENT,
        endpointDigest: route.endpoint_digest,
        cleanupPolicy: route.e2b_private_policy,
      };
      const list = () =>
        inventory.list(
          pin,
          fake.apiKey,
          MARKERS.deployment(DEPLOYMENT),
          undefined,
          controller.signal,
        );
      expect((await list())?.items.map((i) => i.sandboxID)).toContain(op.instance_id);
      await expect(
        endpoint.request(
          pin.endpointDigest,
          JSON.stringify({
            origin: API,
            method: "GET",
            path: "/v2/sandboxes",
            headers: { "X-API-Key": fake.apiKey },
            query: {},
          }),
          controller.signal,
        ),
      ).rejects.toThrow();
      await scope(() => executor().recover(op, async () => {}));
      expect((await scope(() => revoked().read(op.operation_id))).revoke_acknowledged).toBe(true);
      expect(hosts).toEqual(
        new Set(["api.e2b.invalid", "49983-" + op.instance_id + ".e2b.invalid"]),
      );
    } finally {
      controller.abort();
      endpoint = original;
    }
  });
  it("runs the five-second cutoff without a plugin or an attempt number", async () => {
    const op = await command();
    const evidence = await scope(() => executor().clock(op));
    const job = jobs.find(
      (j) => j.jobId === "sandbox-operation-revoke-cutoff-" + evidence.obligation_id,
    );
    expect(job?.runAt?.getTime()).toBe(evidence.stop_owed_at.getTime() + 5000);
    expect(job?.data).toEqual({ orgId: org, operationId: op.operation_id });
    const data = job?.data as { orgId: string; operationId: string };
    await scope(() => repair().revoke(data.operationId, undefined, data.orgId));
    expect((await scope(() => revoked().read(op.operation_id))).revoke_acknowledged).toBe(true);
  });
  it("records the original allocation with the job and settles the exact owed kill in five seconds without a plugin", async () => {
    const op = await command();
    expect(jobs.some((j) => j.jobId.endsWith(op.operation_id) && j.inTransaction)).toBe(true);
    const read = () =>
      scope(() =>
        h.db
          .selectFrom("device_provider_stop_evidence")
          .selectAll()
          .where("org_id", "=", org)
          .where("source_id", "=", op.operation_id)
          .executeTakeFirstOrThrow(),
      );
    const evidence = await read();
    expect(evidence.allocation_id).toBeTruthy();
    await scope(() => executor().recover(op, async () => {}));
    const settled = await read();
    expect(settled.settled_at).toBeInstanceOf(Date);
    expect(Number(settled.settled_at) - Number(settled.stop_owed_at)).toBeLessThan(5000);
    expect((await scope(() => revoked().read(op.operation_id))).revoke_acknowledged).toBe(true);
  });
  it("keeps a command owed after a forged kill receipt", async () => {
    const op = await command();
    const spy = vi
      .spyOn(endpoint, "runAgent")
      .mockResolvedValueOnce({ contract: 2, treeSha256: AGENT_DIGEST })
      .mockResolvedValueOnce({ stopped: ["other"], killed: [] });
    try {
      await expect(scope(() => executor().recover(op, async () => {}))).rejects.toThrow();
      expect(spy.mock.calls.at(-1)?.[2]).toEqual(["kill", op.tag]);
      expect((await scope(() => revoked().read(op.operation_id))).revoke_acknowledged).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  it("admits only the original allocation owner under a live service tree and fences that tree at stop", async () => {
    const c = await seed();
    const reservation = await scope(() => intents.reserveNetwork(c, null));
    const tag = () => deviceExecTag(Date.now(), randomUUID());
    const launch = (key: typeof c, account = admin) =>
      scope(() => intents.admitService(key, reservation.writer, account, "test.cmd", tag()));
    await expect(launch({ ...c, generation: randomUUID() })).rejects.toThrow();
    await expect(launch(c, randomUUID())).rejects.toThrow();
    const id = await launch(c);
    expect(await launch(c)).toBe(id);
    const b = await scope(() =>
      h.db
        .selectFrom("device_work_bindings")
        .selectAll()
        .where("org_id", "=", org)
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    );
    expect(b).toMatchObject({
      e2b_allocation_id: c.generation,
      instance_id: c.instanceId,
      account_id: admin,
    });
    const tags =
      await sql`SELECT tag FROM capybara.device_e2b_tags WHERE tree_binding_id=${id}`.execute(pool);
    expect(tags.rows).toHaveLength(2);
    await scope(() => h.txHost.run(() => stopBinding(h.db.db, outbox as never, b, "test")));
    await expect(launch(c)).rejects.toThrow();
    await scope(() => intents.publishNetwork(c, reservation.writer, reservation.previous));
  });
  it.each([0, 3, 4098])(
    "settles a tree with %i ledger tags without affecting another owner",
    async (count) => {
      const c = await seed();
      const reservation = await scope(() => intents.reserveNetwork(c, null));
      const tags = [1, 2, 3].map(() => deviceExecTag(Date.now(), randomUUID()));
      const tree = async (service: string, tag: string) => {
        const id = await scope(() =>
          intents.admitService(c, reservation.writer, admin, service, tag),
        );
        return scope(() =>
          h.db
            .selectFrom("device_work_bindings")
            .selectAll()
            .where("org_id", "=", org)
            .where("id", "=", id)
            .executeTakeFirstOrThrow(),
        );
      };
      const a = await tree("test.cmd", tags[0] as string);
      expect((await tree("test.cmd", tags[1] as string)).id).toBe(a.id);
      const b = await tree("test.other", tags[2] as string);
      await scope(() => intents.publishNetwork(c, reservation.writer, reservation.previous));
      if (count !== 3) {
        await sql`DELETE FROM capybara.device_e2b_tags WHERE tree_binding_id=${a.id}`.execute(pool);
        if (count)
          await sql`INSERT INTO capybara.device_e2b_tags(org_id,device_id,tree_binding_id,tag,stopped)
        SELECT ${org},${c.deviceId},${a.id},'01941f29-7c00-7000-8000-'||lpad(i::text,12,'0'),false FROM generate_series(1,${count}) i`.execute(
            pool,
          );
      }
      await scope(() => h.txHost.run(() => stopBinding(h.db.db, outbox as never, a, "test")));
      const job = {
        kind: "stop" as const,
        orgId: org,
        deviceId: c.deviceId,
        id: a.id,
        revision: a.revision,
      };
      const worker = new GrantWorker(
        h.db,
        h.txHost,
        outbox as never,
        ceilings,
        providers,
        null as never,
        executor(),
      );
      let partial = true;
      const spy = vi
        .spyOn(endpoint, "runAgent")
        .mockImplementation(async (_pin, _id, args) =>
          args[0] === "version"
            ? { contract: 2, treeSha256: AGENT_DIGEST }
            : { stopped: args.slice(1, partial ? 2 : 3), killed: [] },
        );
      try {
        if (count !== 3) {
          spy.mockImplementation(async (_pin, _id, args) =>
            args[0] === "version"
              ? { contract: 2, treeSha256: AGENT_DIGEST }
              : { stopped: args.slice(1), killed: [] },
          );
          await scope(() => worker.process(job));
          const killed = spy.mock.calls
            .filter((c) => c[2][0] === "kill")
            .flatMap((c) => c[2].slice(1));
          expect(new Set(killed).size).toBe(count);
          expect(killed).not.toContain(tags[2]);
          expect(
            (
              await sql`SELECT status FROM capybara.device_work_bindings WHERE id=${a.id}`.execute(
                pool,
              )
            ).rows,
          ).toEqual([{ status: "stopped" }]);
          return;
        }
        await expect(scope(() => worker.process(job))).rejects.toThrow();
        partial = false;
        await scope(() => worker.process(job));
        expect(spy.mock.calls.map((c) => c[2])).toEqual([
          ["version"],
          ["kill", ...tags.slice(0, 2).sort()],
          ["version"],
          ["kill", ...tags.slice(0, 2).sort()],
        ]);
        expect((await scope(() => intents.stoppedTags(c))).sort()).toEqual(tags.slice(0, 2).sort());
        expect(
          (
            await sql`SELECT status FROM capybara.device_work_bindings WHERE id=${b.id}`.execute(
              pool,
            )
          ).rows,
        ).toEqual([{ status: "running" }]);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it("requires positive no-start proof for each host stop or destruction of the original allocation", async () => {
    const c = await seed();
    const host = async (dispatched: boolean) => {
      const k = {
        orgId: org,
        deviceId: c.deviceId,
        extension: "test",
        service: randomUUID(),
        placementId: randomUUID(),
      };
      await scope(() =>
        h.txHost.run(async () => {
          await sql`INSERT INTO capybara.device_service_placements(org_id,device_id,extension,service,account_id,machine_id,epoch,digest,placement_id,generation,status,spec,install_dispatched_at)
     VALUES(${org},${c.deviceId},'test',${k.service},${admin},gen_random_uuid(),'epoch','x',${k.placementId},1,'installing','{}',${dispatched ? new Date() : null})`.execute(
            h.db.db,
          );
        }),
      );
      const mark = await scope(() =>
        h.txHost.run(async () => {
          const {
            rows: [r],
          } = await sql<{
            mark: string;
          }>`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,stop_owed_at) VALUES(${org},${c.deviceId},'test',${k.service},${k.placementId},now()) RETURNING (extract(epoch FROM stop_owed_at)*1000000)::bigint::text AS mark`.execute(
            h.db.db,
          );
          if (!r) throw new Error();
          return r.mark;
        }),
      );
      return Object.assign(() => scope(() => executor().e2bHost(k, mark)), { k });
    };
    const unproven = await host(true);
    const none = await host(false);
    await expect(none()).resolves.toBe(true);
    for (const reason of ["started", "digest", "start", "binding"]) {
      const candidate = await host(false);
      const { placementId, service } = candidate.k;
      if (reason === "started")
        await sql`UPDATE capybara.device_host_services SET started_at=now() WHERE placement_id=${placementId}`.execute(
          pool,
        );
      if (reason === "digest")
        await sql`UPDATE capybara.device_host_services SET digest='live' WHERE placement_id=${placementId}`.execute(
          pool,
        );
      if (reason === "start")
        await sql`INSERT INTO capybara.device_host_service_starts(org_id,device_id,extension,service,placement_id,state) VALUES(${org},${c.deviceId},'test',${service},${placementId},'waiting')`.execute(
          pool,
        );
      if (reason === "binding")
        await sql`INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,e2b_allocation_id,service,placement_id,tree_id,status,required_scope) VALUES (gen_random_uuid(),${org},${c.deviceId},${admin},${c.instanceId},${c.generation},${service},${placementId},gen_random_uuid(),'running','{}')`.execute(
          pool,
        );
      await expect(candidate(), reason).rejects.toThrow();
    }
    await expect(unproven()).rejects.toThrow();
    const open = async () =>
      (
        await sql`SELECT * FROM capybara.device_provider_stop_evidence WHERE org_id=${org} AND settled_at IS NULL AND retired_at IS NULL`.execute(
          pool,
        )
      ).rows;
    expect(await open()).toHaveLength(5);
    await sql`UPDATE capybara.device_provider_allocations SET state='retiring' WHERE allocation_id=${c.generation}`.execute(
      pool,
    );
    await expect(unproven()).rejects.toThrow();
    await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${c.generation}`.execute(
      pool,
    );
    await expect(unproven()).rejects.toThrow();
    await sql`UPDATE capybara.device_create_intents SET phase='deleted' WHERE allocation_id=${c.generation}`.execute(
      pool,
    );
    await expect(unproven()).resolves.toBe(true);
    expect(await open()).toHaveLength(4);
  });
  it("captures the allocation on a cold bind of the same host placement", async () => {
    const c = bound(await device()),
      placement = randomUUID();
    await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id)
      VALUES(${org},${c.deviceId},'test','s',${placement})`.execute(pool);
    await create(c);
    const row =
      await sql`UPDATE capybara.device_host_services SET placement_id=${placement},started_at=now() WHERE placement_id=${placement} RETURNING e2b_allocation_id`.execute(
        pool,
      );
    expect(row.rows).toEqual([{ e2b_allocation_id: c.generation }]);
  });
  it("re-arms the same host placement with a new obligation after settlement", async () => {
    const c = await seed(),
      placement = randomUUID();
    const owe = () =>
      sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,stop_owed_at)
      VALUES(${org},${c.deviceId},'test','s',${placement},clock_timestamp())`.execute(pool);
    await owe();
    const old =
      await sql`UPDATE capybara.device_provider_stop_evidence SET settled_at=clock_timestamp() WHERE source_id=${placement} RETURNING obligation_id`.execute(
        pool,
      );
    await sql`DELETE FROM capybara.device_host_services WHERE placement_id=${placement}`.execute(
      pool,
    );
    await owe();
    const fresh =
      await sql`SELECT obligation_id FROM capybara.device_provider_stop_evidence WHERE source_id=${placement} AND settled_at IS NULL`.execute(
        pool,
      );
    expect(fresh.rows).toHaveLength(1);
    expect(fresh.rows).not.toEqual(old.rows);
  });
  it.each(["foreign.invalid", null])(
    "refuses maintenance on conflicting domain %j",
    async (domain) => {
      const c = await seed();
      conflict(c.instanceId, domain);
      await expect(
        scope(() =>
          maintenance().report(
            { ...c, allocationId: c.generation },
            WORKER_AUTHORITY,
            c.signal,
            async () => {},
          ),
        ),
      ).rejects.toThrow();
      expect(rewrite).toBeUndefined();
    },
  );
  it("writes the worker report only at the inspected bound generation", async () => {
    const c = await seed();
    const release = vi.fn(async () => {});
    const leases = {
      tryShared: async () => ({ renew: async () => true, signal: c.signal, release }),
    } as never;
    const reports = new DeviceReports(
      h.db,
      h.txHost,
      locks,
      log,
      ceilings,
      providers,
      leases,
      { get: () => ({ sandbox: { maxConcurrentCommands: 8 } }) as never },
      10000,
    );
    reports.registerE2bWorker(maintenance(), leases);
    const ref = { orgId: org, deviceId: c.deviceId, handle: { id: c.instanceId } };
    const refresh = () =>
      scope(() =>
        reports.refresh({ plugin: "device-e2b", version: "1", impl: {} } as never, ref, c.signal),
      );
    await refresh();
    const read = () => scope(() => reports.read(org, c.deviceId));
    const original = await read();
    expect(original?.description.en).toContain("running");
    const vm = fake.sandboxes.get(c.instanceId);
    if (!vm) throw new Error();
    vm.state = "paused";
    afterReply = async () => {
      await sql`UPDATE capybara.device_provider_allocations SET state='retiring' WHERE allocation_id=${c.generation}`.execute(
        pool,
      );
    };
    await refresh();
    expect(await read()).toEqual(original);
    expect(afterReply).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe("frozen create recovery", () => {
  async function transferred() {
    const c = bound(await device());
    await create(c);
    const id = (await row(c.generation))?.engine_resource_id;
    if (!id) throw Error("Missing sandbox");
    await pastFence(c.generation);
    await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${org}`.execute(pool);
    await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES (${org})`.execute(pool);
    await sql`UPDATE capybara.device_erasure_passes SET phase='staging' WHERE org_id=${org}`.execute(
      pool,
    );
    await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${c.generation}`.execute(
      pool,
    );
    await sql`UPDATE capybara.device_create_intents SET phase='transferred' WHERE allocation_id=${c.generation}`.execute(
      pool,
    );
    fake.calls.length = 0;
    return { id, allocation: c.generation };
  }
  it.each([
    "listed",
    "gone",
    "partial",
    "empty-token",
    "still-live",
    "proxy",
    "other-id",
    "wrong-marker",
    "failed-delete",
  ])("requires exact evidence for a transferred ID (%s)", async (scenario) => {
    const { id, allocation } = await transferred();
    const vm = fake.sandboxes.get(id);
    if (!vm) throw Error("Missing VM");
    if (["gone", "partial", "proxy"].includes(scenario)) fake.sandboxes.delete(id);
    if (scenario === "empty-token")
      rewrite = async (_, r) => Response.json(await r.json(), { headers: { "x-next-token": "" } });
    if (scenario === "partial")
      rewrite = async () => Response.json([], { headers: { "x-next-token": "truncated" } });
    if (scenario === "still-live") rewrite = async () => Response.json([]);
    if (scenario === "proxy")
      rewrite = async (url) =>
        url.endsWith("/" + id) ? new Response(null, { status: 404 }) : undefined;
    if (scenario === "other-id") {
      fake.sandboxes.delete(id);
      sandboxFor(allocation);
    }
    if (scenario === "wrong-marker") vm.metadata["capybara-deployment"] = "different";
    if (scenario === "failed-delete")
      fake.failNext({ method: "DELETE", path: new RegExp(id + "$") }, 500, "down");
    try {
      await run(allocation);
      expect(fake.calls[0]?.path).toBe("/v2/sandboxes");
      expect(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(
        ["listed", "failed-delete"].includes(scenario) ? [`/sandboxes/${id}`] : [],
      );
      if (["gone", "still-live", "proxy"].includes(scenario))
        expect(fake.calls[1]?.path).toBe(`/sandboxes/${id}`);
      expect(await row(allocation)).toMatchObject({
        phase: ["listed", "gone"].includes(scenario) ? "deleted" : "transferred",
        intent_resource: id,
      });
      if (scenario === "listed") expect(fake.sandboxes.has(id)).toBe(false);
    } finally {
      rewrite = undefined;
    }
  });
  it("does not grant PUBLIC execution of the receipt trigger", async () => {
    const { rows } =
      await sql`SELECT 1 FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE p.oid='capybara.apply_e2b_create_receipt()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`.execute(
        pool,
      );
    expect(rows).toEqual([]);
  });
  it("refuses a nested terminal rewrite from an unrelated trigger", async () => {
    const { allocation } = await transferred();
    await expect(
      pool.transaction().execute(async (tx) => {
        await sql`CREATE TEMP TABLE test_nested(id uuid)`.execute(tx);
        await sql`CREATE FUNCTION pg_temp.rewrite_intent() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE capybara.device_create_intents SET phase='deleted' WHERE allocation_id=NEW.id;
          RETURN NEW;
        END $$`.execute(tx);
        await sql`CREATE TRIGGER nested AFTER INSERT ON test_nested FOR EACH ROW EXECUTE FUNCTION pg_temp.rewrite_intent()`.execute(
          tx,
        );
        await sql`INSERT INTO test_nested VALUES (${allocation})`.execute(tx);
      }),
    ).rejects.toMatchObject({ code: "23514", message: "Cannot rewrite device request" });
  });
  it("refuses a direct terminal rewrite without a receipt", async () => {
    const { allocation } = await transferred();
    await expect(
      sql`UPDATE capybara.device_create_intents SET phase='deleted' WHERE allocation_id=${allocation}`.execute(
        pool,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
  it("rejects direct org receipts and stale or mismatched evidence", async () => {
    const { allocation, id } = await transferred();
    const receipt = (
      key: string,
      resource: string,
    ) => sql`INSERT INTO capybara.device_e2b_create_receipts(allocation_id,platform_version,request_digest,proof,sandbox_id)
     SELECT allocation_id,coalesce(${key || null}::uuid,platform_version),request_digest,'missing',${resource} FROM capybara.device_create_intents WHERE org_id=${org} AND allocation_id=${allocation}`;
    await expect(withOrgScope(org, () => receipt("", id).execute(h.db.db))).rejects.toMatchObject({
      code: "23514",
    });
    await receipt(randomUUID(), id).execute(pool);
    await pool.transaction().execute(async (tx) => {
      await receipt("", "wrongid").execute(tx);
      const { rows } =
        await sql`SELECT current_setting('capybara.e2b_receipt',true) AS marker`.execute(tx);
      expect(rows).toEqual([{ marker: "" }]);
    });
    expect(await row(allocation)).toMatchObject({ phase: "transferred", intent_resource: id });
  });
  it("never substitutes a head key for a missing allocation pin", async () => {
    const { allocation } = await transferred();
    const open = vi.spyOn(keys, "openPlatform").mockRejectedValueOnce(Error("key unavailable"));
    try {
      await run(allocation);
      expect(open).toHaveBeenCalledOnce();
      expect(fake.calls).toEqual([]);
      expect(await row(allocation)).toMatchObject({ phase: "transferred" });
    } finally {
      open.mockRestore();
    }
  });
  it("keeps a transferred VM frozen after ten distinct continuation tokens", async () => {
    const { allocation, id } = await transferred();
    const metadata = fake.sandboxes.get(id)?.metadata;
    let pages = 0;
    const request = vi.spyOn(endpoint, "requestFor").mockImplementation(async () => ({
      status: 200,
      body: [{ sandboxID: id, metadata }],
      nextToken: String(++pages),
    }));
    try {
      await run(allocation);
      expect(pages).toBe(10);
      expect(await row(allocation)).toMatchObject({ phase: "transferred", intent_resource: id });
      expect(fake.sandboxes.has(id)).toBe(true);
    } finally {
      request.mockRestore();
    }
  });

  it("does not delete a first-page match when the next page fails", async () => {
    const { allocation, id } = await transferred();
    rewrite = async (_, response) =>
      Response.json(await response.json(), { headers: { "x-next-token": "1" } });
    afterReply = async () => {
      fake.failNext({ method: "GET", path: /^\/v2\/sandboxes$/ }, 503, "down");
    };
    try {
      await run(allocation);
      expect(fake.calls.filter((c) => c.path === "/v2/sandboxes")).toHaveLength(2);
      expect(fake.sandboxes.has(id)).toBe(true);
      expect(await row(allocation)).toMatchObject({ phase: "transferred" });
    } finally {
      rewrite = undefined;
      afterReply = undefined;
    }
  });
});
