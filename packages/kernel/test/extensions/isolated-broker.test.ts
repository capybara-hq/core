import { beforeEach, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { currentScope } from "../../src/infra/database/org-scope.js";

const current = new AbortController();
const lookup = vi.fn(async () => currentScope());
const put = vi.fn(async () => {});
const allow = vi.fn(async () => true);
const network = vi.fn(async () => false);
const fetcher = vi.fn(async () => new Response(null));
const ctx = {
  kv: { set: put },
  people: { get: lookup },
  net: { fetch: fetcher },
} as unknown as KernelExtensionContext;
const broker = createIsolatedBroker({
  ctx,
  plugin: "isolated-fixture",
  authorize: allow,
  network,
  effects: () => {
    throw new Error("No effects in this fixture");
  },
  keys: () => {
    throw new Error("No keyring in this fixture");
  },
});
const org: Invocation = { mode: "org", orgId: "org-a" };

beforeEach(() => {
  vi.clearAllMocks();
  allow.mockResolvedValue(true);
});

it("uses the admitted organization and refuses an organization supplied by the child", async () => {
  await expect(
    broker("broker.people.get", [{ orgId: "org-b" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(lookup).not.toHaveBeenCalled();
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).resolves.toEqual({ kind: "org", orgId: "org-a" });
});

it("denies setup writes, stale admission and undeclared network calls", async () => {
  await expect(
    broker(
      "broker.kv.set",
      ["key", "value", { ttlSeconds: 10 }],
      { ...org, mode: "setupCheck" },
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  await expect(
    broker(
      "broker.net.fetch",
      ["https://example.test", { method: "GET", headers: [] }],
      org,
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  allow.mockResolvedValue(false);
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(put).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps keys scoped to the admitted organization", async () => {
  await broker("broker.kv.set", ["key", "value", { ttlSeconds: 10 }], org, current.signal);
  expect(put).toHaveBeenCalledWith("org-a:key", "value", { ttlSeconds: 10 });
});
