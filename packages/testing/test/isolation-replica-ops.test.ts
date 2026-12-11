import { ExtensionHost, ExtensionRegistry, KernelConfigSchema } from "@capybara-hq/kernel";
import { describe, expect, it } from "vitest";
import {
  expectStopsServing,
  isolatedKernelConfig,
  isolatedKernelConfigInput,
  isolatedReplicaConfig,
} from "../src/isolation/index.js";
import { replicaOps } from "../src/isolation/replica-ops.js";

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
