import { createHook } from "node:async_hooks";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { ExtensionHost, ExtensionRegistry, KernelConfigSchema } from "@capybara-hq/kernel";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
