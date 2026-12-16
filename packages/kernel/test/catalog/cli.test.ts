import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { loadCliObjectStore } from "../../src/catalog/cli.js";
import { admissionGrantOf, planAdmission } from "../../src/extensions/admission.js";
import * as bootstrap from "../../src/extensions/bootstrap-extra.js";
import type { ExtensionCli } from "../../src/extensions/cli.js";
import {
  ExtensionHost,
  storageCandidates,
  storagePrerequisites,
} from "../../src/extensions/host.js";
import type { DesiredExtension } from "../../src/extensions/installs.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import type { RevisionDecision, RevisionFacts } from "../../src/extensions/revision-approvals.js";
import { fixturePublisherProof, pluginTgz } from "../helpers/plugin-packages.js";

const fixture = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const log = { warn() {} };

let syncDir: string;
beforeAll(async () => {
  syncDir = await mkdtemp(join(tmpdir(), "kernel-cli-store-"));
});
afterAll(async () => {
  await rm(syncDir, { recursive: true, force: true });
});

/** An installed package (by sha256) the CLI context below can read. */
interface Installed {
  bytes: Uint8Array;
  desired: DesiredExtension;
}

/** An install record of a plugin whose extension provides object-store@1 (an empty store object). */
async function installedStore(
  name: string,
  extra: Record<string, unknown> = {},
  setup = 'ctx.provide("object-store@1", { kind: "fake" });',
): Promise<Installed> {
  const npmName = `@capybara-hq/plugin-${name}`;
  const permissions = extra.permissions ?? {};
  const bytes = await pluginTgz({
    packageName: npmName,
    manifest: { name, version: "1.0.0" },
    extension: {
      manifest: { provides: ["object-store@1"], ...extra },
      entry: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ name: ${JSON.stringify(name)}, version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["object-store@1"], permissions: ${JSON.stringify(permissions)}, setup(ctx) { ${setup} } });`,
      ].join("\n"),
    },
  });
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: 16 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return {
    bytes,
    desired: {
      name,
      sha256: pkg.sha256,
      version: "1.0.0",
      sha512: createHash("sha512").update(bytes).digest("hex"),
      catalogItemId: null,
      source: "catalog",
      catalogEvidence: {
        marketplaceId: "official",
        npmName,
        version: "1.0.0",
        source: "marketplace",
        integrity,
        proof: fixturePublisherProof({ name: npmName, version: "1.0.0", integrity }),
      },
      required: false,
      migratedSha: null,
      blobStore: "pg",
      section: pkg.section,
    },
  };
}

/**
 * A CLI context over config-declared fixtures and install records (no database): only what
 * loadCliObjectStore reads. `granted` names the plugins whose revision has a serving grant (with
 * `grantAll`, every one: what `extensionPermissions.autoApprove` records before admission).
 */
async function cliOf(
  plugins: string[],
  granted: string[] = [],
  grantAll = false,
  installed: Installed[] = [],
  refusedKeys: string[] = [],
): Promise<Parameters<typeof loadCliObjectStore>[0]> {
  const inspected = await ExtensionHost.inspect(plugins, { [KERNEL_FIXTURE_TRUST]: true });
  const packages = new Map(installed.map((i) => [i.desired.sha256, i.bytes]));
  const packageSet = async (sha256: string) =>
    permissionSetOfPackage(
      await readExtensionPackage(packages.get(sha256) as Uint8Array, {
        maxBytes: 16 * 1024 * 1024,
        hostSdkVersion: SDK_VERSION,
      }),
    );
  const cli: Parameters<typeof loadCliObjectStore>[0] = {
    inspected,
    deploymentConfigs: new Map(),
    deploymentConfigOf: async () => ({ ok: true, value: {} }),
    configIssues: new Map(),
    declaredAdmission: async () => {
      const grants = new Map<string, RevisionDecision>();
      for (const provider of inspected) {
        grants.set(
          provider.manifest.name,
          await cli.revisionApprovals.decideRevision(provider.facts),
        );
      }
      return {
        decisions: planAdmission(
          inspected.map((p) => p.manifest),
          new Map([...grants].map(([name, grant]) => [name, admissionGrantOf(grant)])),
        ),
        grants,
      };
    },
    revisionApprovals: {
      async decideRevision(facts: RevisionFacts): Promise<RevisionDecision> {
        const wouldServe = grantAll || granted.includes(facts.revision.plugin);
        return {
          revision: facts.revision,
          required: facts.required,
          missingPurposes: [],
          status: wouldServe
            ? refusedKeys.length
              ? "partially_revoked"
              : "granted"
            : "missing_grant",
          wouldServe,
          refusedKeys,
          ungrantedKeys: [],
        };
      },
    } as unknown as ExtensionCli["revisionApprovals"],
    config: {
      packages: { maxBytes: 16 * 1024 * 1024 },
      net: { privateEndpoints: {} },
    } as unknown as ExtensionCli["config"],
    installs: {
      desired: async () => installed.map((i) => i.desired),
    } as unknown as ExtensionCli["installs"],
    packageSet,
    readPackage: async (sha256) => packages.get(sha256) as Uint8Array,
  };
  return cli;
}

describe("loadCliObjectStore", () => {
  it("refuses an isolated declaration before admission or fallback to an installed store", async () => {
    const cli = await cliOf([fixture("mem-store")], [], true, [
      await installedStore("other-store"),
    ]);
    Object.assign(cli.inspected[0] ?? {}, { isolated: {} });
    const read = vi.spyOn(cli, "readPackage");
    const grant = vi.spyOn(cli, "declaredAdmission");
    await expect(loadCliObjectStore(cli, log, syncDir)).resolves.toMatchObject({
      store: undefined,
      reason: expect.stringContaining("/admin/plugins"),
    });
    expect(read).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it("keeps invalid optional installs out of storage election and fails closed for required ones", async () => {
    const store = (await installedStore("store-pg")).desired;
    const broken = (await installedStore("other-store")).desired;
    Object.assign(broken, { section: {}, required: false });
    expect(storageCandidates([broken, store])).toEqual([store]);
    expect(() => storageCandidates([{ ...broken, required: true }, store])).toThrow(
      "required plugin manifest",
    );
  });

  it("loads only the provider closure from PG and rejects recursive or object-backed startup", async () => {
    const store = (await installedStore("store-pg")).desired;
    const unrelated = (await installedStore("other-store")).desired;
    const inventory = [unrelated, store];
    expect(storagePrerequisites(store, inventory, []).map((d) => d.name)).toEqual(["store-pg"]);
    expect(() => storagePrerequisites({ ...store, blobStore: "object" }, inventory, [])).toThrow(
      "cycle",
    );
    Object.assign(store.section.manifest, { permissions: { storage: true } });
    expect(() => storagePrerequisites(store, inventory, [])).toThrow("cycle");
  });

  it("returns an unavailable store when the config provider's grant read fails", async () => {
    const cli = await cliOf([fixture("mem-store")], [], true);
    cli.revisionApprovals.decideRevision = async () => {
      throw new Error("DB unavailable");
    };
    await expect(loadCliObjectStore(cli, log, syncDir)).resolves.toMatchObject({
      store: undefined,
      reason: expect.stringContaining(
        "the config-declared object stores' revision grants could not be read",
      ),
    });
  });

  it("refuses a config-declared object store whose permissions are not approved", async () => {
    const r = await loadCliObjectStore(await cliOf([fixture("mem-store")]), log, syncDir);
    expect(r.store).toBeUndefined();
    expect(r).toMatchObject({ reason: "mem-store awaits permission approval" });
  });

  it("uses it once its revision is granted", async () => {
    expect(
      (await loadCliObjectStore(await cliOf([fixture("mem-store")], ["mem-store"]), log, syncDir))
        .store,
    ).toBeDefined();
    expect(
      (await loadCliObjectStore(await cliOf([fixture("mem-store")], [], true), log, syncDir)).store,
    ).toBeDefined();
  });

  it("says so when no object store is declared or installed", async () => {
    const r = await loadCliObjectStore(await cliOf([fixture("perm-a")]), log, syncDir);
    expect(r).toMatchObject({ reason: "no object-store extension is declared or installed" });
  });

  it.each([
    "matching",
    "moved",
    "changed bytes",
    "moved with another candidate",
    "unapproved",
  ] as const)(
    "checks the CLI bootstrap store before considering another install (%s)",
    async (scenario) => {
      const name = "store-held";
      const held = await installedStore(
        name,
        {},
        'ctx.provide("object-store@1", { kind: "held" });',
      );
      held.desired.source = "bootstrap";
      held.desired.required = true;
      delete held.desired.catalogEvidence;
      const other = await installedStore("store-other");
      const fallback = scenario === "moved with another candidate";
      const moved = fallback || scenario === "moved";
      const integrity = `sha512-${createHash("sha512")
        .update(scenario === "changed bytes" ? other.bytes : held.bytes)
        .digest("base64")}`;
      const cli = await cliOf([], [], scenario !== "unapproved", fallback ? [held, other] : [held]);
      const reads = vi.spyOn(cli, "readPackage");
      const decisions = vi.spyOn(cli.revisionApprovals, "decideRevision");
      const manifest = vi.spyOn(bootstrap, "loadBootstrapManifest").mockResolvedValue({
        schemaVersion: 1,
        plugins: [
          {
            name,
            source: "npm",
            npm: `@capybara-hq/plugin-${name}`,
            version: moved ? "1.1.0" : "1.0.0",
            integrity,
            required: true,
          },
        ],
      });
      try {
        const result = await loadCliObjectStore(cli, log, syncDir);
        expect(manifest).toHaveBeenCalledWith({});
        if (moved) {
          expect(reads).not.toHaveBeenCalledWith(held.desired.sha256);
        } else {
          expect(reads).toHaveBeenCalledWith(held.desired.sha256);
        }
        const checked = decisions.mock.calls.map(([facts]) => facts.revision.plugin);
        if (fallback) {
          expect(checked).toEqual(["store-other"]);
          expect(result.store).toEqual({ kind: "fake" });
        } else if (scenario === "matching") {
          expect(checked).toEqual([name]);
          expect(result.store).toEqual({ kind: "held" });
        } else {
          expect(checked).toEqual(scenario === "unapproved" ? [name] : []);
          expect(result.store).toBeUndefined();
          expect("reason" in result && result.reason).toContain(
            scenario === "unapproved"
              ? "awaits permission approval"
              : moved
                ? "could not be verified"
                : "did not pass trusted admission",
          );
        }
      } finally {
        manifest.mockRestore();
        decisions.mockRestore();
        reads.mockRestore();
      }
    },
  );

  it("uses a verified official install record once its permissions are approved", async () => {
    const s3 = await installedStore("store-inst");
    const pending = await loadCliObjectStore(await cliOf([], [], false, [s3]), log, syncDir);
    expect(pending).toMatchObject({
      reason: "store-inst awaits permission approval (missing_grant)",
    });
    const approved = await loadCliObjectStore(
      await cliOf([], ["store-inst"], false, [s3]),
      log,
      syncDir,
    );
    expect(approved.store).toEqual({ kind: "fake" });
    expect((await loadCliObjectStore(await cliOf([], [], true, [s3]), log, syncDir)).store).toEqual(
      { kind: "fake" },
    );
  });

  it("gives the provider the kernel's guarded ctx.net for the platform (object-store-s3 rc.15+)", async () => {
    const s3 = await installedStore(
      "store-net",
      {},
      'ctx.provide("object-store@1", { kind: typeof ctx.net.fetch, probe: (u) => ctx.net.fetch(u) });',
    );
    const r = await loadCliObjectStore(await cliOf([], ["store-net"], false, [s3]), log, syncDir);
    const store = r.store as unknown as { kind: string; probe(u: string): Promise<Response> };
    expect(store.kind).toBe("function");
    // the same policy as a replica: a private endpoint without an alias granted to it is refused
    await expect(store.probe("http://10.20.30.40/bucket/key")).rejects.toMatchObject({
      name: "NetDeniedError",
      message: expect.stringMatching(/net\.privateEndpoints|private/),
    });
  });

  it("reads a config-declared provider once and uses the same grant for its alias", async () => {
    const name = "declared-store";
    const key = "permissions.net.privateendpoints:object-store";
    const file = join(syncDir, `${name}.mjs`);
    await writeFile(
      file,
      `export default {
        name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0",
        provides: ["object-store@1"],
        permissions: {
          net: { privateEndpoints: [
            { alias: "object-store", purpose: { en: "Reads objects", zh: "读取对象" } }
          ] }
        },
        setup(ctx) {
          ctx.provide("object-store@1", { probe: (url) => ctx.net.fetch(url) });
        }
      };`,
    );
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("stored object");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const refusedKeys of [[], [key]]) {
        const cli = await cliOf([file], [name], false, [], refusedKeys);
        const read = vi.spyOn(cli.revisionApprovals, "decideRevision");
        cli.config.net.privateEndpoints = {
          "object-store": {
            origin,
            pathPrefix: "/",
            plugins: [name],
            allowLoopback: true,
            operations: ["fetch"],
          },
        };
        const { store } = await loadCliObjectStore(cli, log, syncDir);
        expect(store).toBeDefined();
        const probe = (store as unknown as { probe(url: string): Promise<Response> }).probe;
        if (refusedKeys.length) {
          await expect(probe(origin)).rejects.toMatchObject({
            name: "NetDeniedError",
            code: "net.private_address",
          });
        } else {
          expect(await (await probe(origin)).text()).toBe("stored object");
        }
        expect(read).toHaveBeenCalledTimes(1);
      }
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("checks the installed revision's object-store alias grant before making a request", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end("stored object");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const name = "object-store-s3";
      const setup = 'ctx.provide("object-store@1", { probe: (url) => ctx.net.fetch(url) });';
      const undeclared = await installedStore(name, {}, setup);
      const declared = await installedStore(
        name,
        {
          permissions: {
            net: {
              privateEndpoints: [
                { alias: "object-store", purpose: { en: "Reads objects", zh: "读取对象" } },
              ],
            },
          },
        },
        setup,
      );
      const storeFor = async (fixture: Installed, refusedKeys: string[] = []) => {
        const cli = await cliOf([], [name], false, [fixture], refusedKeys);
        cli.config.net.privateEndpoints = {
          "object-store": {
            origin,
            pathPrefix: "/",
            plugins: [name],
            allowLoopback: true,
            operations: ["fetch"],
          },
        };
        const result = await loadCliObjectStore(cli, log, syncDir);
        expect(result.store).toBeDefined();
        return result.store as unknown as { probe(url: string): Promise<Response> };
      };
      const url = `${origin}/bucket/key`;
      expect(await (await (await storeFor(declared)).probe(url)).text()).toBe("stored object");
      await expect((await storeFor(undeclared)).probe(url)).rejects.toMatchObject({
        code: "net.private_address",
      });
      const revoked = await storeFor(declared, ["permissions.net.privateendpoints:object-store"]);
      await expect(revoked.probe(url)).rejects.toMatchObject({ code: "net.private_address" });
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reuses the selected store's connections until close and releases an abandoned setup's", async () => {
    let sockets = 0;
    const server = createServer((_req, res) => res.end("stored object"));
    server.on("connection", () => sockets++);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const open = () => new Promise<number>((r) => server.getConnections((_e, n) => r(n)));
    const settled = async () => {
      while ((await open()) > 0) await new Promise((r) => setImmediate(r));
    };
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = `${origin}/bucket/key`;
      const name = "object-store-s3";
      const permissions = {
        permissions: {
          net: {
            privateEndpoints: [
              { alias: "object-store", purpose: { en: "Reads objects", zh: "读取对象" } },
            ],
          },
        },
      };
      const cliFor = async (fixture: Installed) => {
        const cli = await cliOf([], [name], false, [fixture]);
        cli.config.net.privateEndpoints = {
          "object-store": {
            origin,
            pathPrefix: "/",
            plugins: [name],
            allowLoopback: true,
            operations: ["fetch"],
          },
        };
        return cli;
      };
      // a setup that makes a request and then fails: its connections close with it
      const failing = await installedStore(
        name,
        permissions,
        `return ctx.net.fetch(${JSON.stringify(url)}).then((r) => r.text()).then(() => { throw new Error("setup failed"); });`,
      );
      const abandoned = await loadCliObjectStore(
        await cliFor(failing),
        log,
        syncDir,
        new AbortController().signal,
      );
      expect(abandoned.store).toBeUndefined();
      expect(sockets).toBe(1);
      await settled();
      // the selected store: a multi-request command shares connections until the CLI closes
      const working = await installedStore(
        name,
        permissions,
        'ctx.provide("object-store@1", { probe: (url) => ctx.net.fetch(url) });',
      );
      const stop = new AbortController();
      const { store } = await loadCliObjectStore(await cliFor(working), log, syncDir, stop.signal);
      const probe = (store as unknown as { probe(url: string): Promise<Response> }).probe;
      const before = sockets;
      for (const _ of [1, 2, 3, 4]) expect(await (await probe(url)).text()).toBe("stored object");
      expect(sockets - before).toBeLessThanOrEqual(2);
      stop.abort();
      await expect(probe(url)).rejects.toThrow();
      await settled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses an unverified package even with a grant", async () => {
    const store = await installedStore("unsigned-store");
    store.desired.source = "file";
    expect(
      await loadCliObjectStore(await cliOf([], [], true, [store]), log, syncDir),
    ).toMatchObject({ reason: "unsigned-store did not pass trusted admission" });
  });

  it("refuses an install record whose deployment config is invalid", async () => {
    const s3 = await installedStore("store-cfg");
    const cli = await cliOf([], ["store-cfg"], false, [s3]);
    cli.deploymentConfigOf = async () => ({
      ok: false,
      issues: [{ path: "bucket", segments: ["bucket"], message: "x" }],
    });
    expect(await loadCliObjectStore(cli, log, syncDir)).toMatchObject({
      reason: "store-cfg is not configured (pending deployment config)",
    });
  });

  it("skips an install record whose migrations have not run for its package", async () => {
    const s3 = await installedStore("store-mig");
    s3.desired.section = { ...s3.desired.section, migrations: "./migrations" };
    expect(
      await loadCliObjectStore(await cliOf([], ["store-mig"], false, [s3]), log, syncDir),
    ).toMatchObject({
      reason: "store-mig awaits its migrations (a replica runs them when it loads it)",
    });
    s3.desired.migratedSha = s3.desired.sha256;
    expect(
      (await loadCliObjectStore(await cliOf([], ["store-mig"], false, [s3]), log, syncDir)).store,
    ).toEqual({ kind: "fake" });
  });

  it("a config-declared extension of the same name hides the install record", async () => {
    const shadow = await installedStore("mem-store");
    const r = await loadCliObjectStore(
      await cliOf([fixture("mem-store")], [], false, [shadow]),
      log,
      syncDir,
    );
    expect(r).toMatchObject({ reason: "mem-store awaits permission approval" });
  });
});
