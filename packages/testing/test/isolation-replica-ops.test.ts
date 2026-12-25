import { createHook } from "node:async_hooks";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { EventEmitter } from "node:events";
import {
  currentScope,
  ExtensionHost,
  ExtensionRegistry,
  KernelConfigSchema,
  PrefixedStorage,
  StorageService,
} from "@capybara-hq/kernel";
import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryObjectStore } from "../../kernel/test/storage/memory-store.js";
import { type Runner, requestReplica } from "../src/dual-replica.js";
import {
  expectStopsServing,
  isolatedKernelConfig,
  isolatedKernelConfigInput,
  isolatedReplicaConfig,
} from "../src/isolation/index.js";
import { replicaOps } from "../src/isolation/replica-ops.js";

let nativeRequests = 0;
const resolver = createHook({
  init(_, type) {
    if (["GETADDRINFOREQWRAP", "GETNAMEINFOREQWRAP", "QUERYWRAP"].includes(type)) nativeRequests++;
  },
});
const refuse = (): never => {
  throw new Error("Unexpected name resolution in replica unit tests");
};
const lookup = vi.spyOn(dns, "lookup").mockImplementation(refuse);
const asyncLookup = vi.spyOn(dnsPromises, "lookup").mockImplementation(refuse);
beforeAll(() => {
  resolver.enable();
});
afterAll(() => {
  resolver.disable();
  const attempts = lookup.mock.calls.length + asyncLookup.mock.calls.length;
  lookup.mockRestore();
  asyncLookup.mockRestore();
  console.info("Replica DNS counters", { attempts, nativeRequests });
  expect({ attempts, nativeRequests }).toEqual({ attempts: 0, nativeRequests: 0 });
});

// Unit tests of the isolated dual-replica harness's pure parts: the config a replica child parses,
// the operations it answers over IPC (against a fake kernel), and `expectStopsServing`.

const db = KernelConfigSchema.shape.db.parse({ url: "postgres://u:p@127.0.0.1:5432/cap_test" });
const options = {
  redisUrl: "redis://127.0.0.1:6379",
  db,
  isolation: {
    engineUrl: "http://127.0.0.1:2375",
    image: `sha256:${"a".repeat(64)}`,
    socketDir: "/srv/state/stage",
    postgresSocket: "/tmp/cis-pg-x/.s.PGSQL.5432",
  },
  extensions: ["/tmp/a.tgz"],
  cacheDir: "/tmp/cache",
};

describe("isolatedReplicaConfig", () => {
  it("parses to the single kernel's config with the replica's id, roles, port and cache", () => {
    const input = isolatedKernelConfigInput(options);
    // JSON-safe: what crosses the IPC channel is what the parent built
    const sent = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
    const config = KernelConfigSchema.parse(isolatedReplicaConfig({ config: sent }, "1", ["api"]));
    const single = isolatedKernelConfig(options);
    expect(config.http.replicaId).toBe("1");
    expect(config.http.port).toBe(0);
    expect(config.roles).toEqual(["api"]);
    expect(config.extensionHost.dir).toBe("/tmp/cache/replica-1");
    expect(config.extensionHost.isolation).toEqual(single.extensionHost.isolation);
    expect(config.extensions).toEqual(single.extensions);
    expect(config.extensionPermissions.autoApprove).toBe(false);
    expect(config.net.allowInsecureLoopback).toBe(false);
  });

  it("refuses a config that auto-approves, lifts loopback or lacks isolation", () => {
    const input = isolatedKernelConfigInput(options);
    expect(() =>
      isolatedReplicaConfig(
        { config: { ...input, extensionPermissions: { autoApprove: true } } },
        "0",
        ["api"],
      ),
    ).toThrow("autoApprove and net.allowInsecureLoopback off");
    expect(() =>
      isolatedReplicaConfig({ config: { ...input, net: { allowInsecureLoopback: true } } }, "0", [
        "api",
      ]),
    ).toThrow("autoApprove and net.allowInsecureLoopback off");
    expect(() =>
      isolatedReplicaConfig({ config: { ...input, extensionHost: { dir: "/x" } } }, "0", ["api"]),
    ).toThrow("needs extensionHost.isolation");
  });
});

describe("replicaOps", () => {
  function fakeApp() {
    const refreshed: string[] = [];
    const host = {
      isolationRecord: () => ({ probe: { result: { ok: true }, at: new Date() }, placement: [] }),
      refreshIsolatedOrgIntent: async (orgId: string) => {
        refreshed.push(orgId);
      },
      revokeIsolatedInvocations: () => "live",
      revalidateIsolatedInvocations: async () => "live",
      fenceRevocation: async (plugin: string) => {
        refreshed.push(`fence:${plugin}`);
      },
    };
    const registry = {
      current: (name: string) => (name === "iso" ? { isolated: true } : undefined),
    };
    const app = {
      get: (token: unknown) => {
        if (token === ExtensionHost) return host;
        if (token === ExtensionRegistry) return registry;
        throw new Error("unexpected token");
      },
    } as never;
    return { app, host, refreshed };
  }

  it("answers the tier and the isolation assertion", async () => {
    const ops = replicaOps(fakeApp().app);
    expect(await ops.run("tier", ["iso"])).toBe("isolated");
    expect(await ops.run("tier", ["gone"])).toBe("not_loaded");
    await expect(ops.run("expectIsolated", ["iso"])).resolves.toBeUndefined();
    await expect(ops.run("expectIsolated", ["gone"])).rejects.toThrow("serves no instance");
  });

  it("fences an org now and drops the hints for good", async () => {
    const { app, host, refreshed } = fakeApp();
    const ops = replicaOps(app);
    await ops.run("fence", ["org-1"]);
    expect(refreshed).toEqual(["org-1"]);
    await ops.run("dropHints", []);
    expect(host.revokeIsolatedInvocations()).toBeUndefined();
    await host.refreshIsolatedOrgIntent("org-2");
    expect(refreshed).toEqual(["org-1"]);
    // the test's own fence still refreshes after the hints are dropped
    await ops.run("fence", ["org-3"]);
    expect(refreshed).toEqual(["org-1", "org-3"]);
  });

  it("swallows a sibling's grant revocation hint too and records every dropped hint", async () => {
    const { app, host, refreshed } = fakeApp();
    const ops = replicaOps(app);
    expect(await ops.run("droppedHints", [])).toEqual([]);
    await ops.run("dropHints", []);
    await host.fenceRevocation("iso");
    host.revokeIsolatedInvocations();
    await host.revalidateIsolatedInvocations();
    expect(refreshed).toEqual([]);
    expect(await ops.run("droppedHints", [])).toEqual([
      "fenceRevocation",
      "revokeIsolatedInvocations",
      "revalidateIsolatedInvocations",
    ]);
  });

  it("refuses unknown operations and bad arguments", async () => {
    const ops = replicaOps(fakeApp().app);
    await expect(ops.run("shell" as never, [])).rejects.toThrow(
      "unknown isolated replica operation",
    );
    await expect(ops.run("tier", [42])).rejects.toThrow("plugin must be a string");
    await expect(ops.run("fence", [""])).rejects.toThrow("orgId must be a string");
  });
});

describe("expectStopsServing", () => {
  it("resolves once the replica serves no instance", async () => {
    const tiers = ["isolated", "isolated", "not_loaded"] as const;
    let i = 0;
    const replica = {
      index: 1,
      executionTier: async () => tiers[Math.min(i++, 2)] ?? "not_loaded",
    };
    const elapsed = await expectStopsServing(replica, "p", { withinMs: 5_000, pollMs: 1 });
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(i).toBe(3);
  });

  it("rejects with the last tier when the deadline passes", async () => {
    const replica = { index: 1, executionTier: async () => "isolated" as const };
    await expect(expectStopsServing(replica, "p", { withinMs: 0, pollMs: 1 })).rejects.toThrow(
      "expected replica 1 to stop serving p within 0 ms, but it still runs it (isolated)",
    );
  });
});

const binding = {
  mode: "supplied" as const,
  name: "supplied-store",
  version: "0.2.0",
  sha256: "ab".repeat(32),
  sha512: "cd".repeat(64),
};

function message(name = binding.name) {
  return {
    config: isolatedKernelConfigInput(options),
    plugins: ["fake-storage-user", name],
    seams: { admission: { [name]: { objectStoreFixture: true as const } } },
  };
}

const fixturePaths = {
  "supplied-store": "plugins/supplied-store",
  "isolation-object-store": "plugins/isolation-object-store",
  second: "plugins/second",
} as const;

function entry(name: keyof typeof fixturePaths = "supplied-store") {
  return {
    name,
    source: "workspace" as const,
    path: fixturePaths[name],
    version: binding.version,
    required: true,
    integrity: `sha512-${Buffer.from(binding.sha512, "hex").toString("base64")}`,
  };
}

describe("required store classification before startup", () => {
  const supplied = { ...message(), requiredStore: binding };
  const manifest = { schemaVersion: 1 as const, plugins: [entry()] };

  const offline = { dir: "/synthetic/offline" };

  it.each([undefined, {}, { dir: "" }, { dir: "   " }, { dir: "relative" }])(
    "requires an explicit offline bootstrap directory %#",
    (bootstrap) => {
      expect(() => isolatedReplicaConfig(supplied, "0", [], manifest, bootstrap)).toThrow(
        /required store.*offline directory/i,
      );
    },
  );

  it("cannot hide the only required entry in an extra manifest", () => {
    const bootstrap = { ...offline, extraManifest: "/synthetic/must-not-open.json" };
    expect(() => isolatedReplicaConfig(message(), "0", [], undefined, bootstrap)).toThrow(
      /required store.*extraManifest/i,
    );
  });

  it.each(["supplied-store", "isolation-object-store"] as const)(
    "refuses an extra manifest without opening it for %s",
    (name) => {
      const start = name === binding.name ? supplied : message(name);
      const bootstrap = { ...offline, extraManifest: "/synthetic/must-not-open.json" };
      const pins = { ...manifest, plugins: [entry(name)] };
      expect(() => isolatedReplicaConfig(start, "0", [], pins, bootstrap)).toThrow(
        /required store.*extraManifest/i,
      );
    },
  );

  it("accepts the exact supplied binding, declared-only and generated starts", () => {
    const legacy = "isolation-object-store";
    expect(() => isolatedReplicaConfig(supplied, "0", ["api"], manifest, offline)).not.toThrow();
    expect(() => isolatedReplicaConfig(message(), "0", ["api"])).not.toThrow();
    expect(() =>
      isolatedReplicaConfig(
        message(legacy),
        "0",
        ["api"],
        {
          ...manifest,
          plugins: [entry(legacy)],
        },
        offline,
      ),
    ).not.toThrow();
  });

  it("requires the binding and manifest independently", () => {
    expect(() => isolatedReplicaConfig(message(), "0", [], manifest, offline)).toThrow(
      /required store/i,
    );
    expect(() => isolatedReplicaConfig(supplied, "0", [], undefined, offline)).toThrow(
      /required store/i,
    );
  });

  it.each([
    { mode: "generated" },
    { name: "other" },
    { version: "0.3.0" },
    { sha512: "01".repeat(64) },
    { sha512: `${binding.sha512}00` },
    { sha256: "bad" },
  ])("rejects a mismatched binding %o", (patch) => {
    const changed = { ...supplied, requiredStore: { ...binding, ...patch } };
    expect(() =>
      isolatedReplicaConfig(changed as typeof supplied, "0", [], manifest, offline),
    ).toThrow(/required store/i);
  });

  it.each([
    { plugins: [] },
    { plugins: [entry(), entry("second")] },
    { plugins: [{ ...entry(), required: false }] },
    { plugins: [{ ...entry(), source: "npm", npm: "synthetic" }] },
    { plugins: [entry("isolation-object-store")] },
  ])("refuses missing, ambiguous or inconsistent workspace entries %#", (change) => {
    expect(() =>
      isolatedReplicaConfig(
        supplied,
        "0",
        [],
        {
          ...manifest,
          ...change,
        } as typeof manifest,
        offline,
      ),
    ).toThrow(/required store/i);
  });

  it.each([
    { plugins: ["fake-storage-user"] },
    { plugins: [binding.name, binding.name] },
    { seams: {} },
    {
      seams: {
        admission: {
          ...message().seams.admission,
          "fake-storage-user": { objectStoreFixture: true as const },
        },
      },
    },
    { seams: { admission: { other: { objectStoreFixture: true as const } } } },
    {
      seams: {
        admission: {
          [binding.name]: { objectStoreFixture: true as const, browserFullAccess: true as const },
        },
      },
    },
  ])("requires unambiguous membership and the exact seam %#", (change) => {
    expect(() =>
      isolatedReplicaConfig({ ...supplied, ...change }, "0", [], manifest, offline),
    ).toThrow(/required store/i);
  });
});

function storageHost() {
  const store = {
    put: vi.fn(async () => ({ size: 14 })),
    get: vi.fn(async () => ({ body: new Response("storage").body })),
    head: vi.fn(),
    uri: vi.fn(() => "synthetic"),
  };
  const state = {
    owner: {
      name: binding.name,
      version: binding.version,
      sha256: binding.sha256,
      isolated: true,
      source: "install",
      storageReady: () => true,
      provided: new Map([["object-store@1", store]]),
    },
    elected: store,
  };
  const host = {
    refreshIsolatedOrgIntent: vi.fn(),
    isolationRecord: () => ({ probe: { result: { ok: true } } }),
    current: (name: string) => (name === state.owner.name ? state.owner : undefined),
    instances: () => [state.owner, { name: "fake-storage-user" }],
    get: vi.fn((_: string, name?: string) =>
      name ? state.owner.provided.get("object-store@1") : state.elected,
    ),
    assertStorageReady: vi.fn(),
    reload: vi.fn(),
    converge: vi.fn(),
  };
  const app = {
    get(token: unknown) {
      if (token === ExtensionHost || token === ExtensionRegistry) return host;
      throw new Error("unexpected token");
    },
  } as never;
  return { app, host, state, store };
}

describe("supplied store receiver", () => {
  it.each(["digest", "source", "tier", "version", "election", "readiness"])(
    "refuses a stale %s before IPC ready",
    (fault) => {
      const { app, state, store } = storageHost();
      if (fault === "digest") state.owner.sha256 = "ef".repeat(32);
      if (fault === "source") state.owner.source = "config";
      if (fault === "tier") state.owner.isolated = false;
      if (fault === "version") state.owner.version = "0.3.0";
      if (fault === "election") state.elected = { ...store };
      if (fault === "readiness") state.owner.storageReady = () => false;
      expect(() => replicaOps(app, binding)).toThrow(/required store/i);
      expect(store.get).not.toHaveBeenCalled();
      expect(store.put).not.toHaveBeenCalled();
    },
  );

  it("rejects malformed requests and fixture-only actions before storage lookup", async () => {
    const { app, host, store } = storageHost();
    const ops = replicaOps(app, binding);
    host.get.mockClear();
    for (const args of [
      undefined,
      null,
      "read",
      { 0: "read", length: 1 },
      [],
      ["write", "extra"],
      ["unknown"],
      ["uri"],
      ["throttle"],
      ["crash"],
      ["reload"],
      ["recover"],
    ]) {
      await expect(ops.run("storage", args as unknown[])).rejects.toThrow(/supplied.*action/i);
    }
    for (const method of [
      host.get,
      host.reload,
      host.converge,
      store.get,
      store.put,
      store.head,
      store.uri,
    ]) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("observes the elected install and dispatches only the fixed write and range", async () => {
    const { app, store } = storageHost();
    const ops = replicaOps(app, binding);
    await expect(ops.run("storage", ["installed"])).resolves.toMatchObject({
      source: "install",
      sha256: binding.sha256,
      ready: true,
      elected: true,
      order: [binding.name, "fake-storage-user"],
    });
    await expect(ops.run("storage", ["write"])).resolves.toBe(14);
    expect(store.put).toHaveBeenCalledWith(
      "deployment/shared",
      new TextEncoder().encode("shared storage"),
      { contentType: "text/plain" },
    );
    await expect(ops.run("storage", ["read"])).resolves.toBe("storage");
    expect(store.get).toHaveBeenCalledWith("deployment/shared", { range: { start: 7, end: 13 } });
  });

  it("checks again before dispatch even after successful startup", async () => {
    const { app, state, store } = storageHost();
    const ops = replicaOps(app, binding);
    state.owner.storageReady = () => false;
    await expect(ops.run("storage", ["write"])).rejects.toThrow(/required store/i);
    expect(store.put).not.toHaveBeenCalled();
  });

  it.each(["read", "write"])("rejects replacement during a pending %s", async (action) => {
    const { app, state, store } = storageHost();
    const ops = replicaOps(app, binding);
    const replace = () => {
      state.owner = { ...state.owner };
    };
    store.put.mockImplementationOnce(async () => {
      await Promise.resolve();
      replace();
      return { size: 14 };
    });
    store.get.mockImplementationOnce(async () => ({
      body: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            replace();
            controller.enqueue(new TextEncoder().encode("storage"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    }));
    await expect(ops.run("storage", [action])).rejects.toThrow(/required store/i);
    expect(action === "read" ? store.get : store.put).toHaveBeenCalledOnce();
  });

  it.each(["implementation", "election", "readiness", "digest", "tier"])(
    "rechecks %s after a completed write",
    async (fault) => {
      const { app, state, store } = storageHost();
      const ops = replicaOps(app, binding);
      store.put.mockImplementationOnce(async () => {
        if (fault === "implementation") {
          state.elected = { ...store };
          state.owner.provided.set("object-store@1", state.elected);
        }
        if (fault === "election") state.elected = { ...store };
        if (fault === "readiness") state.owner.storageReady = () => false;
        if (fault === "digest") state.owner.sha256 = "ef".repeat(32);
        if (fault === "tier") state.owner.isolated = false;
        return { size: 14 };
      });
      await expect(ops.run("storage", ["write"])).rejects.toThrow(/required store/i);
      expect(store.put).toHaveBeenCalledOnce();
    },
  );

  it("retains the generated fixture controls without a binding", async () => {
    const { app, state } = storageHost();
    state.owner.name = "isolation-object-store";
    await expect(replicaOps(app).run("storage", ["uri"])).resolves.toBe("synthetic");
  });
});

describe("object commands", () => {
  /** A replica whose kernel storage is a PrefixedStorage over `store`, as StorageService is. */
  function objectHost(store: ObjectStore) {
    const storage = new PrefixedStorage({ provider: () => store, plugins: async () => [] });
    const app = {
      get(token: unknown) {
        if (token === StorageService) return storage;
        if (token === ExtensionHost) return { refreshIsolatedOrgIntent: async () => {} };
        throw new Error("unexpected token");
      },
    } as never;
    return replicaOps(app);
  }
  const org = "0b6f6a8e-3c1e-4c5e-9a43-5f1b2f0c9d11";

  it("adds the kernel's prefix for each scope and returns relative keys and digests", async () => {
    const memory = new MemoryObjectStore();
    const ops = objectHost(memory);
    const scopes = [
      { kind: "kernel", orgId: org },
      { kind: "plugin", plugin: "fake-storage-user", orgId: org },
      { kind: "deployment" },
    ] as const;
    for (const scope of scopes) {
      const written = (await ops.run("objects", [
        { op: "put", scope, key: "docs/a.txt", contentType: "text/plain", text: "hello" },
      ])) as { head: { key: string }; sha256: string };
      expect(written.head.key).toBe("docs/a.txt");
      expect(await ops.run("objects", [{ op: "get", scope, key: "docs/a.txt" }])).toEqual({
        head: { key: "docs/a.txt", size: 5, contentType: "text/plain" },
        length: 5,
        sha256: written.sha256,
        text: "hello",
      });
      expect(await ops.run("objects", [{ op: "list", scope, prefix: "docs/" }])).toEqual({
        items: [{ key: "docs/a.txt", size: 5, contentType: "" }],
      });
    }
    expect([...memory.objects.keys()].sort()).toEqual([
      "deployment/docs/a.txt",
      `kernel/${org}/docs/a.txt`,
      `plugins/fake-storage-user/${org}/docs/a.txt`,
    ]);
    const pattern = (await ops.run("objects", [
      { op: "put", scope: scopes[0], key: "p.bin", contentType: "x/y", pattern: 70_000 },
    ])) as { sha256: string };
    // a large read returns its digest without the bytes
    expect(await ops.run("objects", [{ op: "get", scope: scopes[0], key: "p.bin" }])).toEqual({
      head: { key: "p.bin", size: 70_000, contentType: "x/y" },
      length: 70_000,
      sha256: pattern.sha256,
    });
    await ops.run("objects", [{ op: "delete", scope: scopes[0], key: "p.bin" }]);
    expect(await ops.run("objects", [{ op: "get", scope: scopes[0], key: "p.bin" }])).toBeNull();
    await expect(
      ops.run("objects", [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the S3 POST policy variable
        { op: "put", scope: scopes[0], key: "a/${x}", contentType: "text/plain", text: "x" },
      ]),
    ).rejects.toThrow("must not contain '${'");
  });

  it("keeps a held write in flight until its body is cancelled", async () => {
    let fail!: (error: Error) => void;
    let read!: Promise<unknown>;
    const store = {
      put: (_key: string, body: Uint8Array | ReadableStream<Uint8Array>) => {
        const reader = (body as ReadableStream<Uint8Array>).getReader();
        read = (async () => {
          for (;;) if ((await reader.read()).done) return;
        })();
        return new Promise<never>((_, reject) => {
          fail = (error) => {
            void reader.cancel(error);
            reject(error);
          };
        });
      },
    } as unknown as ObjectStore;
    const ops = objectHost(store);
    const scope = { kind: "kernel", orgId: org };
    expect(
      await ops.run("objects", [
        { op: "holdPut", scope, key: "w.bin", contentType: "x/y", hold: "write" },
      ]),
    ).toEqual({ pulls: 2 });
    expect(await ops.run("objects", [{ op: "hold", hold: "write" }])).toEqual({
      state: "pending",
    });
    fail(new Error("revoked"));
    await read;
    await vi.waitFor(async () =>
      expect(await ops.run("objects", [{ op: "hold", hold: "write" }])).toEqual({
        state: "failed",
        error: "revoked",
      }),
    );
    await expect(
      ops.run("objects", [
        { op: "holdPut", scope, key: "w.bin", contentType: "x/y", hold: "write" },
      ]),
    ).rejects.toThrow("already exists");
  });

  it("keeps reading a held download until it ends or fails", async () => {
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    const store = {
      get: async (key: string) => ({
        head: { key, size: 10, contentType: "x/y" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(4));
            bodies.push(controller);
          },
        }),
      }),
    } as unknown as ObjectStore;
    const ops = objectHost(store);
    const scope = { kind: "kernel", orgId: org };
    for (const hold of ["ends", "fails"]) {
      expect(await ops.run("objects", [{ op: "holdGet", scope, key: "r.bin", hold }])).toEqual({
        head: { key: "r.bin", size: 10, contentType: "x/y" },
        first: 4,
      });
      expect(await ops.run("objects", [{ op: "hold", hold }])).toEqual({ state: "pending" });
    }
    const [ends, fails] = bodies;
    ends?.enqueue(new Uint8Array(6));
    ends?.close();
    fails?.error(new Error("aborted"));
    await vi.waitFor(async () => {
      expect(await ops.run("objects", [{ op: "hold", hold: "ends" }])).toEqual({
        state: "completed",
        value: { length: 10 },
      });
      expect(await ops.run("objects", [{ op: "hold", hold: "fails" }])).toEqual({
        state: "failed",
        error: "aborted",
      });
    });
  });

  it("refuses malformed commands, unknown holds and supplied stores", async () => {
    const ops = objectHost(new MemoryObjectStore());
    for (const args of [[], [null], ["put"], [{ scope: {} }]]) {
      await expect(ops.run("objects", args)).rejects.toThrow("Expected one object command");
    }
    await expect(ops.run("objects", [{ op: "hold", hold: "none" }])).rejects.toThrow("no hold");
    await expect(
      ops.run("objects", [{ op: "nope", scope: { kind: "deployment" } }]),
    ).rejects.toThrow("Unknown object command");
    await expect(
      ops.run("objects", [{ op: "get", scope: { kind: "nope" }, key: "a" }]),
    ).rejects.toThrow("Unknown object scope");
    const { app } = storageHost();
    await expect(
      replicaOps(app, binding).run("objects", [{ op: "hold", hold: "x" }]),
    ).rejects.toThrow("need the generated store");
  });
});

describe("tool calls", () => {
  const org = "0b6f6a8e-3c1e-4c5e-9a43-5f1b2f0c9d11";
  const account = "7d3c1f0e-2b4a-4f6e-8c1d-9e0a1b2c3d4e";
  /** A replica whose host lists `tools`; the handlers record what they were called with. */
  function toolHost(isolated: boolean) {
    const seen: { input: unknown; meta: Record<string, unknown>; scope: unknown }[] = [];
    const handler = async (input: unknown, meta: Record<string, unknown>) => {
      seen.push({ input, meta, scope: currentScope() });
      return { content: [{ type: "text", text: "ok" }] };
    };
    const tools = [
      {
        plugin: "fake-storage-user",
        spec: { name: "note" },
        handler,
        ...(isolated && { isolated: true }),
      },
    ];
    const app = {
      get(token: unknown) {
        if (token === ExtensionHost) {
          return { refreshIsolatedOrgIntent: async () => {}, tools: () => tools };
        }
        throw new Error("unexpected token");
      },
    } as never;
    return { ops: replicaOps(app), seen };
  }
  const call = {
    plugin: "fake-storage-user",
    tool: "note",
    input: { text: "hi" },
    orgId: org,
    accountId: account,
    conversationId: "c1",
  };

  it("runs an isolated tool under the org's scope with a tool context for the org", async () => {
    const { ops, seen } = toolHost(true);
    expect(await ops.run("tool", [call])).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(seen).toHaveLength(1);
    const [entry] = seen;
    expect(entry?.input).toEqual({ text: "hi" });
    expect(entry?.scope).toEqual({ kind: "org", orgId: org });
    expect(entry?.meta).toMatchObject({
      orgId: org,
      accountId: account,
      conversationId: "c1",
      rootConversationId: "c1",
    });
    expect(entry?.meta.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses a tool that runs in process, a missing tool and malformed calls", async () => {
    await expect(toolHost(false).ops.run("tool", [call])).rejects.toThrow("does not run isolated");
    const { ops, seen } = toolHost(true);
    await expect(ops.run("tool", [{ ...call, tool: "read_note" }])).rejects.toThrow(
      "has no tool read_note",
    );
    await expect(ops.run("tool", [])).rejects.toThrow("Expected one tool invocation");
    await expect(ops.run("tool", [{ ...call, orgId: "" }])).rejects.toThrow(
      "orgId must be a string",
    );
    await expect(ops.run("createOrg", ["owner", [1]])).rejects.toThrow(
      "Expected an owner login and the plugins to enable",
    );
    expect(seen).toEqual([]);
  });
});

describe("requestReplica", () => {
  /** A connected child that answers its one request with `body`. */
  const answering = (body: object) => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send: ({ id }: { id: number }) => child.emit("message", { type: "response", id, ...body }),
    });
    return { child } as unknown as Runner;
  };
  const failure = (body: object) =>
    requestReplica(answering({ ok: false, ...body }), "objects", []).then(
      () => undefined,
      (e: unknown) => e as Error,
    );

  it("keeps the replica's message and says where it was thrown", async () => {
    const error = await failure({
      error: "Isolated RPC call refused",
      stack:
        "Error: a line only in the stack\n    at refuse (lanes.ts:1:2)\n    at run (host.ts:3:4)",
    });
    expect(error?.message).toBe("Isolated RPC call refused");
    expect(error?.cause).toBe(
      "thrown in the replica during objects:\n    at refuse (lanes.ts:1:2)\n    at run (host.ts:3:4)",
    );
  });

  it("has no cause without a stack", async () => {
    expect((await failure({ error: "not started" }))?.cause).toBeUndefined();
  });
});
