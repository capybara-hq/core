import { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import type { PermissionReviewView } from "../../src/extensions/permissions.schemas.js";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";
import type { Req } from "../helpers/runs.js";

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

const permissionPath = `/api/v1/admin/extension-permissions/${REVOCATION_FIXTURE}`;

async function restoreReviewedKeys(request: Req) {
  const response = await request({ method: "GET", url: `${permissionPath}/review` });
  expect(response.statusCode, response.body).toBe(200);
  const { revision, restoration } = response.json() as PermissionReviewView;
  if (!restoration) throw new Error("The review must include revoked keys");
  const keys = restoration.choices.map(({ key }) => key);
  const realms = restoration.choices.flatMap(({ realm }) => (realm === undefined ? [] : [realm]));
  return request({
    method: "POST",
    url: `${permissionPath}/restore`,
    payload: {
      revision,
      generation: restoration.generation,
      disabledKeys: restoration.disabledKeys,
      reviewHash: restoration.hash,
      keys,
      ...(realms.length > 0 && {
        fullAccessAcknowledgement: { reviewHash: restoration.hash, realms },
      }),
    },
  });
}

it("restores a partially revoked key on the sibling within five seconds using only the epoch", async () => {
  const r = await startRevocationReplicas({ enforce: true });
  try {
    const { account, request } = await r.adminSession();
    const key = "permissions.bus";
    await r.revocations.revokeKeys(r.revision, [key], { accountId: account.id });
    const useBus = async () => {
      try {
        await r.siblingCtx.bus.publish("restore-check", {});
        return "available";
      } catch (err) {
        return (err as Error).name;
      }
    };
    await expect.poll(useBus, { timeout: 5_000 }).toBe("ExtensionPermissionError");
    await expect.poll(() => r.dropped.mock.calls.length).toBeGreaterThan(0);
    r.dropped.mockClear();

    const original = r.siblingLifecycle.reconcile.bind(r.siblingLifecycle);
    const reason = `changed:${REVOCATION_FIXTURE}`;
    const reconcile = vi
      .spyOn(r.siblingLifecycle, "reconcile")
      .mockImplementation((why) => (why === reason ? Promise.resolve() : original(why)));
    const start = performance.now();
    const restored = await restoreReviewedKeys(request);
    expect(restored.statusCode, restored.body).toBe(200);
    await expect.poll(useBus, { timeout: 5_000 }).toBe("available");
    expect(performance.now() - start).toBeLessThan(5_000);
    await expect.poll(() => reconcile.mock.calls).toContainEqual([reason]);
    expect(r.dropped).not.toHaveBeenCalled();
  } finally {
    await r.close();
  }
});

it("brings a fully key-revoked revision back on the sibling after a restore notification", async () => {
  const r = await startRevocationReplicas({ enforce: true });
  try {
    const { account, request } = await r.adminSession();
    const revoke = await r.revocations.revokeKeys(r.revision, r.grantKeys, {
      accountId: account.id,
    });
    expect(revoke.grant).toMatchObject({ state: "revoked", revokedByKeys: true });
    await expect
      .poll(() => r.sibling.current(REVOCATION_FIXTURE), { timeout: 20_000 })
      .toBeUndefined();
    const reconcile = vi.spyOn(r.siblingLifecycle, "reconcile");
    const restored = await restoreReviewedKeys(request);
    expect(restored.statusCode, restored.body).toBe(200);
    await expect.poll(() => reconcile.mock.calls).toContainEqual([`changed:${REVOCATION_FIXTURE}`]);
    // A fully revoked revision has no serving lease. The change hint normally reactivates it.
    // If the hint is lost, convergence can restore availability on its next cycle.
    await expect.poll(() => r.echoOnSibling(), { timeout: 20_000 }).toBe(true);
  } finally {
    await r.close();
  }
});
