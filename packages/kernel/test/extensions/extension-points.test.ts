import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import type { KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { createDb } from "../../src/db/pool.js";
import type { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import { prepareHostTestDb, testHost } from "../helpers/extensions.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
const hosts: ExtensionHost[] = [];
const quiet = { info() {}, warn() {}, error() {} };
const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await prepareHostTestDb(pg.url, ["cap-chan-a", "cap-chan-b", "cap-consumer"]);
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  deps = {
    // the hosts' close leaves lease reads in flight: the pool may end their late connections
    db: createDb(pg.url, 5, undefined, { closeActiveOnDestroy: true }),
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
    log: quiet,
  };
});
afterAll(async () => {
  await Promise.all(hosts.map((h) => h.close()));
  await sub?.close();
  redis?.disconnect();
  await deps?.db.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});

describe("extension point registration", () => {
  it.each(["config-source", "secret-store"])("refuses the removed %s point", (name) => {
    expect(() => new ExtensionRegistry().list(name)).toThrow(/unknown extension point/);
  });

  it("orders a dependent after its provider and lets the kernel resolve the provider", async () => {
    const h = testHost(deps, {}, { registry: new ExtensionRegistry(), autoApprove: true });
    hosts.push(h);
    await h.load([fx("cap-consumer"), fx("cap-chan-a"), fx("cap-chan-b")]);
    expect(h.manifests().map((m) => m.name)).toEqual(["cap-chan-a", "cap-chan-b", "cap-consumer"]);
    expect(h.get("channel@1", "cap-chan-b")).toEqual({ id: "b" });
  });
});
