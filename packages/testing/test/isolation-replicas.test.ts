import { createHook } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import * as kernel from "@capybara-hq/kernel";
import { type BootstrapManifest, bootstrapFileName } from "@capybara-hq/plugin-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as containers from "../src/containers.js";
import { sharedPgAdminUrl, startPostgresContainer, type TestContainer } from "../src/containers.js";
import * as replicas from "../src/dual-replica.js";
import { fakeExtensionDir, packFixture, packPluginArchive } from "../src/fixtures.js";
import {
  type IsolatedDualReplicaInput,
  type IsolatedReplicaStart,
  type IsolatedTestKernelInput,
  isolatedReplicaConfig,
  startIsolatedDualReplica,
  startIsolatedTestKernel,
} from "../src/isolation/index.js";
import * as preparation from "../src/isolation/kernel.js";

// The isolated dual-replica harness fails closed without the second dockerd, in both child
// replicas: a plugin that needs full access gets no grant and the kernel refuses it; a plugin the
// kernel admits but cannot run isolated (the supervisor's probe fails against an Engine that is
// not there) fails the child's own `expectIsolated`; and the admission seam reaches the children
// over their start IPC message (with `browserFullAccess` a plugin with a client is admitted, then
// fails only on the probe). Needs Docker for PostgreSQL and Valkey only.

const ENGINE_NOWHERE = "http://127.0.0.1:9";

let work: string;
let database: { adminUrl: string; socket: string };
const owned: TestContainer[] = [];
const outcomes: Record<string, PromiseSettledResult<unknown>> = {};

const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
  p.then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason: unknown) => ({ status: "rejected", reason }) as const,
  );

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "isolation-replicas-")));
  let adminUrl = sharedPgAdminUrl();
  if (adminUrl === undefined) {
    const pg = await startPostgresContainer();
    owned.push(pg);
    adminUrl = pg.url;
  }
  const stack = {
    isolation: { engineUrl: ENGINE_NOWHERE, image: `sha256:${"0".repeat(64)}`, socketDir: work },
  };
  const postgres = { adminUrl, socket: join(work, ".s.PGSQL.5432") };
  database = postgres;
  const channel = (await packFixture("fake-im", work)).file;
  const client = (await packFixture("fake-client", work)).file;
  const trigger = (await packFixture("isolation-trigger-source", work)).file;
  const start = async (extensions: string[], admission?: Record<string, object>) => {
    const harness = await startIsolatedDualReplica({
      stack,
      postgres,
      extensions,
      ...(admission !== undefined && { admission }),
      roles: [["api"], ["api"]],
    });
    // not expected: stop what started so the file does not leak replicas
    await harness.stop();
    return harness;
  };
  outcomes.fullAccess = await settle(start([channel]));
  outcomes.probe = await settle(start([trigger]));
  outcomes.admitted = await settle(start([client], { "fake-client": { browserFullAccess: true } }));
});

afterAll(async () => {
  await Promise.all(owned.map((c) => c.stop()));
  if (work) await rm(work, { recursive: true, force: true });
});

const messageOf = (r: PromiseSettledResult<unknown> | undefined) =>
  r?.status === "rejected" ? String((r.reason as Error).message) : "it started";

describe("startIsolatedDualReplica fails closed", () => {
  it("refuses a plugin that needs full access: no grant, and the kernels refuse to start it", () => {
    expect(messageOf(outcomes.fullAccess)).toMatch(
      /^isolated test kernel refused: fake-im needs full access \(server\), so it was not approved/,
    );
  });

  it("fails in the child when an admitted plugin does not run isolated", () => {
    expect(messageOf(outcomes.probe)).toMatch(
      /replica failed to start \(index \d\): expected isolation-trigger-source to run isolated, but the isolation supervisor fails its \w+ check/,
    );
  });

  it("hands the admission seam to the children over IPC", () => {
    // without the seam the kernel refuses the client's browser realm; with it, only the probe fails
    const message = messageOf(outcomes.admitted);
    expect(message).not.toContain("needs full access");
    expect(message).toMatch(
      /replica failed to start \(index \d\): expected fake-client to run isolated, but the isolation supervisor fails/,
    );
  });
});

const identity = {
  name: "supplied-store",
  packageName: "@capybara-hq/test-plugin-supplied-store",
  version: "0.2.0",
};

function integrity(bytes: Uint8Array) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

async function packStore(withDeviceProvider = false) {
  const dir = await mkdtemp(join(work, "source-"));
  await cp(fakeExtensionDir("isolation-object-store"), dir, {
    recursive: true,
    filter: (path) => !path.endsWith("/node_modules"),
  });
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(dir, "node_modules"),
  );
  for (const relative of ["package.json", ".capybara-plugin/plugin.json", "src/index.ts"]) {
    const path = join(dir, relative);
    let source = (await readFile(path, "utf8"))
      .replace("isolation-object-store", identity.name)
      .replace('"0.1.0"', JSON.stringify(identity.version));
    if (withDeviceProvider && relative === "src/index.ts") {
      source = source.replace(
        "provides: [",
        'provides: [{ value: "device-provider@2", purpose: { en: "Test device provider", zh: "测试设备提供方" } },',
      );
    }
    await writeFile(path, source);
  }
  return packPluginArchive(dir, await mkdtemp(join(work, "packed-")));
}

describe("supplied required store preparation", () => {
  let original: Buffer;
  let consumer: Awaited<ReturnType<typeof packFixture>>;
  let provider: string;
  let input: ReturnType<typeof options>;

  function options(file: string) {
    return {
      stack: {
        isolation: {
          engineUrl: ENGINE_NOWHERE,
          image: `sha256:${"0".repeat(64)}`,
          socketDir: work,
        },
      },
      postgres: database,
      extensions: [consumer.file],
      storage: {
        isolated: true as const,
        s3: {
          endpoint: "https://storage.isolation.test",
          region: "test",
          bucket: "fixture",
          accessKey: "test",
          secretKey: "test",
        },
      },
      requiredStoreArchive: { ...identity, file, integrity: integrity(original) },
    };
  }

  beforeAll(async () => {
    original = await readFile((await packStore()).file);
    consumer = await packFixture("fake-storage-user", work);
    provider = (await packFixture("isolation-object-store", work)).file;
  });

  beforeEach(async () => {
    const file = join(work, "caller.tgz");
    await writeFile(file, original);
    input = options(file);
    vi.spyOn(replicas, "startReplica").mockRejectedValue(new Error("unexpected child launch"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function start(candidate: IsolatedDualReplicaInput) {
    const pair = await startIsolatedDualReplica(candidate);
    await pair.stop();
  }

  describe("before allocating services", () => {
    beforeEach(() => {
      vi.spyOn(containers, "startTestRedis").mockRejectedValue(new Error("unexpected Redis"));
    });

    it("rejects an unknown deviceHostServices plugin before allocating services", async () => {
      await expect(
        start({ ...input, deviceHostServices: { unknown: ["agents"] } }),
      ).rejects.toThrow("unknown plugin unknown");
    });

    it.each(["packageName", "name", "version"] as const)(
      "checks pinned %s independently",
      async (key) => {
        input.requiredStoreArchive[key] = key === "version" ? "0.2.1" : "other-store";
        await expect(start(input)).rejects.toThrow(new RegExp(key, "i"));
      },
    );

    it("rejects a valid substitute and damaged bytes against the original SRI", async () => {
      for (const bytes of [consumer.bytes, original.subarray(0, -1)]) {
        await writeFile(input.requiredStoreArchive.file, bytes);
        await expect(start(input)).rejects.toThrow(/integrity mismatch/i);
      }
    });

    it("requires the store point even when the consumer identity and SRI match", async () => {
      input.requiredStoreArchive = {
        name: "fake-storage-user",
        packageName: "@capybara-hq/test-plugin-fake-storage-user",
        version: "0.1.0",
        file: consumer.file,
        integrity: integrity(consumer.bytes),
      };
      input.extensions = [(await packFixture("isolation-trigger-source", work)).file];
      await expect(start(input)).rejects.toThrow(/object-store@1/);
    });

    it("enforces both the configured limit and the hard ceiling", async () => {
      const limited = (maxBytes: number) => start({ ...input, config: { packages: { maxBytes } } });
      await expect(limited(original.length - 1)).rejects.toThrow(/exceeds.*bytes/i);
      await truncate(input.requiredStoreArchive.file, 64 * 1024 * 1024 + 1);
      await expect(limited(128 * 1024 * 1024)).rejects.toThrow(/exceeds.*bytes/i);
    });

    it("refuses duplicate names and competing providers", async () => {
      const duplicate = (file: string) => start({ ...input, extensions: [consumer.file, file] });
      await expect(duplicate(input.requiredStoreArchive.file)).rejects.toThrow(/supplied-store/);
      await expect(duplicate(consumer.file)).rejects.toThrow(/fake-storage-user/);
      await expect(duplicate(provider)).rejects.toThrow(/object-store@1/);
    });
  });

  const service = kernel.BootstrapReviewService.prototype;

  function firstResult<T>(spy: {
    mock: { results: readonly ({ type: "return"; value: T } | { type: "throw" | "incomplete" })[] };
  }): T {
    const first = spy.mock.results[0];
    if (first?.type !== "return") throw new Error("expected a recorded return value");
    return first.value;
  }

  it("ignores the dual option on the same object at the single-kernel entry", async () => {
    const dual: IsolatedDualReplicaInput = input;
    const single: IsolatedTestKernelInput = dual;
    const { stack, postgres, extensions, storage } = input;
    const approve = vi.spyOn(service, "approve");
    const launch = vi.spyOn(kernel, "startKernelApp").mockImplementation(async (_, options) => {
      const entries = options?.bootstrapManifest?.plugins;
      expect(entries).toEqual([
        expect.objectContaining({ name: "isolation-object-store", required: true }),
      ]);
      const dir = options?.bootstrap?.dir;
      if (!dir) throw new Error("missing offline directory");
      expect(await readdir(dir)).toEqual(["isolation-object-store-0.1.0.tgz"]);
      throw new Error("observed single preparation");
    });
    await rm(input.requiredStoreArchive.file);
    for (const candidate of [single, { stack, postgres, extensions, storage }]) {
      await expect(startIsolatedTestKernel(candidate)).rejects.toThrow(
        "observed single preparation",
      );
    }
    expect(launch).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(2);
    for (const result of approve.mock.results) {
      if (result.type !== "return") throw new Error("approval did not return");
      expect((await result.value).granted).toEqual([
        expect.objectContaining({ name: "isolation-object-store", version: "0.1.0" }),
      ]);
    }
  });

  // No "missing seam" case since catalog 15: object-store@1 is isolatable without the seam.
  it.each(["extra forcing key", "missing archive"])(
    "blocks approval and child launch on %s",
    async (fault) => {
      const approve = vi.spyOn(service, "approve");
      const review = vi.spyOn(service, "review");
      if (fault === "extra forcing key") {
        const forced = await packStore(true);
        input.requiredStoreArchive.file = forced.file;
        input.requiredStoreArchive.integrity = integrity(await readFile(forced.file));
      } else {
        const collect = service.collect;
        vi.spyOn(service, "collect").mockImplementation(async function (
          this: kernel.BootstrapReviewService,
          options,
        ) {
          if (!options.dir) throw new Error("missing offline directory");
          await rm(join(options.dir, `${identity.name}-${identity.version}.tgz`));
          return collect.call(this, options);
        });
      }
      await expect(start(input)).rejects.toThrow(/bootstrap review/i);
      expect(review).toHaveBeenCalledTimes(1);
      const batch = await firstResult(review);
      expect(batch.complete).toBe(fault !== "missing archive");
      expect(batch.entries[0]?.name).toBe(identity.name);
      // The supplied store is a third-party provider without a dial-in or engine declaration.
      if (batch.complete)
        expect(batch.entries[0]?.display?.execution.realms.server).toContain(
          "execution.provider.unsupported:device-provider@2:cloud",
        );
      expect(approve).not.toHaveBeenCalled();
      expect(replicas.startReplica).not.toHaveBeenCalled();
    },
  );

  // Only the four transition cases stop at the mocked launch boundary. The older
  // unavailable-Engine cases above still run their own real child processes.
  function captureLaunch(
    inspect?: (prepared: preparation.PreparedIsolatedKernel) => Promise<void>,
  ) {
    let processes = 0;
    const hook = createHook({
      init(_, type) {
        if (type === "PROCESSWRAP") processes++;
      },
    });
    const prepare = preparation.prepareIsolatedKernel;
    const prepared = vi
      .spyOn(preparation, "prepareIsolatedKernel")
      .mockImplementation(async (...args) => {
        const result = await prepare(...args);
        await inspect?.(result);
        // Observe precisely the launch interval, excluding service allocation and teardown.
        args[2].push(async () => {
          hook.disable();
        });
        hook.enable();
        return result;
      });
    const boundary = new Error("captured replica start");
    const starts = vi.mocked(replicas.startReplica).mockRejectedValue(boundary);
    return {
      async verify(pending: Promise<void>) {
        try {
          await expect(pending).rejects.toBe(boundary);
        } finally {
          hook.disable();
        }
        console.info("Supplied launch counters", {
          intercepted: starts.mock.calls.length,
          processes,
        });
        expect(processes).toBe(0);
        expect(starts.mock.calls.map(([, index]) => index)).toEqual([0, 1]);
        const result = await firstResult(prepared);
        for (const [payload, index] of starts.mock.calls) {
          const iso = payload.isolated as IsolatedReplicaStart;
          const manifest = payload.bootstrapManifest as BootstrapManifest;
          expect(iso.requiredStore).toEqual({
            mode: "supplied",
            name: identity.name,
            version: identity.version,
            sha256: createHash("sha256").update(original).digest("hex"),
            sha512: createHash("sha512").update(original).digest("hex"),
          });
          expect(iso.plugins).toEqual(["fake-storage-user", identity.name]);
          expect(iso.seams.admission?.[identity.name]).toEqual({ objectStoreFixture: true });
          expect(iso.config.extensions).toEqual(result.config.extensions);
          expect(manifest).toEqual(result.bootstrap?.bootstrapManifest);
          const bootstrap = payload.bootstrap as kernel.KernelAppOptions["bootstrap"];
          expect(bootstrap).toEqual(result.bootstrap?.bootstrap);
          expect(() =>
            isolatedReplicaConfig(iso, String(index), [], manifest, bootstrap),
          ).not.toThrow();
        }
        return result;
      },
    };
  }

  it.each(["append a provider", "change admission and config", "replace declared bytes"])(
    "uses the original declared inputs through ordinary grants when callers %s",
    async (change) => {
      const declared = join(work, "declared.tgz");
      await writeFile(declared, consumer.bytes);
      const extensions = [declared];
      const admission = { "fake-storage-user": { browserFullAccess: true as const } };
      const extensionConfig = { "fake-storage-user": { marker: "initial" } };
      const config = { extensionConfig };
      const launch = captureLaunch();
      const record = vi.spyOn(kernel.ExtensionRevisionGrants.prototype, "record");
      const display = vi.spyOn(kernel, "bootstrapRevisionDisplay");
      const approve = vi.spyOn(service, "approve");
      const open = vi.spyOn(kernel, "openExtensionCli");
      const sha512 = createHash("sha512").update(consumer.bytes).digest("hex");

      if (change === "replace declared bytes") {
        // Redis allocation follows the declaration checks and precedes ordinary grants.
        const allocate = containers.startTestRedis;
        vi.spyOn(containers, "startTestRedis").mockImplementationOnce(async (...args) => {
          await writeFile(declared, original);
          return allocate(...args);
        });
      }

      const pending = start({ ...input, extensions, admission, config });
      if (change === "append a provider") extensions.push(input.requiredStoreArchive.file);
      if (change === "change admission and config") {
        Object.assign(admission, { [identity.name]: { objectStoreFixture: true } });
        Object.assign(admission["fake-storage-user"], { browserFullAccess: false });
        Object.assign(extensionConfig, { [identity.name]: { endpoint: "changed" } });
        extensionConfig["fake-storage-user"].marker = "changed";
      }

      const result = await launch.verify(pending);
      const [staged] = result.config.extensions;
      expect(result.refusal).toBe("");
      expect(display.mock.calls.map(([revision]) => [revision.name, revision.sha512])).toEqual([
        ["fake-storage-user", sha512],
      ]);
      expect(approve).toHaveBeenCalledOnce();
      expect(record.mock.calls.map(([grant]) => grant.revision)).toEqual([
        { plugin: "fake-storage-user", version: "0.1.0", sha512 },
        {
          plugin: identity.name,
          version: identity.version,
          sha512: createHash("sha512").update(original).digest("hex"),
        },
      ]);
      expect(result.config.extensions).toEqual([staged]);
      expect(result.configInput.extensions).toEqual([staged]);
      expect(result.config.extensionConfig["fake-storage-user"]).toEqual({ marker: "initial" });
      const deployment = result.config.extensionConfig[identity.name] as { endpoint?: string };
      expect(deployment?.endpoint === input.storage.s3.endpoint).toBe(true);
      expect(result.seams?.admission).toEqual({
        "fake-storage-user": { browserFullAccess: true },
        [identity.name]: { objectStoreFixture: true },
      });
      const calls = open.mock.calls.filter(([effective]) => effective.extensions.length > 0);
      expect(calls).toHaveLength(2);
      for (const [effective] of calls) {
        expect(effective.extensions).toEqual([staged]);
        expect(isDeepStrictEqual(effective.db, result.db)).toBe(true);
        expect(effective.db.rls).toBe("enforce");
        expect(effective.redis.url === result.redisUrl).toBe(true);
      }
      expect(calls[0]?.[2]?.[kernel.KERNEL_ISOLATION_TEST_SEAMS]?.admission).toEqual({
        "fake-storage-user": { browserFullAccess: true },
      });

      // The launcher owns its staged file only. Caller files must survive launch cleanup.
      if (!staged) throw new Error("missing staged declaration");
      expect(staged).not.toBe(declared);
      await expect(readdir(dirname(staged))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(declared)).toEqual(
        change === "replace declared bytes" ? original : Buffer.from(consumer.bytes),
      );
    },
  );

  it("pins both start messages and releases resources on intercepted launch", async () => {
    const collect = vi.spyOn(service, "collect");
    const review = vi.spyOn(service, "review");
    const approve = vi.spyOn(service, "approve");
    const redis = vi.spyOn(containers, "startTestRedis");
    const fresh = vi.spyOn(containers, "createFreshDatabase");
    const file = input.requiredStoreArchive.file;
    const sha512 = createHash("sha512").update(original).digest("hex");
    const sha256 = createHash("sha256").update(original).digest("hex");
    const directories: string[] = [];
    const launch = captureLaunch(async (prepared) => {
      const dir = prepared.bootstrap?.bootstrap?.dir;
      const entries = prepared.bootstrap?.bootstrapManifest?.plugins;
      const entry = entries?.[0];
      if (!dir || !entry) throw new Error("missing offline store");
      directories.push(dir, prepared.config.extensionHost.dir);
      vi.spyOn(await firstResult(redis), "stop");
      vi.spyOn(await firstResult(fresh), "drop");
      await writeFile(file, consumer.bytes);
      expect(entries).toEqual([
        {
          name: identity.name,
          version: identity.version,
          source: "workspace",
          path: "plugins/supplied-store",
          required: true,
          integrity: integrity(original),
        },
      ]);
      expect(await readFile(join(dir, bootstrapFileName(entry)))).toEqual(original);
      expect(prepared.plugins).toEqual(["fake-storage-user", identity.name]);
      expect(prepared.seams?.admission).toEqual({ [identity.name]: { objectStoreFixture: true } });
      expect(prepared.installedRevision).toMatchObject({
        mode: "supplied",
        name: identity.name,
        version: identity.version,
        sha512,
        sha256,
      });
    });
    const pending = start(input);
    Object.assign(input.requiredStoreArchive, {
      name: "changed",
      packageName: "changed",
      version: "9.9.9",
      integrity: "",
      file: consumer.file,
    });
    Object.assign(input.storage, { isolated: false });
    await launch.verify(pending);
    expect(collect).toHaveBeenCalledWith(
      expect.objectContaining({ network: false, declared: false }),
    );
    const batch = await firstResult(review);
    expect(batch.complete).toBe(true);
    expect(batch.entries).toEqual([
      expect.objectContaining({
        origin: "manifest",
        required: true,
        name: identity.name,
        version: identity.version,
        sha512,
        status: "approvable",
      }),
    ]);
    expect(batch.entries[0]?.display?.execution.realms).toEqual({});
    expect(approve).toHaveBeenCalledWith(await firstResult(collect), batch.hash, "cli");
    expect((await firstResult(approve)).granted).toEqual([
      expect.objectContaining({ name: identity.name, version: identity.version }),
    ]);
    expect(directories).toHaveLength(2);
    for (const dir of directories)
      await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
    for (const cleanup of [(await firstResult(redis)).stop, (await firstResult(fresh)).drop]) {
      expect(cleanup).toHaveBeenCalledOnce();
      await expect(vi.mocked(cleanup).mock.results[0]?.value).resolves.toBeUndefined();
    }
  });
});
