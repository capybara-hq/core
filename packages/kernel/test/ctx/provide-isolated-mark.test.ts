import {
  CHANNEL_EXTENSION_POINT,
  type Channel,
  CONTEXT_EXTENSION_POINT,
  defineExtension,
  secret,
} from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { z } from "zod";
import { bindChannelConfig } from "../../src/channels/broker.js";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createDb } from "../../src/db/pool.js";
import {
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import {
  type GrantSurface,
  leaseStateOf,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { recordChannelMeasurement } from "../helpers/channel-measurement.js";

// What ctx.provide serves is not the implementation it was given: every call goes through the
// gate of the provides key (gateProvider: an Object.create shell of the implementation) and the
// push broker. An isolated revision's implementation (isolated/revision.ts markIsolatedPoint) must
// keep its lane start budget on the served object, the one the registry hands to callers.

const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);

function provideContext(impl: object) {
  return provideManifest(
    defineExtension({
      name: "context-mark",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [CONTEXT_EXTENSION_POINT],
      setup(ctx) {
        ctx.provide(CONTEXT_EXTENSION_POINT, impl as never);
      },
    }),
  );
}
function provideManifest(manifest: ReturnType<typeof defineExtension>) {
  const provides = `provides:${manifest.provides?.[0]}`;
  const grant: GrantSurface = {
    generation: 1,
    keys: [provides],
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
    state: "approved",
  };
  const leases = new RevisionLeases({
    epochs: { start() {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (shas) => new Map(shas.map((sha) => [sha, leaseStateOf(grant)])),
    onUnload() {},
    onRestored() {},
  });
  const deps = {
    db,
    keyring: { deriveKey: () => ({ current: Buffer.alloc(32, 1) }) },
    locks: { lease: async () => false },
    leases,
    runWorkers: false,
    log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  } as unknown as KernelDeps;
  const ctx = createExtensionContext(deps, manifest, {}, undefined, {
    sha256: "a".repeat(64),
    inProcess: true,
    db,
  });
  return { ctx, manifest };
}

it("keeps an isolated implementation's lane start budget on what ctx.provide serves", async () => {
  const impl = markIsolatedPoint({ provide: async () => undefined });
  const { ctx, manifest } = provideContext(impl);
  await manifest.setup(ctx as never);
  const served = ctx.provided.get(CONTEXT_EXTENSION_POINT);
  // the provides gate serves a shell of the implementation, another object
  expect(served).not.toBe(impl);
  expect(isolatedCallBudget(served, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
  await ctx.close();
});

it("gives an in-process implementation's served object only the SDK timeout", async () => {
  const { ctx, manifest } = provideContext({ provide: async () => undefined });
  await manifest.setup(ctx as never);
  expect(isolatedCallBudget(ctx.provided.get(CONTEXT_EXTENSION_POINT), 2_000)).toBe(2_000);
  await ctx.close();
});

it("derives matching channel versions in independent replica contexts before and after rotation", async () => {
  const replica = () =>
    provideManifest(
      defineExtension({
        name: "version-test",
        version: "1.0.0",
        sdk: "^0.1.0-rc.0",
        provides: [CHANNEL_EXTENSION_POINT],
        permissions: {
          channelCredentials: [
            {
              scheme: "slack-bot",
              operation: "channel.verify",
              purpose: { zh: "验证", en: "Verify" },
            },
          ],
        },
        channelConnectionSchema: z.object({ botToken: secret(z.string()) }),
        setup(ctx) {
          ctx.provide(CHANNEL_EXTENSION_POINT, {
            features: { threads: false, cards: false, edit: false },
            connectionSchema: z.object({ botToken: secret(z.string()) }),
            async verify({ broker }: Parameters<Channel["verify"]>[0]) {
              return { botUserId: "bot", tenantId: "tenant", botName: broker?.configVersion ?? "" };
            },
            async connect() {},
            async send() {
              throw new Error("unused");
            },
            async update() {
              throw new Error("unused");
            },
          });
        },
      }),
    );
  const replicas = [replica(), replica()];
  try {
    for (const { ctx, manifest } of replicas) await manifest.setup(ctx as never);
    const versions = (botToken: string) =>
      withOrgScope("org", () =>
        Promise.all(
          replicas.map(async ({ ctx }) => {
            const channel = ctx.provided.get(CHANNEL_EXTENSION_POINT) as Channel;
            const config = { botToken };
            bindChannelConfig(config, "connection");
            return (await channel.verify({ config, signal: new AbortController().signal })).botName;
          }),
        ),
      );
    const before = await versions("xoxb-original");
    const after = await versions("xoxb-rotated");
    expect(before[0]).toHaveLength(64);
    expect(before[0]).toBe(before[1]);
    expect(after[0]).toHaveLength(64);
    expect(after[0]).toBe(after[1]);
    expect(after[0]).not.toBe(before[0]);
    recordChannelMeasurement("channel config versions", {
      replicas: 2,
      matched: true,
      rotated: true,
    });
  } finally {
    await Promise.all(replicas.map(({ ctx }) => ctx.close()));
  }
});
