import { createHook } from "node:async_hooks";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExtensionHost, ExtensionRegistry, KernelConfigSchema } from "@capybara-hq/kernel";
import { afterAll, describe, expect, it, vi } from "vitest";
import { guardReference, pullStreamError, resolveRuntimeImage } from "../src/isolation/engine.js";
import {
  admissionPoints,
  assertInternalOnly,
  assertLoopbackOnly,
  ENGINE_PROXY_CONFIG,
  executionTierOf,
  expectIsolated,
  ISOLATION_RUNTIME_IMAGE,
  isolatedKernelConfig,
  isolationTestSeams,
  startIsolatedDualReplica,
  stateDirectoryProblem,
  ungrantedRealms,
} from "../src/isolation/index.js";
import * as preparation from "../src/isolation/kernel.js";

// Unit tests of `@capybara-hq/testing/isolation`'s pure parts: the seams and the kernel config it
// builds, the guard state directory layout, the runtime image resolution against a fake Engine, the
// tier assertion against a fake kernel, and the shipped HAProxy policy. The stack itself runs in
// isolation.container.test.ts.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "isolation-unit-")));
  dirs.push(dir);
  return dir;
}

describe("isolationTestSeams", () => {
  it("rejects the removed model admission flag", () => {
    expect(() =>
      isolationTestSeams({ admission: { model: { modelProviderFixture: true } } as never }, [
        "model",
      ]),
    ).toThrow("must be a known flag");
  });
  it("asks for nothing without admission or net", () => {
    expect(isolationTestSeams({}, ["a"])).toBeUndefined();
    expect(isolationTestSeams({ admission: { a: {} } }, ["a"])).toBeUndefined();
  });

  it("passes admissions of loaded plugins and the net hosts through", () => {
    expect(
      isolationTestSeams(
        {
          admission: { push: { pushProviderFixture: true } },
          net: { hosts: { "api.push.example": ["127.0.0.1", "::1"] }, ca: "PEM" },
        },
        ["push", "other"],
      ),
    ).toEqual({
      admission: { push: { pushProviderFixture: true } },
      net: { hosts: { "api.push.example": ["127.0.0.1", "::1"] }, ca: "PEM" },
    });
  });

  it("refuses an admission for a plugin the kernel does not load", () => {
    expect(() =>
      isolationTestSeams({ admission: { typo: { identitySourceFixture: true } } }, ["push"]),
    ).toThrow("isolation admission names typo, which is not among the kernel's extensions (push)");
  });

  it("refuses unknown or non-true admission flags", () => {
    expect(() =>
      isolationTestSeams({ admission: { a: { serverFullAccess: true } as never } }, ["a"]),
    ).toThrow("serverFullAccess must be a known flag set to true");
    expect(() =>
      isolationTestSeams({ admission: { a: { pushProviderFixture: false } as never } }, ["a"]),
    ).toThrow("pushProviderFixture must be a known flag set to true");
  });

  it("maps a reviewed origin (hostname:port) to a fake's address and random port", () => {
    expect(
      isolationTestSeams(
        { net: { hosts: { "push.example.test:443": { address: "127.0.0.1", port: 41234 } } } },
        [],
      ),
    ).toEqual({
      net: { hosts: { "push.example.test:443": { address: "127.0.0.1", port: 41234 } } },
    });
    const origin = (key: string, address: string, port: number) =>
      isolationTestSeams({ net: { hosts: { [key]: { address, port } } } }, []);
    expect(() => origin("push.example.test", "127.0.0.1", 1)).toThrow("needs a hostname:port key");
    expect(() => origin("push.example.test:0", "127.0.0.1", 1)).toThrow(
      "needs a hostname:port key",
    );
    expect(() => origin("push.example.test:443", "fake.test", 1)).toThrow(
      "an IP literal and a port",
    );
    expect(() => origin("push.example.test:443", "127.0.0.1", 70_000)).toThrow(
      "an IP literal and a port",
    );
    expect(() => origin("10.0.0.1:443", "127.0.0.1", 1)).toThrow("must be a hostname");
    expect(() =>
      isolationTestSeams({ net: { hosts: { "push.example.test:443": ["127.0.0.1"] } } }, []),
    ).toThrow("a port-specific key maps to { address, port }");
  });

  it("refuses IP-literal hosts, hosts without addresses and non-IP addresses", () => {
    expect(() => isolationTestSeams({ net: { hosts: { "10.0.0.1": ["10.0.0.1"] } } }, [])).toThrow(
      "must be a hostname",
    );
    expect(() => isolationTestSeams({ net: { hosts: { "a.example": [] } } }, [])).toThrow(
      "one or more IP literals",
    );
    expect(() =>
      isolationTestSeams({ net: { hosts: { "a.example": ["b.example"] } } }, []),
    ).toThrow("one or more IP literals");
    expect(() => isolationTestSeams({ net: { hosts: {} } }, [])).toThrow("at least one host");
  });
});

describe("isolatedKernelConfig", () => {
  const db = KernelConfigSchema.shape.db.parse({ url: "postgres://u:p@127.0.0.1:5432/cap_test" });
  const isolation = {
    engineUrl: "http://127.0.0.1:2375",
    image: `sha256:${"a".repeat(64)}`,
    socketDir: "/srv/state/stage",
    postgresSocket: "/tmp/cis-pg-x/.s.PGSQL.5432",
  };

  it("loads the archives on the stack's isolation with the test defaults", () => {
    const config = isolatedKernelConfig({
      redisUrl: "redis://127.0.0.1:6379",
      db,
      isolation,
      extensions: ["/tmp/a.tgz"],
      cacheDir: "/tmp/cache",
    });
    expect(config.extensions).toEqual(["/tmp/a.tgz"]);
    expect(config.extensionHost.isolation).toEqual(isolation);
    expect(config.extensionHost.dir).toBe("/tmp/cache");
    // never auto-approve (it would grant full access) and never plain http to loopback
    expect(config.extensionPermissions.autoApprove).toBe(false);
    expect(config.net.allowInsecureLoopback).toBe(false);
    expect(config.marketplaces.official.enabled).toBe(false);
    expect(config.db.url).toBe(db.url);
  });

  it("lets overrides set other keys but never the isolation or the extensions", () => {
    const config = isolatedKernelConfig({
      redisUrl: "redis://127.0.0.1:6379",
      db,
      isolation,
      extensions: ["/tmp/a.tgz"],
      cacheDir: "/tmp/cache",
      overrides: {
        roles: ["api"],
        extensions: ["fake-connector"],
        extensionHost: { drainSeconds: 5, isolation: { engineUrl: "http://elsewhere:1" } },
      },
    });
    expect(config.roles).toEqual(["api"]);
    expect(config.extensions).toEqual(["/tmp/a.tgz"]);
    expect(config.extensionHost.drainSeconds).toBe(5);
    expect(config.extensionHost.isolation).toEqual(isolation);
  });

  it("refuses turning auto-approval or insecure loopback back on", () => {
    const base = {
      redisUrl: "redis://x",
      db,
      isolation,
      cacheDir: "/tmp/c",
      extensions: ["/a.tgz"],
    };
    expect(() =>
      isolatedKernelConfig({ ...base, overrides: { extensionPermissions: { autoApprove: true } } }),
    ).toThrow("never auto-approves");
    expect(() =>
      isolatedKernelConfig({ ...base, overrides: { net: { allowInsecureLoopback: true } } }),
    ).toThrow("keeps net.allowInsecureLoopback off");
    const config = isolatedKernelConfig({
      ...base,
      overrides: { net: { allowPrivateHosts: ["10.0.0.0/8"] } },
    });
    expect(config.net.allowPrivateHosts).toEqual(["10.0.0.0/8"]);
    expect(config.net.allowInsecureLoopback).toBe(false);
  });

  it("refuses entries that are not packed archives", () => {
    const base = { redisUrl: "redis://x", db, isolation, cacheDir: "/tmp/c" };
    expect(() =>
      isolatedKernelConfig({ ...base, extensions: ["/repo/plugins/x/src/index.ts"] }),
    ).toThrow("pack the plugin with packPluginArchive");
    expect(() => isolatedKernelConfig({ ...base, extensions: ["x.tgz"] })).toThrow(
      "an absolute .tgz path",
    );
    expect(() => isolatedKernelConfig({ ...base, extensions: [] })).toThrow("at least one archive");
  });
});

describe("the isolated grants", () => {
  it("derive the fixture points from the admission flags, as the kernel's seam does", () => {
    expect(admissionPoints(undefined)).toBeUndefined();
    expect(admissionPoints({ browserFullAccess: true })).toBeUndefined();
    expect(admissionPoints({ identitySourceFixture: true, pushProviderFixture: true })).toEqual([
      "identity-source@1",
      "push-provider@1",
    ]);
  });

  it("keeps the local gateway fixture out of point admission", () => {
    expect(admissionPoints({ deviceProviderFixture: true })).toBeUndefined();
    expect(
      admissionPoints({
        objectStoreFixture: true,
        deviceProviderFixture: true,
        pushProviderFixture: true,
        identitySourceFixture: true,
      }),
    ).toEqual(["identity-source@1", "push-provider@1"]);
    expect(
      isolationTestSeams({ admission: { "device-local": { deviceProviderFixture: true } } }, [
        "device-local",
      ]),
    ).toEqual({ admission: { "device-local": { deviceProviderFixture: true } } });
  });

  it("refuses the removed channel admission flag", () => {
    expect(() =>
      isolationTestSeams({ admission: { slack: { channelFixture: true } as never } }, ["slack"]),
    ).toThrow("channelFixture must be a known flag set to true");
  });

  it("accepts catalog 12 and 15 flags without adding fixture points", () => {
    expect(
      admissionPoints({
        embedsFixture: true,
        httpRoutesFixture: true,
        connectorFixture: true,
        webFetchFixture: true,
      }),
    ).toBeUndefined();
    // catalog 15 marks object-store@1: its flag adds no point either
    expect(admissionPoints({ objectStoreFixture: true })).toBeUndefined();
    expect(
      isolationTestSeams(
        { admission: { board: { embedsFixture: true, httpRoutesFixture: true } } },
        ["board"],
      ),
    ).toEqual({ admission: { board: { embedsFixture: true, httpRoutesFixture: true } } });
  });

  it("requires exact host service acknowledgements without widening other realms", () => {
    const device = ["permissions.deviceaccess.host:agents"];
    expect(ungrantedRealms({ device }, undefined)).toEqual(["device"]);
    expect(ungrantedRealms({ device }, undefined, ["agents"])).toEqual([]);
    expect(
      ungrantedRealms({ device, server: ["s"], browser: ["b"] }, undefined, ["agents"]),
    ).toEqual(["browser", "server"]);
    expect(() => ungrantedRealms({ device }, undefined, ["agents", "extra"])).toThrow("extra");
    expect(() => ungrantedRealms({ device: [...device, "other"] }, undefined, ["agents"])).toThrow(
      "other",
    );
    expect(() => ungrantedRealms({ device }, undefined, ["agents", "agents"])).toThrow("duplicate");
    expect(() => ungrantedRealms({}, undefined, ["agents"])).toThrow("agents");
    expect(() => ungrantedRealms({ device }, undefined, [])).toThrow("non-empty");
    expect(() => ungrantedRealms({ device }, undefined, ["*"])).toThrow("valid service");
    const both = {
      device: [...device, "permissions.deviceaccess.host:tools"],
      browser: ["client"],
    };
    expect(() => ungrantedRealms(both, undefined, ["agents"])).toThrow("tools");
    expect(() => ungrantedRealms(both, undefined, ["agents", "wrong"])).toThrow("tools");
    expect(ungrantedRealms(both, { browserFullAccess: true }, ["tools", "agents"])).toEqual([]);
  });

  it("limits browserFullAccess to the browser realm", () => {
    expect(ungrantedRealms({}, undefined)).toEqual([]);
    expect(ungrantedRealms({ server: ["k"] }, { browserFullAccess: true })).toEqual(["server"]);
    expect(ungrantedRealms({ browser: ["k"], device: ["d"] }, undefined)).toEqual([
      "browser",
      "device",
    ]);
    expect(ungrantedRealms({ browser: ["k"] }, { browserFullAccess: true })).toEqual([]);
  });

  it("refuses the removed device access flag and never grants device full access implicitly", () => {
    expect(() =>
      isolationTestSeams({ admission: { demo: { deviceAccessFixture: true } as never } }, ["demo"]),
    ).toThrow("deviceAccessFixture must be a known flag set to true");
    expect(
      ungrantedRealms({ device: ["permissions.deviceaccess.host:agents"] }, undefined),
    ).toEqual(["device"]);
  });
});

describe("the Engine network checks", () => {
  it("accept a proxy port published on loopback only", () => {
    expect(() => assertLoopbackOnly([{ port: "2375/tcp", hostIp: "127.0.0.1" }])).not.toThrow();
    expect(() => assertLoopbackOnly([{ port: "2375/tcp", hostIp: "" }])).toThrow(
      "2375/tcp on every interface",
    );
    expect(() => assertLoopbackOnly([{ port: "2375/tcp", hostIp: "0.0.0.0" }])).toThrow(
      "2375/tcp on 0.0.0.0",
    );
    expect(() => assertLoopbackOnly([])).toThrow("not nothing");
  });

  it("accept a guard on the internal network only", () => {
    expect(() => assertInternalOnly(["internal"], "internal")).not.toThrow();
    expect(() => assertInternalOnly(["bridge", "internal"], "internal")).toThrow(
      "not bridge, internal",
    );
    expect(() => assertInternalOnly([], "internal")).toThrow("not none");
  });
});

describe("stateDirectoryProblem", () => {
  const uid = process.getuid?.();

  async function layout(): Promise<string> {
    const dir = await tempDir();
    await mkdir(join(dir, "stage"), { mode: 0o755 });
    await mkdir(join(dir, "binds"), { mode: 0o755 });
    await chmod(dir, 0o755);
    return dir;
  }

  it("accepts the deploy guide's layout", async () => {
    expect(await stateDirectoryProblem(await layout(), uid)).toBeUndefined();
  });

  it("names a relative, symlinked or missing state directory", async () => {
    expect(await stateDirectoryProblem("state", uid)).toMatch(/must be an absolute path/);
    const dir = await layout();
    const link = join(await tempDir(), "link");
    await symlink(dir, link);
    expect(await stateDirectoryProblem(link, uid)).toMatch(/existing canonical path/);
    expect(await stateDirectoryProblem(join(dir, "absent"), uid)).toMatch(/canonical path/);
  });

  it("names a missing stage or binds directory", async () => {
    const dir = await layout();
    await rm(join(dir, "binds"), { recursive: true });
    expect(await stateDirectoryProblem(dir, uid)).toBe(
      `the guard binds directory ${join(dir, "binds")} is missing (mkdir it)`,
    );
  });

  it("names group or other write and another owner", async () => {
    const dir = await layout();
    await chmod(join(dir, "stage"), 0o775);
    expect(await stateDirectoryProblem(dir, uid)).toMatch(/stage directory .* group or other/);
    await chmod(join(dir, "stage"), 0o755);
    expect(await stateDirectoryProblem(dir, (uid ?? 0) + 1)).toMatch(
      /must be owned by the user running the tests/,
    );
  });
});

describe("the runtime image", () => {
  it("is the release's GHCR runtime image", () => {
    expect(ISOLATION_RUNTIME_IMAGE).toMatch(
      /^ghcr\.io\/capybara-hq\/capybara-extension-runtime:\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/,
    );
  });

  it("reads a failed pull from the Engine's progress stream", () => {
    expect(pullStreamError('{"status":"Pulling"}\n{"status":"Done"}\n')).toBeUndefined();
    expect(pullStreamError('{"status":"Pulling"}\n{"error":"manifest unknown"}\n')).toBe(
      "manifest unknown",
    );
  });

  it("starts the guard from the reference, or a bare ID's tag or digest", () => {
    const id = `sha256:${"b".repeat(64)}`;
    expect(guardReference("ghcr.io/x/y:1", {})).toBe("ghcr.io/x/y:1");
    expect(guardReference(id, { RepoTags: ["capybara-extension-runtime:ci"] })).toBe(
      "capybara-extension-runtime:ci",
    );
    expect(guardReference(id, { RepoTags: [], RepoDigests: ["r@sha256:1"] })).toBe("r@sha256:1");
    expect(guardReference(id, { RepoTags: null })).toBeUndefined();
  });

  /** A fake Engine on a Unix socket: images it holds, and a pull that adds one. */
  async function fakeEngine(images: Map<string, object>, pullError?: string) {
    const socket = join(await tempDir(), "engine.sock");
    const calls: string[] = [];
    const server: Server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const url = new URL(req.url ?? "/", "http://engine");
      const inspect = /^\/v1\.44\/images\/(.+)\/json$/.exec(url.pathname);
      if (req.method === "GET" && inspect?.[1]) {
        const image = images.get(decodeURIComponent(inspect[1]));
        res.writeHead(image ? 200 : 404).end(JSON.stringify(image ?? { message: "No such image" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1.44/images/create") {
        const ref = url.searchParams.get("fromImage") ?? "";
        if (!pullError) images.set(ref, { Id: `sha256:${"c".repeat(64)}`, RepoTags: [ref] });
        res
          .writeHead(200)
          .end(
            `{"status":"Pulling from ${ref}"}\n${pullError ? JSON.stringify({ error: pullError }) : '{"status":"Done"}'}\n`,
          );
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(socket);
    await once(server, "listening");
    return { socket, calls, close: () => new Promise((r) => server.close(r)) };
  }

  it("pulls a missing reference on the dedicated Engine", async () => {
    const engine = await fakeEngine(new Map());
    try {
      expect(await resolveRuntimeImage(engine.socket, "ghcr.io/c/runtime:1")).toEqual({
        id: `sha256:${"c".repeat(64)}`,
        ref: "ghcr.io/c/runtime:1",
      });
      expect(engine.calls).toEqual([
        "GET /v1.44/images/ghcr.io/c/runtime:1/json",
        "POST /v1.44/images/create?fromImage=ghcr.io%2Fc%2Fruntime%3A1",
        "GET /v1.44/images/ghcr.io/c/runtime:1/json",
      ]);
    } finally {
      await engine.close();
    }
  });

  it("reports a failed pull and never pulls a bare ID", async () => {
    const engine = await fakeEngine(new Map(), "denied");
    try {
      await expect(resolveRuntimeImage(engine.socket, "ghcr.io/c/runtime:1")).rejects.toThrow(
        "could not pull ghcr.io/c/runtime:1: denied",
      );
      const id = `sha256:${"d".repeat(64)}`;
      await expect(resolveRuntimeImage(engine.socket, id)).rejects.toThrow(
        `The runtime image ${id} is not on the dedicated Engine (HTTP 404)`,
      );
      expect(engine.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    } finally {
      await engine.close();
    }
  });

  it("resolves a loaded image ID to its tag for the guard", async () => {
    const id = `sha256:${"e".repeat(64)}`;
    const engine = await fakeEngine(
      new Map([[id, { Id: id, RepoTags: ["capybara-extension-runtime:ci"] }]]),
    );
    try {
      expect(await resolveRuntimeImage(engine.socket, id)).toEqual({
        id,
        ref: "capybara-extension-runtime:ci",
      });
    } finally {
      await engine.close();
    }
  });
});

describe("executionTierOf and expectIsolated", () => {
  /** A kernel whose registry serves `instances` and whose supervisor's last probe is `probe`. */
  function fakeKernel(
    instances: Record<string, { isolated: boolean }>,
    probe: unknown,
  ): Parameters<typeof executionTierOf>[0] {
    const registry = { current: (name: string) => instances[name] };
    const host = { isolationRecord: () => ({ probe, placement: [] }) };
    return {
      app: {
        get: (token: unknown) => {
          if (token === ExtensionRegistry) return registry;
          if (token === ExtensionHost) return host;
          throw new Error("unexpected token");
        },
      },
    } as never;
  }
  const passed = { result: { ok: true }, at: new Date() };

  it("reads the serving instance's tier", () => {
    const kernel = fakeKernel({ iso: { isolated: true }, trusted: { isolated: false } }, passed);
    expect(executionTierOf(kernel, "iso")).toBe("isolated");
    expect(executionTierOf(kernel, "trusted")).toBe("in_process");
    expect(executionTierOf(kernel, "absent")).toBe("not_loaded");
  });

  it("passes only for an isolated instance on a passing supervisor", async () => {
    const kernel = fakeKernel({ iso: { isolated: true }, trusted: { isolated: false } }, passed);
    await expect(expectIsolated(kernel, "iso")).resolves.toBeUndefined();
    await expect(expectIsolated(kernel, "trusted")).rejects.toThrow(
      "expected trusted to run isolated, but it runs in the kernel process with full access",
    );
    await expect(expectIsolated(kernel, "absent")).rejects.toThrow("serves no instance of it");
  });

  it("fails without isolation configured or with a failing supervisor", async () => {
    await expect(
      expectIsolated(fakeKernel({ iso: { isolated: true } }, undefined), "iso"),
    ).rejects.toThrow("the kernel has no extensionHost.isolation");
    const failing = {
      result: { ok: false, check: "image", message: "image missing" },
      at: new Date(),
    };
    await expect(
      expectIsolated(fakeKernel({ iso: { isolated: true } }, failing), "iso"),
    ).rejects.toThrow("fails its image check: image missing");
  });
});

describe("the shipped Engine API policy", () => {
  it("is a byte-identical copy of the repository's docker/extension-engine-proxy/haproxy.cfg", async () => {
    const source = fileURLToPath(
      new URL("../../../docker/extension-engine-proxy/haproxy.cfg", import.meta.url),
    );
    expect((await readFile(ENGINE_PROXY_CONFIG)).equals(await readFile(source))).toBe(true);
  });
});

describe("supplied required store input", () => {
  const s3 = {
    endpoint: "https://storage.isolation.test",
    region: "test",
    bucket: "fixture",
    accessKey: "test",
    secretKey: "test",
  };
  const archive = {
    file: "/fixture/store.tgz",
    name: "supplied-store",
    packageName: "@capybara-hq/test-plugin-supplied-store",
    version: "0.2.0",
    integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
  };
  // No PostgreSQL or files. Invalid scalar inputs must fail before acquiring either.
  const base = {
    stack: {
      isolation: {
        engineUrl: "http://127.0.0.1:9",
        image: `sha256:${"0".repeat(64)}`,
        socketDir: "/fixture",
      },
    },
    extensions: ["/fixture/consumer.tgz"],
    requiredStoreArchive: archive,
  };
  const isolated = { ...base, storage: { isolated: true as const, s3 } };

  it("requires an explicit isolated storage configuration", async () => {
    for (const input of [base, { ...base, storage: true as const }, { ...base, storage: { s3 } }]) {
      await expect(startIsolatedDualReplica(input)).rejects.toThrow(/isolated.*storage/i);
    }
  });

  it.each(["store.tgz", "/fixture/store.tar"])("rejects the path %s", async (file) => {
    const input = { ...isolated, requiredStoreArchive: { ...archive, file } };
    await expect(startIsolatedDualReplica(input)).rejects.toThrow(/absolute.*\.tgz/);
  });

  it.each([
    "sha512-AA==",
    archive.integrity.replace("sha512", "sha256"),
    archive.integrity.slice(0, -2),
    archive.integrity.replace(/A==$/, "B=="),
  ])("requires canonical SHA-512 integrity (%s)", async (integrity) => {
    const input = { ...isolated, requiredStoreArchive: { ...archive, integrity } };
    await expect(startIsolatedDualReplica(input)).rejects.toThrow(/canonical.*sha-?512/i);
  });

  it.each(["fake-object-store", "isolation-object-store"])("reserves %s", async (name) => {
    const input = { ...isolated, requiredStoreArchive: { ...archive, name } };
    await expect(startIsolatedDualReplica(input)).rejects.toThrow(/reserved/i);
  });

  describe("service configuration ownership", () => {
    // Stop at the private preparation boundary, before any service or client exists.
    // Count native resolver work independently of the two intercepted lookup APIs.
    async function withoutResolution(run: () => Promise<void>) {
      let nativeRequests = 0;
      const hook = createHook({
        init(_, type) {
          if (["GETADDRINFOREQWRAP", "GETNAMEINFOREQWRAP", "QUERYWRAP"].includes(type)) {
            nativeRequests++;
          }
        },
      });
      const refuse = (): never => {
        throw new Error("Unexpected name resolution during supplied input validation");
      };
      const lookup = vi.spyOn(dns, "lookup").mockImplementation(refuse);
      const asyncLookup = vi.spyOn(dnsPromises, "lookup").mockImplementation(refuse);
      hook.enable();
      try {
        await run();
      } finally {
        hook.disable();
        const attempts = lookup.mock.calls.length + asyncLookup.mock.calls.length;
        lookup.mockRestore();
        asyncLookup.mockRestore();
        console.info("Supplied input DNS counters", { attempts, nativeRequests });
        expect({ attempts, nativeRequests }).toEqual({ attempts: 0, nativeRequests: 0 });
      }
    }

    it.each(["db", "redis"])("rejects config.%s before service allocation", async (key) => {
      await withoutResolution(async () => {
        const config = { [key]: { synthetic: true } };
        await expect(startIsolatedDualReplica({ ...isolated, config })).rejects.toThrow(
          `config.${key}`,
        );
      });
    });

    it("ignores database and Redis overrides added after entry", async () => {
      await withoutResolution(async () => {
        const boundary = new Error("stopped before allocation");
        const prepare = vi.spyOn(preparation, "prepareIsolatedKernel").mockRejectedValue(boundary);
        try {
          const config = {};
          const postgres = { adminUrl: "synthetic", socket: "synthetic" };
          const pending = startIsolatedDualReplica({ ...isolated, config, postgres });
          Object.assign(config, { db: { synthetic: true }, redis: { synthetic: true } });
          await expect(pending).rejects.toBe(boundary);
          expect(prepare).toHaveBeenCalledOnce();
          expect(prepare.mock.calls[0]?.[0].config).toEqual({});
        } finally {
          prepare.mockRestore();
        }
      });
    });
  });

  it("refuses caller admission and deployment overrides for the supplied name", async () => {
    const admission = { [archive.name]: { objectStoreFixture: true as const } };
    const config = { extensionConfig: { [archive.name]: {} } };
    await expect(startIsolatedDualReplica({ ...isolated, admission })).rejects.toThrow(/admission/);
    await expect(startIsolatedDualReplica({ ...isolated, config })).rejects.toThrow(
      /extensionConfig/,
    );
  });
});
