import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RouteCaller, RouteInput } from "@capybara-hq/plugin-sdk";
import { fakeExtensionDir, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import type { KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import {
  declaredFixtureFacts,
  grantDeclaredRevision,
} from "../helpers/approve-configured-fixture.js";
import { testHost } from "../helpers/extensions.js";

/**
 * #1519: `kv`, `lock`, `bus` and `queue` are never granted implicitly. A trusted (in-process)
 * revision loaded under its own grant, with a real permission lease, that calls them without
 * declaring them is refused with the actionable `ExtensionPermissionError`, and each refusal is
 * audited. The isolated tier's counterpart is in `isolation-points.container.test.ts`.
 */

const PLUGIN = "isolation-undeclared";
const ENTRY = join(fakeExtensionDir(PLUGIN), "src/index.ts");

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
let host: ExtensionHost;
const noop = (): void => {};

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  deps = {
    db: createDb(pg.url, 5),
    dbUrl: pg.url,
    redis,
    locks: new LockService(redis, createLogger("error")),
    busSubscriber: sub,
    redisUrl: rd.url,
    keyring: createKeyring(Buffer.alloc(32, 1), []),
    embedTokens: new EmbedTickets(createKeyring(Buffer.alloc(32, 1), [])),
    hooks: undefined,
    shares: undefined,
    runWorkers: false,
    log: { info: noop, warn: noop, error: noop },
  };
  // the revision's own grant, as `capybara bootstrap approve` records it: nothing undeclared
  await grantDeclaredRevision(deps.db, await declaredFixtureFacts(ENTRY));
  host = testHost(deps, {}, { registry: new ExtensionRegistry() });
  await host.load([ENTRY]);
});
afterAll(async () => {
  await host?.close();
  await sub?.close();
  redis?.disconnect();
  await deps?.db.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});

/** Calls the fixture's probe route for `capability` the way the dispatcher would. */
async function probe(capability: string): Promise<unknown> {
  // a member route, mounted under the org
  const path = `/plugins/${PLUGIN}/orgs/:orgId/probe/${capability}`;
  const route = host.routes().find((r) => r.method === "GET" && r.path === path);
  if (!route?.handler) throw new Error(`${path} is not served`);
  const res = await route.handler(
    new Request(`https://extension.invalid/plugins/${PLUGIN}/orgs/org-a/probe/${capability}`),
    {} as RouteCaller,
    {} as RouteInput,
  );
  return res.json();
}

describe("a trusted revision calling namespaced capabilities it did not declare (#1519)", () => {
  it("runs in process under its own grant", () => {
    expect(host.manifests().map((m) => m.name)).toEqual([PLUGIN]);
  });

  it.each(["kv", "lock", "bus", "queue"])("refuses ctx.%s and audits the denial", async (name) => {
    expect(await probe(name)).toEqual({
      ok: false,
      name: "ExtensionPermissionError",
      message: `extension ${PLUGIN}: not allowed; declare "${name}" in the permissions of the extension manifest, then republish and review it`,
    });
    await vi.waitFor(async () => {
      const rows = await kernelDb(deps.db)
        .selectFrom("audit_events")
        .select(["target", "detail"])
        .where("action", "=", "extension.permission_denied")
        .where(sql<boolean>`detail->>'item' = ${`permissions.${name}`}`)
        .execute();
      expect(rows).toEqual([
        { target: PLUGIN, detail: { plugin: PLUGIN, item: `permissions.${name}` } },
      ]);
    });
  });
});
