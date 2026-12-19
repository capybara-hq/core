import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { e2bHostRoute } from "../../src/extensions/isolated/device-e2b-host.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { e2bEndpointDigest } from "../../src/sandbox/provider-transports/e2b.js";
import { E2bEndpoint } from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import { handlesFor } from "../helpers/identity.js";

// The device-e2b row of the resolver table (#2312 F2): the host route comes from the
// allocation's pinned version and route, and reaches E2B only while the configured endpoint is
// that route's pin.

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  raw: ReturnType<typeof createDb>,
  h: ReturnType<typeof handlesFor>;
const engineId = randomUUID();
const deploymentId = randomUUID();
const config = { apiUrl: "https://api.e2b.app", domain: "e2b.app" };
let allocationId: string;
let version: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 2);
  h = handlesFor(raw);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    raw,
  );
  const route = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes
 (route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin)
 VALUES (${route},'device-e2b',${engineId},${deploymentId},${e2bEndpointDigest(config.apiUrl, config.domain)},'platform')`.execute(
    raw,
  );
  ({ version } = await seedCloudVersion(raw, { route }));
  const { row } = await withOrgScope("one", () =>
    h.txHost.run(() =>
      reserveDeviceAllocation(h.db, {
        org_id: "one",
        device_id: "d",
        provider: "device-e2b",
        deployment_id: deploymentId,
        engine_id: engineId,
        profile_digest: "a".repeat(64),
        resource_role: "instance",
        instance_generation: randomUUID(),
        fence: 1,
        credential_origin: "platform",
        cleanup_credential_ref: version,
        parent_fs_allocation_id: null,
      }),
    ),
  );
  allocationId = row.allocation_id;
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});

const bound = (over: Partial<BoundDeviceCall> = {}) =>
  ({
    orgId: "one",
    deviceId: "d",
    generation: allocationId,
    check: vi.fn(async () => {}),
    ...over,
  }) as unknown as BoundDeviceCall;
const deps = (value: object = config, deployment: string | null = deploymentId) => {
  const net = { fetch: vi.fn(async () => new Response("{}")) };
  return {
    net,
    deps: {
      db: h.db,
      endpoint: new E2bEndpoint({ config: async () => value, net }),
      deploymentId: () => deployment ?? undefined,
    },
  };
};

it("resolves the pinned route and sends to its endpoint", () =>
  withOrgScope("one", async () => {
    const { deps: d, net } = deps();
    const call = bound();
    const route = await e2bHostRoute(d, call);
    expect(route).toMatchObject({
      engineId,
      deploymentId,
      cleanupCredentialRef: version,
      apiOrigin: "https://api.e2b.app",
      domain: "e2b.app",
    });
    expect(call.check).toHaveBeenCalled();
    const wire = JSON.stringify({
      origin: "https://api.e2b.app",
      method: "GET",
      path: "/v2/sandboxes",
      headers: { "X-API-Key": "k" },
      query: {},
    });
    await route.send(wire, new AbortController().signal);
    expect(net.fetch).toHaveBeenCalledTimes(1);
  }));

it("refuses a changed endpoint, another device, org or deployment, and an unset deployment id", async () => {
  const refused = (p: Promise<unknown>) => expect(p).rejects.toThrow();
  await withOrgScope("one", async () => {
    await refused(e2bHostRoute(deps({ ...config, domain: "moved.example" }).deps, bound()));
    await refused(e2bHostRoute(deps().deps, bound({ deviceId: "other" })));
    await refused(e2bHostRoute(deps().deps, bound({ generation: randomUUID() })));
    await refused(e2bHostRoute(deps(config, randomUUID()).deps, bound()));
    await refused(e2bHostRoute(deps(config, null).deps, bound()));
    await refused(e2bHostRoute(deps().deps, bound({ orgId: "two" })));
  });
  await withOrgScope("two", () => refused(e2bHostRoute(deps().deps, bound({ orgId: "two" }))));
});
