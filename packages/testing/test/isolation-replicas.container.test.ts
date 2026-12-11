import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asPlatform, createDb, kernelDb } from "@capybara-hq/kernel";
import { afterAll, describe, expect, it } from "vitest";
import { PushDelivery } from "../../kernel/src/push/delivery.js";
import { selfSigned } from "../../kernel/test/net/self-signed.js";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  expectStopsServing,
  type IsolationStack,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolatedTestKernel,
  startIsolationStack,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { createLocalAccount, login } from "../src/kernel-helpers.js";

// `@capybara-hq/testing/isolation` slice 2 for real (isolation profile only, like
// isolation.container.test.ts): two isolated replicas where a revocation on replica 0 makes
// replica 1 stop serving the plugin with its hints dropped (the grant epoch alone), and a brokered
// push provider admitted with `pushProviderFixture` whose reviewed endpoint hostname the net seam
// maps to a local HTTPS fake with a test CA: the delivery reaches it with the kernel-placed
// credential, and an unmapped reviewed host reaches nothing.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const dirs: string[] = [];
let stack: IsolationStack | undefined;
afterAll(async () => {
  await stack?.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sharedStack(): Promise<IsolationStack> {
  if (!probe.ok) throw new Error(probe.reason);
  stack ??= await startIsolationStack({
    engineSocket: probe.profile.engineSocket,
    stateDir: probe.profile.stateDirectory,
    image: probe.profile.image,
  });
  return stack;
}

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "isolation-replicas-"));
  dirs.push(dir);
  return dir;
}

describe.skipIf(skip !== null)(
  `the isolated plugin harness, slice 2${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    it("stops serving a revoked plugin on the sibling replica through the grant epoch", async () => {
      const plugin = "isolation-trigger-source";
      const archive = await packPluginArchive(fakeExtensionDir(plugin), await workDir());
      const harness = await startIsolatedDualReplica({
        stack: await sharedStack(),
        extensions: [archive.file],
      });
      try {
        const [a, b] = harness.replicas;
        // the harness asserted both already; the assertion stays callable per replica
        await a.expectIsolated(plugin);
        await b.expectIsolated(plugin);
        expect(await b.executionTier(plugin)).toBe("isolated");
        // only the grant epoch can reach replica 1 now
        await b.dropHints();
        await a.revokeGrant(plugin, { reason: "slice 2 revocation" });
        const sibling = await expectStopsServing(b, plugin, { withinMs: 15_000 });
        await expectStopsServing(a, plugin, { withinMs: 15_000 });
        console.info(`isolated sibling stopped serving ${plugin} after ${Math.round(sibling)} ms`);
      } finally {
        await harness.stop();
      }
    });

    it("delivers a brokered push through the net seam with the kernel-placed credential", async () => {
      const plugin = "isolation-push";
      const host = "push.isolation.test";
      const credential = "isolation-bearer-credential";
      const token = "device-token-0123456789abcdef";
      const { cert, key } = selfSigned([host], ["127.0.0.1"]);
      const seen: { path: string; authorization: string | undefined }[] = [];
      const fake: Server = createServer({ cert, key }, (req, res) => {
        seen.push({ path: req.url ?? "", authorization: req.headers.authorization });
        req.resume();
        req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
      });
      // the fixture's reviewed endpoints name port 47443
      await new Promise<void>((r) => fake.listen(47443, "127.0.0.1", r));
      try {
        const archive = await packPluginArchive(fakeExtensionDir(plugin), await workDir());
        const kernel = await startIsolatedTestKernel({
          stack: await sharedStack(),
          extensions: [archive.file],
          admission: { [plugin]: { pushProviderFixture: true } },
          net: { hosts: { [host]: ["127.0.0.1"] }, ca: cert },
          config: {
            roles: ["api", "worker"],
            extensionConfig: { [plugin]: { credential } },
          },
        });
        try {
          const raw = createDb(kernel.db.config.url, 2);
          let accountId: string;
          try {
            accountId = await createLocalAccount(kernelDb(raw), "pusher");
          } finally {
            await raw.destroy();
          }
          const req = await login(kernel, "pusher");
          const registered = await req({
            method: "POST",
            url: "/api/v1/me/push-registrations",
            payload: {
              platform: "ios",
              appId: "com.example.app",
              provider: plugin,
              token,
              locale: "en",
              deviceName: "Phone",
            },
          });
          expect(registered.statusCode, registered.body).toBe(201);
          const registrationId = (registered.json() as { id: string }).id;
          const delivery = kernel.app.get(PushDelivery, { strict: false });
          const message = (title: string) => ({
            title,
            body: "",
            path: "/c/1",
            threadId: "t-1",
            collapseId: `c-${title}`,
            origin: "https://app.example.com",
          });
          const deliver = (title: string) =>
            asPlatform("isolated harness push delivery", () =>
              delivery.deliver({
                eventId: `isolation-push-${title}`,
                registrationId,
                accountId,
                message: message(title),
              }),
            );
          expect(await deliver("hello")).toBe("delivered");
          expect(seen).toEqual([{ path: `/send/${token}`, authorization: `Bearer ${credential}` }]);
          // an unmapped reviewed host gets no test resolution: the delivery fails, nothing arrives
          const unmapped = await deliver("unmapped").then(
            (outcome) => outcome,
            (error: unknown) => `threw: ${String(error)}`,
          );
          expect(unmapped).not.toBe("delivered");
          expect(seen).toHaveLength(1);
        } finally {
          await kernel.close();
        }
      } finally {
        fake.closeAllConnections();
        await new Promise((r) => fake.close(r));
      }
    });
  },
);
