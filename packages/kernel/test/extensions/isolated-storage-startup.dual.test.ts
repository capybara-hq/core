import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import {
  buildKernelApp,
  closeKernelApp,
  KERNEL_ISOLATION_TEST_SEAMS,
  startBuiltKernelApp,
} from "../../src/app.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });

it("starts three required stores when a sibling publishes during both other probe admissions", async () => {
  const name = "joining-store";
  const cleanups: (() => Promise<unknown>)[] = [];
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-store-start-"));
  cleanups.push(
    () => postgres.stop(),
    () => redis.stop(),
    () => rm(root, { recursive: true, force: true }),
  );
  const archive = join(root, "fixture.tgz");
  await writeFile(
    archive,
    await pluginTgz({
      manifest: { name },
      extension: { manifest: { provides: ["object-store@1"] } as never },
    }),
  );
  await registerTestExtensionNames([name]);
  const base = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [archive],
      extensionHost: {
        dir: join(root, "cache"),
        isolation: {
          engineUrl: "http://127.0.0.1:1",
          postgresSocket: join(root, "postgres"),
          socketDir: join(root, "sockets"),
          image: `sha256:${"0".repeat(64)}`,
        },
      },
      roles: ["api"],
    },
  );
  const config = { ...base, db: await prepareRlsTestDb({ ...base.db, rls: "enforce" }) };

  const admitting = new AsyncLocalStorage<boolean>();
  // Only the sandbox adapter is substituted. Run both the private probe and the
  // final readiness check through the host's real deployment grant cache.
  vi.mocked(isolatedRevision).mockImplementation(async (options) => ({
    ...options.manifest,
    setup(ctx) {
      ctx.provide("object-store@1", unusedStore() as never);
      options.onLanes?.({
        warmTargets: () => [{ mode: "deployment", count: 1 }],
        warmStatus: () => 1,
        prewarm: async () => true,
        activate() {},
        revokeOrg: vi.fn(),
        beginDrain: async () => {},
      } as never);
      let initial = true;
      options.storageGate?.bind(
        async (signal) => {
          const call = await admitting.run(initial, () => options.authorize(undefined, { signal }));
          if (!call) throw new Error("Storage probe refused");
          initial = false;
          call.release();
        },
        () => ctx.config,
      );
    },
  }));
  const read = authorization.readIsolatedGrant;
  const published = gate();
  const starts: Promise<void>[] = [];
  try {
    const replicas = await Promise.all(
      [0, 1, 2].map(async (index) => {
        const local = {
          ...config,
          extensionHost: { ...config.extensionHost, dir: join(root, `cache-${index}`) },
        };
        const app = await buildKernelApp(local, {
          env: {},
          logger: createLogger("error"),
          [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [name]: { objectStoreFixture: true } } },
        });
        cleanups.unshift(() => closeKernelApp(app));
        const host = app.get(ExtensionHost);
        // biome-ignore lint/complexity/useLiteralKeys: observe the committed sibling status before returning the first grant read.
        const epochs = host["grantEpoch"];
        return { app, local, host, epochs, entered: gate(), reads: [] as (string | undefined)[] };
      }),
    );
    const joining = new AsyncLocalStorage<(typeof replicas)[number]>();
    cleanups.push(async () => joining.disable());
    vi.spyOn(authorization, "readIsolatedGrant").mockImplementation(async (db, scope) => {
      const replica = joining.getStore();
      if (!replica || !admitting.getStore()) return read(db, scope);
      replica.reads.push(replica.epochs.fresh());
      const ok = await read(db, scope);
      if (replica.reads.length === 1) {
        replica.entered.open();
        await published.promise;
        await replica.epochs.refreshAfterCommit();
      }
      return ok;
    });
    const start = (replica: (typeof replicas)[number]) =>
      startBuiltKernelApp(replica.app, replica.local, { signals: new EventEmitter() });
    const peers = replicas.slice(0, 2);
    await Promise.all(
      peers.map(async (replica) => {
        const started = joining.run(replica, () => start(replica));
        starts.push(started);
        await Promise.race([
          replica.entered.promise,
          started.then(() => {
            throw new Error("Missing first storage admission");
          }),
        ]);
      }),
    );
    const sibling = replicas[2];
    if (!sibling) throw new Error("Missing sibling");
    await start(sibling);
    published.open();
    await Promise.all(starts);
    for (const replica of replicas) expect(replica.host.current(name)?.storageReady?.()).toBe(true);
    for (const { reads } of peers) {
      expect(reads).toHaveLength(2);
      expect(reads[0]).toBeDefined();
      expect(reads[1]).toBeDefined();
      expect(reads[1]).not.toBe(reads[0]);
    }
  } finally {
    published.open();
    await Promise.allSettled(starts);
    vi.restoreAllMocks();
    admitting.disable();
    for (const cleanup of cleanups) await cleanup();
  }
});

/** An ObjectStore whose methods these startup tests never call (ctx.provide checks its shape). */
function unusedStore() {
  const methods = [
    "put",
    "get",
    "head",
    "delete",
    "deletePrefix",
    "list",
    "presignGet",
    "presignPut",
  ];
  return Object.fromEntries(
    methods.map((method) => [
      method,
      async () => {
        throw new Error(`unused object store method ${method}`);
      },
    ]),
  );
}
