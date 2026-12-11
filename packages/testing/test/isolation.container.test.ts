import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionRegistry } from "@capybara-hq/kernel";
import type { TriggerSource } from "@capybara-hq/plugin-sdk";
import { getContainerRuntimeClient } from "testcontainers";
import { afterAll, describe, expect, it } from "vitest";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  assertLoopbackOnly,
  executionTierOf,
  expectIsolated,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";

// `@capybara-hq/testing/isolation` for real: the Engine guard from the runtime image, HAProxy with
// the shipped policy, and an in-process kernel without fixture trust that runs a packed plugin on
// the isolated tier. Needs the isolation profile the isolation-load self-test uses (Linux, a
// dedicated user-namespaced Engine with the runtime image loaded, a guard state directory; see
// src/isolation-load/README.md and isolation/README.md) and skips with the probe's reason
// without it. The runtime image is `CAPYBARA_ISOLATION_LOAD_IMAGE`'s image ID, whose tag the guard
// container starts from on the default daemon (the checkout's image in CI).

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
const PLUGIN = "isolation-trigger-source";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(skip !== null)(
  `the isolated plugin harness${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    it("runs a packed plugin on the real isolated tier, checkout-free", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const work = await mkdtemp(join(tmpdir(), "isolation-harness-"));
      dirs.push(work);
      const stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      try {
        expect(stack.isolation.image).toBe(probe.profile.image);
        expect(stack.isolation.socketDir).toBe(join(probe.profile.stateDirectory, "stage"));
        expect(stack.isolation.postgresSocket).toMatch(/\.s\.PGSQL\.5432$/);
        // the guard holds the dedicated Engine's socket and reaches nothing off its network
        const egress = await stack.guard.exec([
          "node",
          "-e",
          "fetch('http://1.1.1.1',{signal:AbortSignal.timeout(5000)}).then(()=>{console.log('reached');process.exit(0)},(e)=>{console.log(String(e.cause??e));process.exit(1)})",
        ]);
        expect(egress.exitCode, egress.output).toBe(1);
        expect(egress.output).not.toContain("reached");
        // HAProxy publishes on loopback only: refused on this host's other addresses
        const client = await getContainerRuntimeClient();
        const proxy = await client.container.inspect(client.container.getById(stack.proxy.getId()));
        assertLoopbackOnly(
          Object.entries(proxy.HostConfig.PortBindings ?? {}).flatMap(([port, list]) =>
            ((list ?? []) as { HostIp?: string }[]).map((b) => ({ port, hostIp: b.HostIp ?? "" })),
          ),
        );
        const port = Number(new URL(stack.isolation.engineUrl).port);
        expect(new URL(stack.isolation.engineUrl).hostname).toBe("127.0.0.1");
        const external = Object.values(networkInterfaces())
          .flat()
          .find((a) => a && a.family === "IPv4" && !a.internal)?.address;
        if (external !== undefined) {
          const reached = await new Promise<boolean>((resolve) => {
            const socket = createConnection({ host: external, port, timeout: 3_000 });
            socket.once("connect", () => {
              socket.destroy();
              resolve(true);
            });
            socket.once("error", () => resolve(false));
            socket.once("timeout", () => {
              socket.destroy();
              resolve(false);
            });
          });
          expect(reached, `${external}:${port}`).toBe(false);
        }
        const archive = await packPluginArchive(fakeExtensionDir(PLUGIN), work);
        const kernel = await startIsolatedTestKernel({
          stack,
          extensions: [archive.file],
          config: { roles: ["api"] },
        });
        try {
          // startIsolatedTestKernel already asserted it; the assertion stays callable mid-test
          expect(kernel.plugins).toEqual([PLUGIN]);
          await expectIsolated(kernel, PLUGIN);
          expect(executionTierOf(kernel, PLUGIN)).toBe("isolated");
          await expect(expectIsolated(kernel, "not-loaded")).rejects.toThrow(
            "serves no instance of it",
          );
          // its registration came from the sandboxed child
          const source = kernel.app
            .get(ExtensionRegistry)
            .current(PLUGIN)
            ?.provided.get("trigger-source@1") as TriggerSource | undefined;
          expect(source?.events().map((e) => e.type)).toEqual(["ping.sent"]);
        } finally {
          await kernel.close();
        }
      } finally {
        await stack.stop();
        // idempotent
        await stack.stop();
      }
    });
  },
);
