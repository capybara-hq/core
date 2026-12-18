import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Queue, QueueEvents } from "bullmq";
import { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import { AgentDefinitionSchema } from "../../src/agents/definition.js";
import { UNATTENDED_ASK_ERROR } from "../../src/automations/unattended.js";
import { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import type { PermissionReviewView } from "../../src/extensions/permissions.schemas.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createDecidePolicy } from "../../src/tools/policy.js";
import type { ToolRegistry } from "../../src/tools/registry.js";
import { expectSilentCallbackFenced, seedTwoToolCalls } from "../helpers/extension-tool-step.js";
import {
  REVOCATION_FIXTURE,
  REVOCATION_QUEUE,
  REVOCATION_TOPIC,
  startRevocationReplicas,
} from "../helpers/revocation-replicas.js";
import { eventsOf, type Req } from "../helpers/runs.js";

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

it("revokes silent invocation on both replicas without interrupting the admitted call", async () => {
  const r = await startRevocationReplicas({ silentTool: true });
  // As on a loaded runner: each replica's grant epoch poll falls behind after the start, so a
  // policy read finds no fresh epoch on that replica and falls back to the fail-closed "ask"
  // until that replica reads the epoch afresh
  const caughtUp = new WeakSet<GrantEpoch>();
  const fresh = GrantEpoch.prototype.fresh;
  const ensureFresh = GrantEpoch.prototype.ensureFresh;
  const stale = vi.spyOn(GrantEpoch.prototype, "fresh").mockImplementation(function (
    this: GrantEpoch,
  ) {
    return caughtUp.has(this) ? fresh.call(this) : undefined;
  });
  const read = vi.spyOn(GrantEpoch.prototype, "ensureFresh").mockImplementation(function (
    this: GrantEpoch,
  ) {
    caughtUp.add(this);
    return ensureFresh.call(this);
  });
  const name = "blocked_kept";
  const key = `plugin__${REVOCATION_FIXTURE}__${name}`;
  const permission = `permissions.tools.silent:${name}`;
  let release!: () => void;
  let start!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const startedTools: string[] = [];
  globalThis.__revocationInflight = {
    release,
    released,
    started: (tool) => {
      startedTools.push(tool);
      start();
    },
    streaming() {},
  };
  const tool = async (registry: ToolRegistry, toolName = key) => {
    const result = await withOrgScope(r.orgId, () => registry.forAgent(r.orgId, { source: "web" }));
    const tool = result.tools.find(({ key }) => key === toolName);
    if (!tool) throw new Error(`The replica serves ${toolName}`);
    return tool;
  };
  try {
    const { account, request } = await r.adminSession();
    const generation = r.sibling.current(REVOCATION_FIXTURE)?.generation;
    // both replicas' leases confirm the silent tool before its policy is read
    await r.confirmSilentOnBoth(name);
    stale.mockRestore();
    read.mockRestore();
    // What the pipeline decides by (pipeline.ts: silentDefault.confirm(), which reads the grant
    // epoch afresh), not the listing's defaultPolicy: that is a snapshot of the epoch a replica
    // last polled, "ask" whenever that poll is behind, as on a loaded runner
    const before = await tool(r.siblingTools);
    expect(await before.silentDefault?.confirm()).toBe(true);
    expect(await (await tool(r.primaryTools)).silentDefault?.confirm()).toBe(true);
    const ctx = {
      orgId: r.orgId,
      accountId: account.id,
      agentId: randomUUID(),
      conversationId: randomUUID(),
      runId: randomUUID(),
    };
    const def = AgentDefinitionSchema.parse({
      name: "Fixture",
      model: { provider: "stub", model: "test" },
    });
    const decide = createDecidePolicy(r.db);
    await withOrgScope(r.orgId, async () => {
      await r.db
        .insertInto("org_tool_policies")
        .values({
          org_id: r.orgId,
          tool_key: key,
          policy: "ask",
          unattended_policy: "allow",
        })
        .execute();
      expect(await decide(before, def, ctx)).toMatchObject({ ask: { policy: "org" } });
      await r.db
        .deleteFrom("org_tool_policies")
        .where("org_id", "=", r.orgId)
        .where("tool_key", "=", key)
        .execute();
    });
    const undeclared = `plugin__${REVOCATION_FIXTURE}__echo`;
    expect((await tool(r.siblingTools, undeclared)).defaultPolicy).toBe("ask");
    expect((await tool(r.siblingTools, undeclared)).defaultPolicy).toBe("ask");
    expect(r.warnings).toEqual([
      { plugin: REVOCATION_FIXTURE, tool: "echo" },
      { plugin: REVOCATION_FIXTURE, tool: "echo" },
    ]);

    const step = await seedTwoToolCalls(r.siblingApp, r.db, r.orgId, key);
    const pending = step.run();
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("First tool never started");
      }),
    ]);

    const revokedAt = performance.now();
    await r.revocations.revokeKeys(r.revision, [permission], { accountId: account.id });
    expect((await tool(r.primaryTools)).defaultPolicy).toBe("ask");
    await expect
      .poll(async () => (await tool(r.siblingTools)).defaultPolicy, { timeout: 5_000 })
      .toBe("ask");
    expect(performance.now() - revokedAt).toBeLessThan(5_000);
    await expect.poll(() => r.dropped.mock.calls.length).toBeGreaterThan(0);
    const after = await tool(r.siblingTools);
    expect(after.specHash).toBe(before.specHash);
    await withOrgScope(r.orgId, async () => {
      expect(
        await decide(after, def, {
          ...ctx,
          unattended: {
            taskId: randomUUID(),
            taskRunId: randomUUID(),
            trial: false,
            unattendedAsk: "fail",
          },
        }),
      ).toEqual({ refused: UNATTENDED_ASK_ERROR(key), missingGrant: key });
    });
    release();
    expect(await pending).toMatchObject({ kind: "suspended", waitingFor: { kind: "approval" } });
    expect(startedTools).toEqual([name]);
    const events = await withOrgScope(r.orgId, () => eventsOf(r.db, step.conversationId));
    expect(
      events.filter(({ type }) => type === "tool_result").map(({ payload }) => payload),
    ).toEqual([expect.objectContaining({ callId: "first", content: name, isError: false })]);
    expect(events.find(({ type }) => type === "approval_requested")?.payload).toMatchObject({
      callId: "second",
      toolKey: key,
    });

    const restored = await restoreReviewedKeys(request);
    expect(restored.statusCode, restored.body).toBe(200);
    await expect
      .poll(async () => (await tool(r.siblingTools)).defaultPolicy, { timeout: 5_000 })
      .toBe("allow");
    expect(r.sibling.current(REVOCATION_FIXTURE)?.generation).toBe(generation);
    await expectSilentCallbackFenced({
      app: r.siblingApp,
      db: r.db,
      orgId: r.orgId,
      plugin: REVOCATION_FIXTURE,
      tool: name,
      revoke: () => r.revocations.revokeKeys(r.revision, [permission], { accountId: account.id }),
      readDefaultPolicy: async () => (await tool(r.siblingTools)).defaultPolicy,
    });
    expect(startedTools).toEqual([name]);
  } finally {
    stale.mockRestore();
    read.mockRestore();
    release();
    globalThis.__revocationInflight = undefined;
    await r.close();
  }
});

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

/**
 * The queue workers come back with the reload a restore starts. This case fences the sibling's
 * lease itself, so it proves only the rebuilt worker: that a restore reaches the sibling through
 * the epoch alone is the case above ("restores a partially revoked key on the sibling within five
 * seconds using only the epoch", the sibling's hint dropped, no fence).
 */
it("runs new jobs again after permissions.queue is revoked and restored", async () => {
  const r = await startRevocationReplicas({ worker: true });
  // the fixture's queue as BullMQ names it, and its job events (a job's end is awaited, not polled)
  const queueName = `cap.${REVOCATION_FIXTURE}.${REVOCATION_QUEUE}`;
  const connection = { url: r.redisUrl };
  const queue = new Queue(queueName, { connection });
  const events = new QueueEvents(queueName, { connection });
  await events.waitUntilReady();
  try {
    const { account, request } = await r.adminSession();
    const leasesOf = (host: unknown) =>
      (host as { revisionLeases: { fence: (plugin?: string) => Promise<void> } }).revisionLeases;
    /** Both replicas see the grant now (as the hint or the epoch would) and finish what they started. */
    const settle = async () => {
      for (const host of [r.primary, r.sibling]) {
        await leasesOf(host).fence(REVOCATION_FIXTURE);
        // a reload a restore starts runs in the host's serial queue, before this convergence
        await host.converge();
      }
    };
    /** The indexes in `__revocationCtxs` of the instances the replicas serve now. */
    const current = () =>
      [r.primary, r.sibling].map((host) =>
        (globalThis.__revocationCtxs ?? []).indexOf(
          (host.current(REVOCATION_FIXTURE) as unknown as { ctx: never } | undefined)?.ctx as never,
        ),
      );
    /** Adds a job through the sibling's current instance and waits for a worker to finish it. */
    const runJob = async (n: number, jobId: string) => {
      await r.siblingCurrentCtx().queue.add(REVOCATION_QUEUE, { n }, { jobId });
      const job = await queue.getJob(jobId);
      if (!job) throw new Error(`Job ${jobId} was not queued`);
      await job.waitUntilFinished(events, 30_000);
      const ran = globalThis.__revocationJobs?.find((j) => (j as { n?: number }).n === n) as
        | { by: number }
        | undefined;
      // run by a replica's current instance (its ctx), never by one a revocation stopped
      expect(current()).toContain(ran?.by);
    };
    await runJob(1, "before");
    const generation = r.sibling.current(REVOCATION_FIXTURE)?.generation;

    await r.revocations.revokeKeys(r.revision, ["permissions.queue"], { accountId: account.id });
    await settle();
    // revoked: refused, and the workers their setups started are stopped on both replicas
    await expect(r.siblingCurrentCtx().queue.add(REVOCATION_QUEUE, { n: 0 })).rejects.toMatchObject(
      { name: "ExtensionPermissionError" },
    );
    await expect.poll(() => queue.getWorkers(), { timeout: 10_000 }).toHaveLength(0);

    const restored = await restoreReviewedKeys(request);
    expect(restored.statusCode, restored.body).toBe(200);
    await settle();
    // restored: the sibling reloaded (a new generation), its setup defined the worker again, a
    // new job runs on a current instance
    expect(r.sibling.current(REVOCATION_FIXTURE)?.generation).toBe((generation ?? 0) + 1);
    await runJob(2, "after");
  } finally {
    await events.close();
    await queue.close();
    await r.close();
  }
});

it("brings a fully key-revoked revision back on the sibling after a restore notification", async () => {
  // a worker: the restore owes the reconcile of the login the revocation disabled
  const r = await startRevocationReplicas({ worker: true });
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
