import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { expect, it } from "vitest";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";

/**
 * The enforcing branches plan task 1.5a turns on, through the kernel's `REVOCATION_ENFORCEMENT`
 * test seam: on a sibling that dropped every hint, each revocation takes effect within 5 s while
 * unaffected permissions keep serving.
 */
it("enforces each revocation on a sibling that dropped the hint within 5 s", async () => {
  const r = await startRevocationReplicas({ enforce: true });
  const redis = new Redis(r.redisUrl);
  try {
    const { siblingCtx, revocations, revision } = r;
    const refused = { name: "ExtensionPermissionError" };
    const within5s = async (assertion: () => Promise<void> | void) => {
      const startedAt = performance.now();
      await expect
        .poll(
          async () => {
            try {
              await assertion();
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 5_000, interval: 50 },
        )
        .toBe(true);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
    };
    await expect(siblingCtx.kv.set("k", "v", { ttlSeconds: 60 })).resolves.toBeUndefined();
    expect(await r.policyOnSibling()).toEqual({ allowed: true });

    // a capability key: refused, the rest keeps serving
    const before = await r.epoch();
    await revocations.revokeKeys(revision, ["permissions.kv"], { accountId: null });
    expect(await r.epoch()).toBe(before + 1n);
    await within5s(() => expect(siblingCtx.kv.get("k")).rejects.toMatchObject(refused));
    await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();
    expect(r.echoOnSibling()).toBe(true);

    // a handle held under a capability: the ctx.lock lease is released
    const held = await siblingCtx.lock.acquire("held", { ttlMs: 60_000 });
    expect(held).not.toBeNull();
    const lockKeys = () => redis.keys(`*${REVOCATION_FIXTURE}:lock:held*`);
    expect(await lockKeys()).toHaveLength(1);
    await revocations.revokeKeys(revision, ["permissions.lock"], { accountId: null });
    await within5s(async () => expect(await lockKeys()).toHaveLength(0));
    await expect(siblingCtx.lock.acquire("again", { ttlMs: 1_000 })).rejects.toMatchObject(refused);

    // the observe key of a mount with a policy hook: the policy hook denies, never sees payloads
    await revocations.revokeKeys(revision, ["permissions.hooks:tool.preExecute"], {
      accountId: null,
    });
    await within5s(async () =>
      expect(await r.policyOnSibling()).toMatchObject({
        allowed: false,
        plugin: REVOCATION_FIXTURE,
      }),
    );
    expect(r.echoOnSibling()).toBe(true);

    // a registration key: withdrawn
    await revocations.revokeKeys(revision, ["permissions.tools:echo"], { accountId: null });
    await within5s(() => expect(r.echoOnSibling()).toBe(false));
    await expect(siblingCtx.bus.publish("revocation", {})).resolves.toBeUndefined();

    // keys no running surface can withdraw alone are refused, not shown as withdrawn
    await expect(
      revocations.revokeKeys(revision, ["table:todos"], { accountId: null }),
    ).rejects.toMatchObject({ code: "unknown_keys" });

    // server full access: the in-process generation's ctx is refused and it is unloaded; the
    // host reason still applies, so it waits for a new review instead of restarting isolated
    await revocations.revokeKeys(revision, ["execution.full-access:server"], { accountId: null });
    await within5s(() =>
      expect(siblingCtx.bus.publish("revocation", {})).rejects.toMatchObject(refused),
    );
    await expect
      .poll(() => r.sibling.current(REVOCATION_FIXTURE), { timeout: 10_000, interval: 50 })
      .toBeUndefined();
    await expect.poll(() => r.dropped.mock.calls.length).toBeGreaterThan(0);
  } finally {
    redis.disconnect();
    await r.close();
  }
});

it("refuses a revoked private endpoint on the sibling without an invalidation hint", async () => {
  const server = createServer((_req, res) => res.end("private test endpoint"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const r = await startRevocationReplicas({ enforce: true, privateEndpointOrigin: origin });
    try {
      const probe = async () => (await r.siblingCtx.net.fetch(`${origin}/probe`)).text();
      expect(await probe()).toBe("private test endpoint");
      await expect(r.siblingCtx.net.fetch(`${origin}/undeclared`)).rejects.toMatchObject({
        code: "net.private_address",
      });
      const revokedAt = performance.now();
      await r.revocations.revokeKeys(
        r.revision,
        ["permissions.net.privateendpoints:revocation-test"],
        {
          accountId: null,
        },
      );
      await expect
        .poll(
          async () => {
            try {
              await probe();
              return undefined;
            } catch (error) {
              return error;
            }
          },
          { timeout: 5_000, interval: 50 },
        )
        .toMatchObject({ name: "ExtensionPermissionError" });
      expect(performance.now() - revokedAt).toBeLessThan(5_000);
      await expect(r.siblingCtx.bus.publish("still-serving", {})).resolves.toBeUndefined();
      expect(r.dropped).toHaveBeenCalled();
    } finally {
      await r.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
