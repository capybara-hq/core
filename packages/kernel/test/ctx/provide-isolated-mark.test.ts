import { CONTEXT_EXTENSION_POINT, defineExtension } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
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

// What ctx.provide serves is not the implementation it was given: every call goes through the
// gate of the provides key (gateProvider: an Object.create shell of the implementation) and the
// push broker. An isolated revision's implementation (isolated/revision.ts markIsolatedPoint) must
// keep its lane start budget on the served object, the one the registry hands to callers.

const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);

function provideContext(impl: object) {
  const provides = `provides:${CONTEXT_EXTENSION_POINT}`;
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
  const manifest = defineExtension({
    name: "context-mark",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [CONTEXT_EXTENSION_POINT],
    setup(ctx) {
      ctx.provide(CONTEXT_EXTENSION_POINT, impl as never);
    },
  });
  const deps = {
    db,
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
