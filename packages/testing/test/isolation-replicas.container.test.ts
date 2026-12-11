import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, ExtensionRegistry, kernelDb } from "@capybara-hq/kernel";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import {
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
} from "../../kernel/src/extensions/isolated/cold-start.js";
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
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  TEST_PASSWORD,
  waitFor,
} from "../src/kernel-helpers.js";

/** One entry of `GET /api/v1/meta`'s `features.push`. */
type PushCoverage = { appId: string; providers: string[] };

// `@capybara-hq/testing/isolation` slice 2 for real (isolation profile only, like
// isolation.container.test.ts): two isolated replicas where a revocation on replica 0 makes
// replica 1 stop serving the plugin with its hints dropped (the grant epoch alone), and a brokered
// push provider (the catalog marks push-provider@1 isolatable, 2.5b) whose reviewed origin (port 443) the net seam
// maps to a local HTTPS fake on a random port with a test CA. The push comes from a real event made
// through the public API (an inbox item posted by an isolated plugin's UI action): its delivery
// reaches the fake with the kernel-placed credential, and a template naming an origin no endpoint
// declares is refused although the seam maps that origin to the same fake.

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

/** Every string reachable from `value` through its own properties (functions skipped). */
function stringsOf(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((v) => stringsOf(v, seen));
}

/** The status of a password login on `replica` (`POST /api/v1/auth/login`). */
async function loginStatus(
  replica: { request(path: string, init?: RequestInit): Promise<Response> },
  login: string,
  password: string,
): Promise<number> {
  const res = await replica.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-capybara-csrf": "1" },
    body: JSON.stringify({ login, password }),
  });
  await res.body?.cancel();
  return res.status;
}

/**
 * What happened to the pushes when a wait times out: the inbox items, the push outbox rows, every
 * BullMQ job on the push queue (state fields only) and the kernel's warnings and errors.
 */
async function pushDiagnostics(adminUrl: string, redisUrl: string, log: string[]): Promise<string> {
  const db = kernelDb(createDb(adminUrl, 1));
  const redis = new Redis(redisUrl);
  try {
    const items = await db
      .selectFrom("inbox_items")
      .select(["id", "title", "state", "plugin"])
      .execute();
    const outbox = await db
      .selectFrom("outbox")
      .select(["queue", "job_name", "job_id", "attempts", "last_error"])
      .where("queue", "=", "cap-push-deliver")
      .execute();
    const keys = (await redis.keys("bull:cap-push-deliver:*")).filter((k) =>
      /:push-[^:]+$/.test(k),
    );
    const jobs = await Promise.all(
      keys.map(async (k) => {
        const [name, atm, failedReason, finishedOn, returnvalue] = await redis.hmget(
          k,
          "name",
          "atm",
          "failedReason",
          "finishedOn",
          "returnvalue",
        );
        return { key: k, name, atm, failedReason, finishedOn, returnvalue };
      }),
    );
    return JSON.stringify({ items, outbox, jobs, log: log.slice(-60) }, null, 1);
  } catch (error) {
    return `diagnostics failed: ${String(error)}`;
  } finally {
    redis.disconnect();
    await db.destroy();
  }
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
        // the super admin has no public password: before the first revocation it does not exist
        expect(Object.keys(harness.admin)).toEqual(["login"]);
        expect(await loginStatus(a, harness.admin.login, TEST_PASSWORD)).not.toBe(200);
        // only the grant epoch can reach replica 1 now: its hints, the grant revocation hint
        // (fenceRevocation) included, are swallowed and recorded
        await b.dropHints();
        const sent = performance.now();
        await a.revokeGrant(plugin, { reason: "slice 2 revocation" });
        // now it exists, and neither the public test password nor anything on the handle signs in
        const candidates = new Set([TEST_PASSWORD, ...stringsOf(harness)]);
        for (const password of candidates) {
          expect(await loginStatus(a, harness.admin.login, password)).not.toBe(200);
        }
        // timed from the revocation request; the epoch is polled once a second
        const sibling = await expectStopsServing(b, plugin, { withinMs: 15_000, since: sent });
        await expectStopsServing(a, plugin, { withinMs: 15_000, since: sent });
        // the revoking replica's hint reached replica 1 and was swallowed there, so what stopped
        // it was the grant epoch
        const dropped = await waitFor(
          async () => {
            const calls = await b.droppedHints();
            return calls.includes("fenceRevocation") ? calls : null;
          },
          15_000,
          "the swallowed grant revocation hint on replica 1",
        );
        expect(dropped).toContain("fenceRevocation");
        console.info(
          `isolated sibling stopped serving ${plugin} ${Math.round(sibling)} ms after the revocation request (epoch only; swallowed hints: ${dropped.join(", ")})`,
        );
      } finally {
        await harness.stop();
      }
    });

    it("pushes an inbox item made through the public API to the net seam's fake, with the kernel-placed credential", async () => {
      const push = "isolation-push";
      const notifier = "isolation-trigger-source";
      const host = "push.isolation.test";
      const undeclared = "undeclared.isolation.test";
      const credential = "isolation-bearer-credential";
      const token = "device-token-0123456789abcdef";
      const { cert, key } = selfSigned([host, undeclared], ["127.0.0.1"]);
      const seen: { host: string | undefined; path: string; authorization: string | undefined }[] =
        [];
      const fake: Server = createServer({ cert, key }, (req, res) => {
        seen.push({
          host: req.headers.host,
          path: req.url ?? "",
          authorization: req.headers.authorization,
        });
        req.resume();
        req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
      });
      // a random port: the seam maps the reviewed origin https://push.isolation.test (443) to it,
      // and the undeclared origin too, so only the broker's declared-endpoint check can stop it
      await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
      const { port } = fake.address() as AddressInfo;
      const work = await workDir();
      const kernelLog: string[] = [];
      try {
        const archives = await Promise.all(
          ([push, notifier] as const).map((name) =>
            packPluginArchive(fakeExtensionDir(name), work),
          ),
        );
        const kernel = await startIsolatedTestKernel({
          stack: await sharedStack(),
          extensions: archives.map((a) => a.file),
          // warnings and errors, for the diagnostics of a timed-out wait
          log: {
            level: "warn",
            write: (line) => {
              kernelLog.push(line.slice(0, 600));
              if (kernelLog.length > 200) kernelLog.shift();
            },
          },
          net: {
            hosts: {
              [`${host}:443`]: { address: "127.0.0.1", port },
              [`${undeclared}:443`]: { address: "127.0.0.1", port },
            },
            ca: cert,
          },
          config: {
            roles: ["api", "worker"],
            // the push origin, and inbox titles in the body (`undeclared` picks the other origin)
            http: { port: 0, publicUrl: "https://cap.example" },
            push: { previews: "titles" },
            extensionConfig: { [push]: { credential } },
          },
        });
        try {
          // What kernel callers get from the registry keeps the lane start budget: push-provider
          // is a tracked point (the in-flight tracker's Proxy over provide's gated object), the
          // trigger source is provide's gated object itself (#1519)
          for (const [point, plugin] of [
            ["push-provider", push],
            ["trigger-source", notifier],
          ] as const) {
            const listed = kernel.app
              .get(ExtensionRegistry)
              .list(point)
              .find((entry) => entry.plugin === plugin)?.impl;
            expect(listed, `${point} of ${plugin}`).toBeDefined();
            expect(isolatedCallBudget(listed, 2_000), `${point} of ${plugin}`).toBe(
              2_000 + LANE_COLD_START_BUDGET_MS,
            );
          }
          const raw = createDb(kernel.db.config.url, 2);
          try {
            await createLocalAccount(kernelDb(raw), "pusher");
          } finally {
            await raw.destroy();
          }
          // everything below is the public HTTP API: sign in, an org, the device, a UI action
          const req = await login(kernel, "pusher");
          const orgId = await createOrg(req, "Push");
          await enableOrgExtension(req, orgId, notifier);
          // the provider answers apps() from its isolated deployment lane, which starts on first
          // use: the public meta lists the app id once it does
          await waitFor(
            async () => {
              const meta = await req({ method: "GET", url: "/api/v1/meta" });
              const covered = (meta.json() as { features?: { push?: PushCoverage[] } }).features
                ?.push;
              return covered?.some(
                (c) => c.appId === "com.example.app" && c.providers.includes(push),
              );
            },
            60_000,
            "the public meta listing the push provider's app id",
          );
          const registered = await req({
            method: "POST",
            url: "/api/v1/me/push-registrations",
            payload: {
              platform: "ios",
              appId: "com.example.app",
              provider: push,
              token,
              locale: "en",
              deviceName: "Phone",
            },
          });
          expect(registered.statusCode, registered.body).toBe(201);
          const registrationId = (registered.json() as { id: string }).id;
          const ping = async (nonce: string, title: string) => {
            const res = await req({
              method: "POST",
              url: `/api/v1/orgs/${orgId}/ui/actions/${notifier}/notify`,
              payload: { actionId: "ping", payload: { nonce, title }, locale: "en" },
            });
            expect(res.statusCode, res.body).toBe(200);
          };
          // the inbox item owes a push fanout, whose delivery job the worker runs
          await ping("1", "Hello");
          await waitFor(async () => seen.length > 0, 60_000, "the push delivery at the fake").catch(
            async (error: unknown) => {
              throw new Error(
                `${String(error)}\n${await pushDiagnostics(kernel.db.adminUrl, kernel.redisUrl, kernelLog)}`,
              );
            },
          );
          expect(seen).toEqual([
            { host, path: `/send/${token}`, authorization: `Bearer ${credential}` },
          ]);
          // a template naming an origin no endpoint declares: the broker refuses it (the kernel
          // test asserts IsolatedRpcError "refused"), so the attempt fails as a thrown provider
          // error, not an answer, and the fake that origin is mapped to sees nothing
          await ping("2", "undeclared");
          const db = kernelDb(createDb(kernel.db.adminUrl, 1));
          const redis = new Redis(kernel.redisUrl);
          try {
            const itemId = await waitFor(
              async () =>
                (
                  await db
                    .selectFrom("inbox_items")
                    .select("id")
                    .where("title", "=", "undeclared")
                    .executeTakeFirst()
                )?.id,
              30_000,
              "the undeclared inbox item",
            );
            // the delivery job (`push-inbox-<item>-<registration>` on `cap-push-deliver`) records
            // a failed attempt
            const job = `bull:cap-push-deliver:push-inbox-${itemId}-${registrationId}`;
            const failure = await waitFor(
              async () => {
                const [failedReason] = await redis.hmget(job, "failedReason");
                return failedReason || null;
              },
              60_000,
              "a failed attempt of the undeclared delivery",
            );
            // not "answered transient" (a response from somewhere) and not completed as "auth"
            expect(failure).toBe(`push provider ${push} threw an error`);
          } finally {
            redis.disconnect();
            await db.destroy();
          }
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
