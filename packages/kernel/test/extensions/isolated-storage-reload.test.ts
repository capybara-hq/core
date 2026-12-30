import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeKernelApp, KERNEL_ISOLATION_TEST_SEAMS, startKernelApp } from "../../src/app.js";
import type { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });

const name = "reload-store";
let app: Awaited<ReturnType<typeof startKernelApp>>;
let beforeAdmission: (() => void) | undefined;
let onProbe: ReturnType<typeof armProbe> | undefined;

// Previously published lanes can still receive revocations during a replacement probe.
function armProbe(run: () => Promise<void>) {
  const probe = {
    run,
    revoke: vi.fn(),
    retain: async (): Promise<void> => {
      throw new Error("Storage probe not bound");
    },
  };
  onProbe = probe;
  return probe;
}
const cleanups: (() => Promise<unknown>)[] = [];

// Another revision's approval changes the deployment epoch without revoking the store.
// Equivalent replica reports can share an epoch, so they cannot force a crossing.
let peerVersion = 0;
async function crossGrantEpoch(epochs: GrantEpoch, previous: string | undefined) {
  const bytes = await pluginTgz({
    manifest: { name: "storage-epoch-peer", version: `1.0.${++peerVersion}` },
    extension: {},
  });
  await grantPackageRevision(app, bytes, { host: "available" });
  const next = await epochs.refreshAfterCommit();
  if (!previous || !next || previous === next) throw new Error("Expected an epoch advance");
}

beforeAll(async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-store-reload-"));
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
  // Substitute only the sandbox adapter. The host publishes a real generation and
  // retains the probe's deployment grant for periodic revalidation.
  vi.mocked(isolatedRevision).mockImplementation(async (options) => ({
    ...options.manifest,
    setup(ctx) {
      ctx.provide("object-store@1", unusedStore() as never);
      const probe = onProbe;
      if (probe)
        probe.retain = async () => {
          const call = await options.authorize(undefined);
          if (!call) throw new Error("Published storage grant missing");
          call.release();
        };
      options.onLanes?.({
        warmTargets: () => [{ mode: "deployment", count: 1 }],
        warmStatus: () => 1,
        prewarm: async () => true,
        activate() {},
        revokeOrg: probe?.revoke ?? vi.fn(),
        beginDrain: async () => {},
      } as never);
      options.storageGate?.bind(
        async (signal) => {
          if (!probe || probe !== onProbe) return;
          onProbe = undefined;
          beforeAdmission?.();
          const call = await options.authorize(undefined, { signal });
          if (!call) throw new Error("Storage probe refused");
          call.release();
          await probe.run();
        },
        () => ctx.config,
      );
    },
  }));
  app = await startKernelApp(
    config,
    {
      env: {},
      logger: createLogger("error"),
      [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [name]: { objectStoreFixture: true } } },
    },
    { signals: new EventEmitter() },
  );
});

afterAll(async () => {
  if (app) await closeKernelApp(app);
  await Promise.all(cleanups.map((cleanup) => cleanup()));
});

it.each([
  "initial check",
  "final check",
  "second crossing",
  "denied on recheck",
  "expiry",
  "shutdown",
] as const)(
  "revalidates the published store across a startup epoch change: %s",
  async (scenario) => {
    const host = app.get(ExtensionHost);
    await host.converge();
    const epochs = host["grantEpoch"];
    // Observe setup commits first so an old cached epoch cannot supply the crossing.
    expect(await epochs.refreshAfterCommit()).toBeDefined();
    const read = authorization.readIsolatedGrant;
    const decisions: boolean[] = [];
    let crossings = 0;
    const startup = new AsyncLocalStorage<boolean>();
    const stop = new AbortController();
    const fresh = epochs.fresh.bind(epochs);
    vi.spyOn(authorization, "readIsolatedGrant").mockImplementation(async (db, scope) => {
      if (!startup.getStore()) return read(db, scope);
      const previous = epochs.fresh();
      const ok =
        (await read(db, scope)) && !(scenario === "denied on recheck" && decisions.length === 1);
      decisions.push(ok);
      if (
        decisions.length === (scenario === "final check" ? 2 : 1) ||
        (scenario === "second crossing" && decisions.length === 2)
      ) {
        await crossGrantEpoch(epochs, previous);
        crossings++;
        if (scenario === "expiry")
          vi.spyOn(epochs, "fresh").mockImplementation(() =>
            startup.getStore() ? undefined : fresh(),
          );
        if (scenario === "shutdown") stop.abort();
      }
      return ok;
    });
    try {
      const warm = startup.run(true, () => host.warmBeforeServing(stop.signal));
      if (scenario === "initial check" || scenario === "final check") {
        await warm;
        expect(decisions).toEqual([true, true, true]);
        expect(host.current(name)?.storageReady?.()).toBe(true);
      } else {
        await expect(warm).rejects.toThrow(
          scenario === "second crossing" ? "grant_epoch_moved" : "during grant",
        );
        if (scenario === "second crossing") expect(decisions).toEqual([true, true]);
        else if (scenario === "denied on recheck") expect(decisions).toEqual([true, false]);
        else expect(decisions).toEqual([true]);
      }
      // A failed fixture write must not satisfy the expiry or shutdown refusal.
      expect(crossings).toBe(scenario === "second crossing" ? 2 : 1);
    } finally {
      startup.disable();
      vi.restoreAllMocks();
    }
  },
);

it.each([
  "published",
  "denied during probe",
  "denied after publication",
  "different generation",
  "changed epoch",
  "expired epoch",
  "unknown initial epoch",
  "stopping during recheck",
] as const)("rechecks a storage probe grant across reload: %s", async (scenario) => {
  const host = app.get(ExtensionHost);
  const registry = app.get(ExtensionRegistry);
  // Drain recovery from the preceding case before arming the next probe.
  await host.converge();
  const before = host.current(name);
  const release = gate();
  let recheck: Promise<void> | undefined;
  const read = authorization.readIsolatedGrant;
  const grant = vi.spyOn(authorization, "readIsolatedGrant");
  // Clear the old instance's idle entry so the delayed read belongs to the candidate.
  host["isolatedGrants"].revoke({ plugin: name });
  const { revoke } = armProbe(async () => {
    if (scenario === "unknown initial epoch") {
      // The cache schedules the check with a fresh epoch. Lose it before the host
      // callback runs and keep it unknown so equality alone cannot approve the read.
      recheck = host.revalidateIsolatedInvocations();
      const fresh = vi.spyOn(host["grantEpoch"], "fresh").mockReturnValue(undefined);
      try {
        await recheck;
      } finally {
        fresh.mockRestore();
      }
      return;
    }
    const entered = gate();
    grant.mockImplementationOnce(async (...args) => {
      const allowed = await read(...args);
      entered.open();
      await release.promise;
      return allowed && !scenario.startsWith("denied");
    });
    recheck = host.revalidateIsolatedInvocations();
    await Promise.race([
      entered.promise,
      recheck.then(() => {
        throw new Error("Periodic revalidation missed the replacement grant");
      }),
    ]);
    if (scenario === "denied during probe") {
      release.open();
      await recheck;
    }
  });
  const unsubscribe = registry.onChange((plugin, change) => {
    if (plugin === name && change === "instance" && scenario === "published") release.open();
  });
  try {
    if (scenario === "denied during probe" || scenario === "unknown initial epoch") {
      // Report only the generation if a failed probe unexpectedly publishes an instance.
      await expect(host.reload(name).then((instance) => instance.generation)).rejects.toThrow(
        "gate_epoch_moved",
      );
      expect(host.current(name)?.generation).toBe(before?.generation);
      expect(revoke).toHaveBeenCalledOnce();
      return;
    }
    const after = await host.reload(name);
    expect(after.generation).not.toBe(before?.generation);
    expect(host.current(name)?.generation).toBe(after.generation);
    expect(recheck).toBeDefined();
    // Same name and revision, different instance. A name or digest comparison would accept it.
    if (scenario === "different generation") vi.spyOn(registry, "current").mockReturnValue(before);
    if (scenario === "changed epoch" || scenario === "expired epoch") {
      vi.spyOn(host["grantEpoch"], "fresh").mockReturnValue(
        scenario === "changed epoch" ? "next" : undefined,
      );
    }
    // The instance is still current when shutdown starts. Finish the read in that window.
    if (scenario === "stopping during recheck") host["stopping"] = true;
    release.open();
    await recheck;
    if (scenario === "published") {
      expect(after.storageReady?.()).toBe(true);
      expect(revoke).not.toHaveBeenCalled();
    } else {
      expect(revoke).toHaveBeenCalledOnce();
    }
  } finally {
    release.open();
    if (scenario === "stopping during recheck") host["stopping"] = false;
    unsubscribe();
    onProbe = undefined;
    vi.restoreAllMocks();
  }
});

const admissionFailures = [
  "expired",
  "stopping",
  "two consecutive epoch crossings",
  "denied",
  "revoked after read",
] as const;

it.each(admissionFailures)(
  "refuses the first private storage admission when %s",
  async (scenario) => {
    const host = app.get(ExtensionHost);
    await host.converge();
    let previous: ReturnType<typeof armProbe> | undefined;
    if (scenario === "revoked after read") {
      previous = armProbe(async () => {});
      await host.reload(name);
      // Periodic revalidation visits retained grants only. Exercise a cold
      // cache and establish a real idle grant for the published instance.
      host["isolatedGrants"].revoke({ plugin: name });
      await previous.retain();
      expect(previous.revoke).not.toHaveBeenCalled();
    }
    const epochs = host["grantEpoch"];
    // Observe setup commits first so an old cached epoch cannot supply the crossing.
    if (scenario === "two consecutive epoch crossings")
      expect(await epochs.refreshAfterCommit()).toBeDefined();
    const read = authorization.readIsolatedGrant;
    const grant = vi.spyOn(authorization, "readIsolatedGrant");
    const admitted = vi.fn(async () => {});
    const decisions: boolean[] = [];
    let restoreGrant: (() => Promise<unknown>) | undefined;
    const { revoke } = armProbe(admitted);
    const admission = new AsyncLocalStorage<boolean>();
    beforeAdmission = () => {
      if (scenario === "two consecutive epoch crossings") {
        const crossEpoch: typeof read = async (db, scope) => {
          const previous = epochs.fresh();
          const ok = await read(db, scope);
          await crossGrantEpoch(epochs, previous);
          decisions.push(ok);
          return ok;
        };
        grant.mockImplementationOnce(crossEpoch).mockImplementationOnce(crossEpoch);
        return;
      }
      grant.mockImplementation(async (db, scope) => {
        if (!admission.getStore()) return read(db, scope);
        if (decisions.length) {
          const ok = await read(db, scope);
          decisions.push(ok);
          return ok;
        }
        const withdraw = async () => {
          const change = (state: "approved" | "revoked") =>
            db
              .updateTable("extension_revision_grants")
              .set({ state })
              .where("plugin", "=", name)
              .where("state", "=", state === "approved" ? "revoked" : "approved")
              .executeTakeFirstOrThrow();
          await change("revoked");
          restoreGrant = () => change("approved");
          await epochs.refreshAfterCommit();
        };
        if (scenario === "denied") await withdraw();
        const ok = await read(db, scope);
        decisions.push(ok);
        if (scenario === "revoked after read") {
          await withdraw();
          // Recheck the published instance before the first candidate read returns.
          await admission.exit(() => host.revalidateIsolatedInvocations());
        }
        if (scenario === "expired") vi.spyOn(epochs, "fresh").mockReturnValue(undefined);
        if (scenario === "stopping") host["stopping"] = true;
        return ok;
      });
    };
    try {
      await expect(
        admission.run(true, () => host.reload(name)).then((i) => i.generation),
      ).rejects.toThrow("during backend");
      expect(admitted).not.toHaveBeenCalled();
      expect(revoke).toHaveBeenCalledOnce();
      if (scenario === "two consecutive epoch crossings") expect(decisions).toEqual([true, true]);
      else if (scenario === "revoked after read") {
        expect(previous?.revoke).toHaveBeenCalledOnce();
        expect(decisions).toEqual([true, false]);
      } else expect(decisions).toEqual([scenario !== "denied"]);
    } finally {
      if (scenario === "stopping") host["stopping"] = false;
      onProbe = undefined;
      beforeAdmission = undefined;
      admission.disable();
      vi.restoreAllMocks();
      await restoreGrant?.();
    }
  },
);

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
