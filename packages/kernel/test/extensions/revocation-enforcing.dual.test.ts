import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import type { PermissionReviewView } from "../../src/extensions/permissions.schemas.js";
import {
  REVOCATION_FIXTURE,
  REVOCATION_QUEUE,
  REVOCATION_TOPIC,
  startRevocationReplicas,
} from "../helpers/revocation-replicas.js";
import type { Req } from "../helpers/runs.js";

/**
 * Revocation is enforced (plan task 1.5a): on a sibling that dropped every hint, each revocation
 * takes effect within 5 s while unaffected permissions keep serving.
 */
it("enforces each revocation on a sibling that dropped the hint within 5 s", async () => {
  const r = await startRevocationReplicas();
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
  const r = await startRevocationReplicas();
  try {
    const { account, request } = await r.adminSession();
    const key = "permissions.bus";
    await r.revocations.revokeKeys(r.revision, [key], { accountId: account.id });
    // the instance the sibling serves at each call (restoring bus reloads it: the revocation
    // disposed the subscription its setup made)
    const useBus = async () => {
      try {
        await r.siblingCurrentCtx().bus.publish(REVOCATION_TOPIC, { probe: true });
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
    // the subscription its setup makes receives messages again
    const marker = { restored: performance.now() };
    await expect
      .poll(async () => {
        await r.siblingCurrentCtx().bus.publish(REVOCATION_TOPIC, marker);
        return globalThis.__revocationBus?.some(
          (m) => (m as { restored?: number }).restored === marker.restored,
        );
      })
      .toBe(true);
  } finally {
    await r.close();
  }
});

it("runs new jobs again after permissions.queue is revoked and restored", async () => {
  const r = await startRevocationReplicas({ worker: true });
  try {
    const { account, request } = await r.adminSession();
    const ran = (n: number) =>
      globalThis.__revocationJobs?.some((d) => (d as { n?: number }).n === n);
    await r.siblingCurrentCtx().queue.add(REVOCATION_QUEUE, { n: 1 });
    await expect.poll(() => ran(1)).toBe(true);
    await r.revocations.revokeKeys(r.revision, ["permissions.queue"], { accountId: account.id });
    // revoked: the workers its setup started were stopped on both replicas
    await expect
      .poll(async () => {
        try {
          await r.siblingCurrentCtx().queue.add(REVOCATION_QUEUE, { n: 0 });
          return "available";
        } catch (err) {
          return (err as Error).name;
        }
      })
      .toBe("ExtensionPermissionError");
    // The sibling drops the revocation hint and reloads when its lease observes the restored grant.
    // Wait for that reload to finish registering its worker before probing the queue.
    let observeReload!: (generation: Promise<number>) => void;
    const reloaded = new Promise<number>((resolve) => {
      observeReload = resolve;
    });
    const reload = r.sibling.reload.bind(r.sibling);
    vi.spyOn(r.sibling, "reload").mockImplementation((...args) => {
      const result = reload(...args);
      observeReload(result.then((instance) => instance.generation));
      return result;
    });
    const [, generation] = await Promise.all([
      restoreReviewedKeys(request).then((restored) => {
        expect(restored.statusCode, restored.body).toBe(200);
      }),
      reloaded,
    ]);
    expect(generation).toBe(2);
    expect(r.sibling.current(REVOCATION_FIXTURE)?.generation).toBe(generation);
    await expect
      .poll(async () => {
        try {
          await r.siblingCurrentCtx().queue.add(REVOCATION_QUEUE, { n: 2 }, { jobId: "after" });
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);
    await expect.poll(() => ran(2), { timeout: 10_000 }).toBe(true);
  } finally {
    await r.close();
  }
});

it("brings a fully key-revoked revision back on the sibling after a restore notification", async () => {
  const r = await startRevocationReplicas();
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

it("refuses a revoked private endpoint on the sibling without an invalidation hint", async () => {
  const server = createServer((_req, res) => res.end("private test endpoint"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const r = await startRevocationReplicas({ privateEndpointOrigin: origin });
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
        .toMatchObject({ name: "NetDeniedError", code: "net.private_address" });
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
