import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { envOverrides } from "../../src/config/env.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import * as manifests from "../../src/extensions/bootstrap-manifest.js";
import {
  bootstrapBatchHash,
  bootstrapPinInputs,
  freshBootstrapReview,
} from "../../src/extensions/bootstrap-review.js";
import {
  DeploymentProfileLease,
  type ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import { personalStorageTreeDigest } from "../../src/extensions/isolated/personal-store/identity.js";
import { revisionPlacementOf } from "../../src/extensions/isolated/tier.js";
import { PermissionRevokeBody } from "../../src/extensions/permissions.schemas.js";
import {
  personalStoragePlacement,
  type StorageCandidate,
} from "../../src/extensions/personal-storage.js";
import {
  deploymentCleanupScope,
  personalComposeCleanup,
  storageCleanupReview,
} from "../../src/extensions/storage-cleanup-review.js";
import {
  cleanupInventory,
  withdrawalMode,
} from "../../src/extensions/storage-cleanup-withdrawal.js";
import { pluginTgz } from "../helpers/plugin-packages.js";

const name = "object-store-s3";
const version = "1.0.0";
const npm = "@capybara-hq/plugin-object-store-s3";
const sha512 = "a".repeat(128);
const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
const files = new Map([["dist/index.js", "c".repeat(64)]]);
const identity = {
  npm,
  version,
  integrity,
  sha256: "b".repeat(64),
  treeDigest: personalStorageTreeDigest(files),
  entry: "./dist/index.js",
};
const section = {
  entry: identity.entry,
  manifest: {
    name,
    version,
    provides: ["object-store@1"],
    permissions: {},
    config: { deployment: [] },
    requires: [],
    optional: [],
  },
};
const candidate = {
  name,
  version,
  sha512,
  source: "bootstrap",
  required: true,
  sha256: identity.sha256,
  section,
  files,
} as unknown as StorageCandidate;
describe("personal storage", () => {
  it("cannot bind a cleanup owner to the same pin on a generic profile", async () => {
    const lease = new DeploymentProfileLease({
      acquire: async () => "1",
      release: async () => {},
    } as unknown as ProfileStore);
    await lease.start(["available", identity.npm, identity.version, identity.integrity].join(":"));
    try {
      expect(() =>
        lease.bindStorage(identity, 1, "api", {
          serving: () => true,
          checkGrant: async () => true,
        }),
      ).toThrow(/cleanup authority/);
    } finally {
      await lease.stop(true);
    }
  });
  it("never interprets incomplete or mixed cleanup intentions as a whole revoke", () => {
    const p = {
      singleton: true,
      deployment: "16341035-c186-43c8-abba-f63e77314420",
      epoch: "9007199254740993",
      profile_generation: "4",
      state: "whole",
      alias: "object-store",
      version,
      sha512,
      grant_generation: 2,
      credential_tag: "private",
      key_id: "private",
      credential_generation: "42",
      unknown_through: "0",
      withdrawn_epoch: null,
      batch: "batch",
      tree_digest: "tree",
      cause: "whole",
      sha256: "digest",
      policy_digest: "digest",
    } as const;
    const observed = cleanupInventory(p);
    expect(Object.keys(observed.cleanup).sort()).toEqual([
      "alias",
      "deployment",
      "epoch",
      "profileGeneration",
      "state",
    ]);
    const { cleanup, ...grant } = observed;
    const keys = ["permissions.net.privateendpoints:object-store"];
    expect(withdrawalMode(name, grant, p)).toBe("ordinary");
    expect(withdrawalMode(name, { ...observed, keys }, p)).toBe("historical");
    expect(withdrawalMode(name, { ...observed, cleanupOnly: true }, p)).toBe("policy");
    for (const bad of [
      observed,
      { ...grant, keys },
      { ...grant, cleanupOnly: true as const },
      { ...observed, keys, cleanupOnly: true as const },
      { ...observed, keys: [...keys, "permissions.kv"] },
      { ...observed, keys, generation: 3 },
      { ...observed, keys, cleanup: { ...cleanup, epoch: "9007199254740992" } },
    ])
      expect(() => withdrawalMode(name, bad, p)).toThrow();
    expect(() => withdrawalMode("other", { ...observed, keys }, p)).toThrow();
    expect(() => withdrawalMode(name, { ...observed, keys }, undefined)).toThrow();
  });
  it("keeps policy-only requests explicit and epochs lossless", () => {
    const cleanup = {
      deployment: "16341035-c186-43c8-abba-f63e77314420",
      epoch: "9007199254740993",
      profileGeneration: "4",
      state: "whole",
      alias: "object-store",
    };
    const body = { revision: { version, sha512 }, generation: 1, cleanupOnly: true, cleanup };
    expect(PermissionRevokeBody.parse(body)).toEqual(body);
    for (const epoch of [1, "0", "01", "9223372036854775808", "1.2"])
      expect(
        PermissionRevokeBody.safeParse({ ...body, cleanup: { ...cleanup, epoch } }).success,
      ).toBe(false);
    expect(PermissionRevokeBody.safeParse({ ...body, cleanupOnly: false }).success).toBe(false);
  });
  it("accepts the exact positive inventory generation for a whole revoke", () => {
    const body = { revision: { version, sha512 }, reason: "stop", generation: 12 };
    expect(PermissionRevokeBody.parse(body)).toEqual(body);
    for (const generation of [0, -1, 0.5, "12", Number.MAX_SAFE_INTEGER + 1])
      expect(PermissionRevokeBody.safeParse({ ...body, generation }).success).toBe(false);
  });
  it("derives the release descriptor from the actual private endpoint environment", () => {
    const config = resolveConfig(
      {
        db: { url: "postgres://u:p@localhost/db" },
        redis: { url: "redis://localhost:6379" },
        masterKey: Buffer.alloc(32, 1).toString("base64"),
      },
      {
        CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT: "http://seaweedfs-s3:8333",
        CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__PUBLIC_ENDPOINT: "https://example.test",
        CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN: "http://seaweedfs-s3:8333",
        CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS: '["object-store-s3"]',
      },
    );
    expect(storageCleanupReview(deploymentCleanupScope(config))).toEqual(
      storageCleanupReview(personalComposeCleanup()),
    );
    expect(() => deploymentCleanupScope({ ...config, extensionConfig: {} })).toThrow();
  });
  it("defaults to off and keeps general hosts unchanged", () => {
    expect(envOverrides({ CAPYBARA_EXTENSION_HOST__PERSONAL_STORAGE: "true" })).toEqual({
      extensionHost: { personalStorage: true },
    });
    expect(KernelConfigSchema.shape.extensionHost.parse({}).personalStorage).toBe(false);
    expect(
      KernelConfigSchema.shape.extensionHost.parse({ personalStorage: true }).personalStorage,
    ).toBe(true);
    for (const host of ["not_configured", "available"] as const) {
      expect(bootstrapBatchHash(host, [])).toBe(
        "bootstrap:v1:" +
          createHash("sha256")
            .update(JSON.stringify({ contract: 1, entries: [], host }))
            .digest("hex"),
      );
    }
    expect(freshBootstrapReview([], "personal_storage", { scope: "public" }).complete).toBe(false);
  });
  it("requires the exact archive, entry, reviewed tree, contract and bootstrap source", () => {
    expect(personalStoragePlacement(candidate, identity)).toEqual(identity);
    for (const change of [
      { source: "file" },
      { source: "extra" },
      { source: "catalog" },
      { source: "config" },
      { required: false },
      { version: "0.9.0" },
      { sha512: null },
      { sha256: "a".repeat(64) },
      { files: new Map() },
      { section: { ...section, entry: "./other.js" } },
      {
        section: {
          ...section,
          manifest: { ...section.manifest, provides: ["object-store@1", "channel@1"] },
        },
      },
      { section: { ...section, client: {} } },
      {
        section: {
          ...section,
          manifest: { ...section.manifest, permissions: { fullAccess: { rawEgress: true } } },
        },
      },
    ]) {
      expect(
        personalStoragePlacement({ ...candidate, ...change } as StorageCandidate, identity),
      ).toBeUndefined();
    }
  });
});

it("refuses ambiguous settings even for a development deployment", () => {
  const base = {
    db: { url: "postgres://u:p@localhost/db" },
    redis: { url: "redis://localhost:6379" },
    masterKey: Buffer.alloc(32, 1).toString("base64"),
  };
  const personalStorage = true;
  expect(
    KernelConfigSchema.parse({ ...base, extensionHost: { personalStorage } }).extensionHost
      .personalStorage,
  ).toBe(true);
  expect(() =>
    resolveConfig(
      { ...base, extensionHost: { personalStorage }, extensionPermissions: { autoApprove: true } },
      {},
    ),
  ).toThrow();
  expect(() =>
    resolveConfig(
      {
        ...base,
        extensionHost: {
          personalStorage,
          isolation: {
            engineUrl: "http://proxy",
            image: `sha256:${"a".repeat(64)}`,
            socketDir: "/run",
          },
        },
      },
      {},
    ),
  ).toThrow(/Personal storage/);
});

it("binds a different review to a verified synthetic pin, with no general isolation", async () => {
  const bytes = await pluginTgz({
    manifest: { name, version },
    packageName: npm,
    extension: { manifest: { provides: ["object-store@1"] } },
  });
  const pin = {
    name,
    version,
    source: "npm" as const,
    npm,
    required: true,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
  const manifest = { ...(await manifests.readBootstrapManifest()), plugins: [pin] };
  const archives = new Map([[name, bytes]]);
  const inputs = () => bootstrapPinInputs(manifest, archives, 1e6);
  expect(
    freshBootstrapReview(await inputs(), "personal_storage", { scope: "public" }).complete,
  ).toBe(false);
  const mock = vi.spyOn(manifests, "readBootstrapManifest").mockResolvedValue(manifest);
  try {
    const pins = await inputs();
    const personal = freshBootstrapReview(pins, "personal_storage", { scope: "public" });
    expect(personal.complete).toBe(true);
    const route = {
      scope: "private" as const,
      alias: "object-store",
      endpoint: {
        origin: "http://seaweedfs-s3:8333",
        pathPrefix: "/",
        allowLoopback: false,
        plugins: [name],
      },
    };
    const privateReview = freshBootstrapReview(pins, "personal_storage", route);
    expect(privateReview.hash).not.toBe(personal.hash);
    expect(privateReview.cleanup).toMatchObject({
      version: 1,
      scope: "private",
      alias: "object-store",
      origin: route.endpoint.origin,
      attempts: 1,
      budgetMs: 5000,
    });
    for (const endpoint of [
      { allowLoopback: true },
      { pathPrefix: "/other" },
      { origin: "http://other:8333" },
      { methods: ["DELETE", "POST"] },
    ]) {
      expect(
        freshBootstrapReview(pins, "personal_storage", {
          ...route,
          endpoint: { ...route.endpoint, ...endpoint },
        }).hash,
      ).not.toBe(privateReview.hash);
    }
    expect(() =>
      freshBootstrapReview(pins, "personal_storage", {
        ...route,
        endpoint: { ...route.endpoint, methods: ["POST"] },
      }),
    ).toThrow();
    expect(() => freshBootstrapReview(pins, "personal_storage")).toThrow();
    expect(() => freshBootstrapReview(pins, "available", route)).toThrow();
    const first = personal.entries[0];
    expect(first?.display?.execution.server).toBe("isolated");
    expect(first?.display?.personalStorage?.entry).toBe("./dist/index.mjs");
    const otherName = "independent";
    const other = await pluginTgz({ manifest: { name: otherName, version }, extension: {} });
    const extra = await bootstrapPinInputs(
      {
        ...manifest,
        plugins: [
          {
            ...pin,
            name: otherName,
            npm: "@test/plugin-independent",
            required: false,
            integrity: `sha512-${createHash("sha512").update(other).digest("base64")}`,
          },
        ],
      },
      new Map([[otherName, other]]),
      1e6,
    );
    const batch = freshBootstrapReview([...pins, ...extra], "personal_storage", {
      scope: "public",
    });
    expect(batch.complete).toBe(true);
    expect(batch.entries[1]?.display?.execution.server).toBe("full-access");
    expect(batch.entries[1]?.reviewHash).toBe(
      freshBootstrapReview(extra, "not_configured").entries[0]?.reviewHash,
    );
    expect(
      freshBootstrapReview(
        pins.map((p) => ({ ...p, sha512: "0".repeat(128) })),
        "personal_storage",
        { scope: "public" },
      ).complete,
    ).toBe(false);
    for (const mode of ["available", "not_configured"] as const) {
      const server = freshBootstrapReview(pins, mode);
      expect(personal.hash).not.toBe(server.hash);
      expect(first?.reviewHash).not.toBe(server.entries[0]?.reviewHash);
    }
    for (const origin of ["extra", "config"] as const) {
      expect(
        freshBootstrapReview(
          pins.map((p) => ({ ...p, origin })),
          "personal_storage",
          { scope: "public" },
        ).complete,
      ).toBe(false);
    }
    archives.set(name, Buffer.concat([bytes, Buffer.from("changed")]));
    expect(
      freshBootstrapReview(await inputs(), "personal_storage", { scope: "public" }).complete,
    ).toBe(false);
  } finally {
    mock.mockRestore();
  }
});

it("refuses revoked or general grants even with matching reviewed bytes", () => {
  const d = { ...candidate, personalStorage: identity };
  const grant = {
    state: "approved" as const,
    generation: 1,
    keys: ["provides:object-store@1"],
    realms: {},
    disabledKeys: [],
    retiredKeys: [],
    retiredForcing: {},
  };
  expect(revisionPlacementOf(d, "not_configured", grant).placement).toBe("pending_review");
  const bound = { ...grant, personalStorage: identity.treeDigest };
  expect(revisionPlacementOf(d, "not_configured", bound).personalStorage).toEqual(identity);
  expect(revisionPlacementOf(d, "not_configured", { ...bound, keys: [] }).placement).toBe(
    "unavailable",
  );
  expect(revisionPlacementOf(candidate, "available", bound).placement).toBe("pending_review");
  expect(revisionPlacementOf(d, "not_configured", { ...bound, state: "revoked" }).placement).toBe(
    "unavailable",
  );
  expect(
    revisionPlacementOf(d, "not_configured", {
      ...bound,
      realms: { server: ["host.no-isolation"] },
    }).placement,
  ).toBe("unavailable");
});

it("rejects a paused process before its watchdog fires and cannot revive on late renewal", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const lease = new DeploymentProfileLease({
      acquire: async () => "1",
      renew: () => pending,
    } as unknown as ProfileStore);
    await lease.start("available");
    const renewal = lease.renew();
    vi.setSystemTime(Date.now() + 5001);
    expect(() => lease.assertFresh()).toThrow();
    expect(lease.signal.aborted).toBe(true);
    finish();
    await expect(renewal).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a running profile lease on its original clock across renewal", async () => {
  const lease = new DeploymentProfileLease({
    acquire: async () => "1",
    renew: async () => {},
  } as unknown as ProfileStore);
  await lease.start("available");
  vi.useFakeTimers();
  try {
    await lease.renew();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    lease.assertFresh();
  } finally {
    vi.useRealTimers();
    await lease.stop(false);
  }
});
