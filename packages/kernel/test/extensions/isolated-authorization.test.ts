import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import {
  type AdmissionGateState,
  GRANT_FULL_REVALIDATION_MS,
  type GrantEpochView,
  type GrantFence,
  gateAdmission,
  IsolatedGrantUncertain,
  IsolatedInvocationGrants,
} from "../../src/extensions/isolated/authorization.js";
import { traceKernelQueries } from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import {
  type KernelQueryDiagnostic,
  kernelQueryDiagnostics,
} from "../../src/infra/database/query-trace.js";

const instance = () => new AbortController();

/** A grant cache over a controllable epoch: fresh at "1" unless the test changes it. */
function epochGrants(capacity = 10_000, onFence?: (fence: GrantFence) => void) {
  const state: { epoch: string | undefined; clock: number } = { epoch: "1", clock: 0 };
  const read = vi.fn(async () => state.epoch);
  const epochs: GrantEpochView = {
    start: () => {},
    fresh: () => state.epoch,
    ensureFresh: read,
  };
  const grants = new IsolatedInvocationGrants(
    epochs,
    capacity,
    () => state.clock,
    GRANT_FULL_REVALIDATION_MS,
    onFence,
  );
  return { grants, state, read };
}

it("issues one grant for the callback and revokes only the affected org or plugin", async () => {
  const grants = epochGrants().grants;
  const check = vi.fn(async () => true);
  const first = instance().signal;
  const second = instance().signal;
  const a = await grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, first);
  const b = await grants.issue({ plugin: "first", orgId: "org-b" }, check, undefined, first);
  const other = await grants.issue({ plugin: "second", orgId: "org-a" }, check, undefined, second);

  grants.revoke({ plugin: "first", orgId: "org-a" });
  expect(a?.signal.aborted).toBe(true);
  expect(b?.signal.aborted).toBe(false);
  expect(other?.signal.aborted).toBe(false);
  grants.revoke({ plugin: "first" });
  expect(b?.signal.aborted).toBe(true);
  expect(other?.signal.aborted).toBe(false);
  expect(check).toHaveBeenCalledTimes(3);
  other?.release();
  expect(other?.signal.aborted).toBe(true);
});

it("refuses admission when revocation arrives during the database check", async () => {
  const grants = epochGrants().grants;
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((done) => {
    resolve = done;
  });
  const issue = grants.issue(
    { plugin: "first", orgId: "org-a" },
    () => pending,
    undefined,
    instance().signal,
  );
  grants.revoke({ orgId: "org-a" });
  resolve(true);
  await expect(issue).resolves.toBeUndefined();
});

it("revalidates live grants on reconcile when the notification was missed", async () => {
  const grants = epochGrants().grants;
  const check = vi.fn(async () => true);
  const grant = await grants.issue({ plugin: "first" }, check, undefined, instance().signal);
  check.mockRejectedValue(new Error("Authority unavailable"));
  await grants.revalidate();
  expect(grant?.signal.aborted).toBe(true);
  await grants.revalidate();
  expect(check).toHaveBeenCalledTimes(2);
});

it("coalesces cold admission and reuses an idle grant for the same instance and org", async () => {
  const grants = epochGrants().grants;
  const generation = instance();
  const check = vi.fn(async () => true);
  const scope = { plugin: "first", orgId: "org-a" };
  const issue = () => grants.issue(scope, check, undefined, generation.signal);
  const [first, second] = await Promise.all([issue(), issue()]);
  first?.release();
  expect(second?.signal.aborted).toBe(false);
  second?.release();
  const warm = await issue();
  expect(check).toHaveBeenCalledTimes(1);
  generation.abort();
  expect(warm?.signal.aborted).toBe(true);
  const replacement = await grants.issue(scope, check, undefined, instance().signal);
  expect(replacement?.signal.aborted).toBe(false);
  expect(check).toHaveBeenCalledTimes(2);
});

it("revalidates idle grants and denies a new callback after permission loss", async () => {
  const grants = epochGrants().grants;
  const generation = instance();
  const check = vi.fn(async () => true);
  const scope = { plugin: "first", orgId: "org-a" };
  const issue = () => grants.issue(scope, check, undefined, generation.signal);
  (await issue())?.release();
  check.mockResolvedValue(false);
  await grants.revalidate();
  expect(check).toHaveBeenCalledTimes(2);
  await expect(issue()).resolves.toBeUndefined();
});

it("forces a cold read after a cached grant is revoked over the bus", async () => {
  const grants = epochGrants().grants;
  const generation = instance();
  const check = vi.fn(async () => true);
  const scope = { plugin: "first", orgId: "org-a" };
  const issue = () => grants.issue(scope, check, undefined, generation.signal);
  (await issue())?.release();
  grants.revoke({ orgId: "org-a" });
  check.mockResolvedValue(false);
  await expect(issue()).resolves.toBeUndefined();
  expect(check).toHaveBeenCalledTimes(2);
});

it("fences an older catalog check and leaves other orgs and deployment grants current", async () => {
  const grants = epochGrants().grants;
  const generation = instance().signal;
  const check = vi.fn<() => Promise<boolean>>();
  let finishOldCheck!: (allowed: boolean) => void;
  check
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldCheck = resolve;
        }),
    )
    .mockResolvedValue(false);
  const onRevoked = vi.fn();
  const issue = () =>
    grants.issue({ plugin: "first", orgId: "org-a" }, check, onRevoked, generation);
  const oldIssue = issue();
  const unaffected = vi.fn(async () => true);
  const otherOrg = await grants.issue(
    { plugin: "first", orgId: "org-b" },
    unaffected,
    undefined,
    generation,
  );
  const deployment = await grants.issue({ plugin: "first" }, unaffected, undefined, generation);
  expect(check).toHaveBeenCalledTimes(1);

  const refreshed = grants.refreshOrgIntent("org-a");
  await expect(issue()).resolves.toBeUndefined();
  await refreshed;
  finishOldCheck(true);
  await expect(oldIssue).resolves.toBeUndefined();
  expect(check).toHaveBeenCalledTimes(2);
  expect(onRevoked).toHaveBeenCalledOnce();
  expect(unaffected).toHaveBeenCalledTimes(2);
  expect(otherOrg?.signal.aborted).toBe(false);
  expect(deployment?.signal.aborted).toBe(false);
});

it("keeps an eligible org callback running while its catalog intent is refreshed", async () => {
  const grants = epochGrants().grants;
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const issue = () =>
    grants.issue({ plugin: "first", orgId: "org-a" }, check, onRevoked, generation);
  const active = await issue();

  await grants.refreshOrgIntent("org-a");
  const next = await issue();

  expect(active?.signal.aborted).toBe(false);
  expect(next?.signal.aborted).toBe(false);
  expect(check).toHaveBeenCalledTimes(2);
  expect(onRevoked).not.toHaveBeenCalled();
  active?.release();
  next?.release();
});

it.each([true, false])(
  "uses the fresh catalog decision for a fenced admission when fresh finishes first: %s",
  async (freshFirst) => {
    const grants = epochGrants().grants;
    const generation = instance().signal;
    let finishOld!: (allowed: boolean) => void;
    let finishFresh!: (allowed: boolean) => void;
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFresh = resolve;
          }),
      );
    const issue = () =>
      grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, generation);
    const original = issue();
    await Promise.resolve();
    const refresh = grants.refreshOrgIntent();
    await Promise.resolve();
    expect(check).toHaveBeenCalledTimes(2);

    if (freshFirst) {
      finishFresh(true);
      await refresh;
      finishOld(false);
    } else {
      finishOld(false);
      finishFresh(true);
      await refresh;
    }

    const grant = await original;
    expect(grant?.signal.aborted).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    grant?.release();
  },
);

it("treats every cached grant as stale once the epoch advances and closes lost grants", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const scope = { plugin: "first", orgId: "org-a" };
  const issue = () => grants.issue(scope, check, onRevoked, generation);
  const active = await issue();
  (await issue())?.release();
  expect(check).toHaveBeenCalledTimes(1);

  // A revocation committed and no bus hint arrived: only the epoch moved.
  check.mockResolvedValue(false);
  state.epoch = "2";
  await grants.epochChanged();
  expect(active?.signal.aborted).toBe(true);
  expect(onRevoked).toHaveBeenCalledOnce();
  await expect(issue()).resolves.toBeUndefined();
});

it("rechecks a cached grant at the next admission after the epoch advances", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const issue = () => grants.issue({ plugin: "first" }, check, undefined, generation);
  (await issue())?.release();
  state.epoch = "2";
  (await issue())?.release();
  expect(check).toHaveBeenCalledTimes(2);
  (await issue())?.release();
  expect(check).toHaveBeenCalledTimes(2);
});

it("refuses admission when the epoch cannot be confirmed and keeps running calls", async () => {
  const { grants, state, read } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const issue = () =>
    grants.issue({ plugin: "first", orgId: "org-a" }, check, onRevoked, generation);
  const active = await issue();
  state.epoch = undefined;
  // No decision was made: the refusal says so, for a caller that may reopen later (#2195).
  await expect(issue()).rejects.toMatchObject({
    code: "refused",
    reason: "epoch_unconfirmed",
    phase: "admission",
  });
  expect(read).toHaveBeenCalled();
  expect(active?.signal.aborted).toBe(false);
  expect(onRevoked).not.toHaveBeenCalled();
  state.epoch = "1";
  await expect(issue()).resolves.toBeDefined();
  expect(check).toHaveBeenCalledTimes(1);
});

it("fences every cached grant without retiring lanes when the epoch expires", async () => {
  const { grants } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const active = await grants.issue(
    { plugin: "first", orgId: "org-a" },
    check,
    onRevoked,
    generation,
  );
  grants.fenceAll();
  expect(active?.signal.aborted).toBe(true);
  expect(onRevoked).not.toHaveBeenCalled();
  await expect(
    grants.issue({ plugin: "first", orgId: "org-a" }, check, onRevoked, generation),
  ).resolves.toBeDefined();
  expect(check).toHaveBeenCalledTimes(2);
});

it("rechecks a grant after the full revalidation backstop even at the same epoch", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const issue = () => grants.issue({ plugin: "first" }, check, undefined, generation);
  (await issue())?.release();
  state.clock += GRANT_FULL_REVALIDATION_MS - 1;
  (await issue())?.release();
  expect(check).toHaveBeenCalledTimes(1);
  state.clock += 1;
  (await issue())?.release();
  expect(check).toHaveBeenCalledTimes(2);
});

it("evicts the least recently used idle grant across instances and refuses when all are busy", async () => {
  const { grants } = epochGrants(2);
  const check = vi.fn(async () => true);
  const first = instance().signal;
  const second = instance().signal;
  const a = await grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, first);
  const b = await grants.issue({ plugin: "second", orgId: "org-b" }, check, undefined, second);
  await expect(
    grants.issue({ plugin: "first", orgId: "org-c" }, check, undefined, first),
  ).resolves.toBeUndefined();
  a?.release();
  const c = await grants.issue({ plugin: "first", orgId: "org-c" }, check, undefined, first);
  expect(c?.signal.aborted).toBe(false);
  expect(b?.signal.aborted).toBe(false);
  // org-a was evicted: its next admission is a cold check.
  b?.release();
  (await grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, first))?.release();
  expect(check).toHaveBeenCalledTimes(4);
});

it("never trusts an allowed result whose check started before the epoch advanced", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  let finish!: (allowed: boolean) => void;
  const check = vi
    .fn<() => Promise<boolean>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(false);
  const onRevoked = vi.fn();
  const issued = grants.issue({ plugin: "first", orgId: "org-a" }, check, onRevoked, generation);
  await Promise.resolve();
  // The check read a snapshot from before the revocation; the revocation then committed.
  state.epoch = "2";
  finish(true);
  await expect(issued).resolves.toBeUndefined();
  expect(check).toHaveBeenCalledTimes(2);
  expect(onRevoked).toHaveBeenCalledOnce();
});

it("rechecks a superseded catalog check at the new epoch instead of reusing it", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const finishers: ((allowed: boolean) => void)[] = [];
  const check = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finishers.push(resolve);
      }),
  );
  const issued = grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, generation);
  await Promise.resolve();
  const refreshed = grants.refreshOrgIntent("org-a");
  await Promise.resolve();
  expect(check).toHaveBeenCalledTimes(2);
  // The fresh check also started before the epoch moved: its "allowed" is stale too.
  state.epoch = "2";
  finishers[1]?.(true);
  finishers[0]?.(true);
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3));
  finishers[2]?.(false);
  await refreshed;
  await expect(issued).resolves.toBeUndefined();
});

it("aborts in-flight calls not confirmed at the current epoch by the settle deadline", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const confirmed = vi.fn(async () => true);
  const hanging = vi.fn(async () => true);
  const kept = await grants.issue(
    { plugin: "first", orgId: "org-a" },
    confirmed,
    undefined,
    generation,
  );
  const stuck = await grants.issue(
    { plugin: "first", orgId: "org-b" },
    hanging,
    undefined,
    generation,
  );
  const idle = await grants.issue(
    { plugin: "first", orgId: "org-c" },
    confirmed,
    undefined,
    generation,
  );
  idle?.release();
  hanging.mockImplementation(() => new Promise(() => {}));
  state.epoch = "2";
  void grants.epochChanged();
  await vi.waitFor(() => expect(confirmed).toHaveBeenCalledTimes(3));
  grants.fenceStale();
  expect(kept?.signal.aborted).toBe(false);
  expect(stuck?.signal.aborted).toBe(true);
  // Idle grants are not rechecked eagerly on an epoch change: only by their next admission.
  expect(confirmed).toHaveBeenCalledTimes(3);
});

it("does not evict a grant whose admission is still waiting for its check", async () => {
  const { grants } = epochGrants(1);
  const generation = instance().signal;
  let finish!: (allowed: boolean) => void;
  const slow = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const waiting = grants.issue({ plugin: "first", orgId: "org-a" }, slow, undefined, generation);
  await expect(
    grants.issue({ plugin: "first", orgId: "org-b" }, async () => true, undefined, generation),
  ).resolves.toBeUndefined();
  finish(true);
  await expect(waiting).resolves.toBeDefined();
});

it("fences a grant whose check fails without retiring its lanes", async () => {
  const { grants, state } = epochGrants();
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const scope = { plugin: "first", orgId: "org-a" };
  const active = await grants.issue(scope, check, onRevoked, generation);
  check.mockRejectedValueOnce(new Error("Connection reset"));
  state.epoch = "2";
  await grants.epochChanged();
  expect(active?.signal.aborted).toBe(true);
  expect(onRevoked).not.toHaveBeenCalled();
  const again = await grants.issue(scope, check, onRevoked, generation);
  expect(again?.signal.aborted).toBe(false);
  again?.release();
  check.mockResolvedValue(false);
  state.epoch = "3";
  await grants.epochChanged();
  expect(onRevoked).not.toHaveBeenCalled();
  await expect(grants.issue(scope, check, onRevoked, generation)).resolves.toBeUndefined();
  expect(onRevoked).toHaveBeenCalledOnce();
});

it("links each call to its grant only while the call runs, and a revocation still aborts it at once", async () => {
  const grants = epochGrants().grants;
  const check = vi.fn(async () => true);
  const owner = instance().signal;
  let authority: AbortSignal | undefined;
  // Many calls on one long-lived grant leave nothing attached to it once released.
  for (let i = 0; i < 500; i++) {
    const grant = await grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, owner);
    authority ??= grant?.authoritySignal;
    expect(grant?.signal.aborted).toBe(false);
    grant?.release();
    expect(grant?.signal.aborted).toBe(true);
  }
  expect(authority && getEventListeners(authority, "abort")).toHaveLength(0);

  const running = await grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, owner);
  const aborted = vi.fn();
  running?.signal.addEventListener("abort", aborted);
  grants.revoke({ orgId: "org-a" });
  expect(aborted).toHaveBeenCalledTimes(1);
  running?.release();
});

it("confirms only the original grant through epoch changes and concurrent revocation", async () => {
  const { grants, state } = epochGrants();
  const scope = { plugin: "p", orgId: "a" };
  const check = vi.fn(async () => true);
  const grant = await grants.issue(scope, check, undefined, instance().signal);
  state.epoch = "2";
  expect(await grant?.confirm?.()).toBe(true);
  expect(check).toHaveBeenCalledTimes(2);
  state.epoch = "3";
  check.mockImplementationOnce(async () => {
    grants.revoke(scope);
    return true;
  });
  expect(await grant?.confirm?.()).toBe(false);
  const replacement = await grants.issue(scope, check, undefined, instance().signal);
  expect(await grant?.confirm?.()).toBe(false);
  replacement?.release();
  expect(await replacement?.confirm?.()).toBe(false);
  grant?.release();
});

it("names a fence that is not a revocation and reports it for in-flight calls only (#2195)", async () => {
  const fences: GrantFence[] = [];
  const { grants, state } = epochGrants(10_000, (fence) => fences.push(fence));
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const onRevoked = vi.fn();
  const scope = { plugin: "first", orgId: "org-a" };
  const running = await grants.issue(scope, check, onRevoked, generation);
  (
    await grants.issue({ plugin: "first", orgId: "org-b" }, check, onRevoked, generation)
  )?.release();
  check.mockRejectedValue(new Error("Connection reset"));
  await grants.refreshOrgIntent();
  expect(running?.signal.reason).toBeInstanceOf(IsolatedGrantUncertain);
  expect(running?.signal.reason).toMatchObject({
    code: "refused",
    reason: "recheck_failed",
    phase: "in_flight",
  });
  expect(onRevoked).not.toHaveBeenCalled();
  // The idle org-b grant was fenced too, but no live work was cancelled: nothing to report.
  expect(fences).toEqual([{ plugin: "first", orgId: "org-a", reason: "recheck_failed", calls: 1 }]);
  // A new admission whose own check fails made no decision either.
  await expect(grants.issue(scope, check, onRevoked, generation)).rejects.toMatchObject({
    reason: "recheck_failed",
    phase: "admission",
  });
  check.mockResolvedValue(true);
  const reopened = await grants.issue(scope, check, onRevoked, generation);
  expect(reopened?.signal.aborted).toBe(false);
  // Still unconfirmed at the settle deadline: fenced as uncertain and reported.
  check.mockImplementation(() => new Promise(() => {}));
  state.epoch = "2";
  void grants.epochChanged();
  grants.fenceStale();
  expect(reopened?.signal.reason).toMatchObject({
    reason: "recheck_deadline",
    phase: "in_flight",
  });
  expect(fences.at(-1)).toEqual({
    plugin: "first",
    orgId: "org-a",
    reason: "recheck_deadline",
    calls: 1,
  });
  expect(onRevoked).not.toHaveBeenCalled();
});

it("reports an admission whose check found no epoch as unconfirmed even if a read lands after", async () => {
  let fresh: string | undefined;
  const ensureFresh = vi
    .fn<() => Promise<string | undefined>>()
    .mockResolvedValueOnce("1")
    .mockResolvedValueOnce("1")
    .mockImplementationOnce(async () => {
      // The check's own epoch read fails while a concurrent read succeeds.
      fresh = "1";
      return undefined;
    });
  const grants = new IsolatedInvocationGrants(
    { start: () => {}, fresh: () => fresh, ensureFresh },
    10,
    () => 0,
  );
  const check = vi.fn(async () => true);
  await expect(
    grants.issue({ plugin: "first", orgId: "org-a" }, check, undefined, instance().signal),
  ).rejects.toMatchObject({ reason: "epoch_unconfirmed", phase: "admission" });
  expect(check).not.toHaveBeenCalled();
  expect(ensureFresh).toHaveBeenCalledTimes(3);
});

it("traces an epoch read a traced admission waits on as a wait, nothing when fresh or untraced (#2308)", async () => {
  let fresh: string | undefined;
  const ensureFresh = vi.fn(async () => {
    fresh = "1";
    return "1";
  });
  const grants = new IsolatedInvocationGrants(
    { start: () => {}, fresh: () => fresh, ensureFresh },
    10,
    () => 0,
  );
  const events: KernelQueryDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as KernelQueryDiagnostic);
  kernelQueryDiagnostics.subscribe(sink);
  try {
    const owner = instance().signal;
    // untraced: no wait is published, even with a subscriber
    await grants.issue({ plugin: "p", orgId: "org-a" }, async () => true, undefined, owner);
    expect(events).toEqual([]);
    fresh = undefined;
    await traceKernelQueries("call-epoch", () =>
      grants.issue({ plugin: "p", orgId: "org-b" }, async () => true, undefined, owner),
    );
    // fresh: nothing awaited, nothing published
    await traceKernelQueries("call-fresh", () =>
      grants.issue({ plugin: "p", orgId: "org-c" }, async () => true, undefined, owner),
    );
  } finally {
    kernelQueryDiagnostics.unsubscribe(sink);
  }
  expect(events).toEqual([
    {
      callId: "call-epoch",
      statement: "other",
      wait: "epoch",
      ok: true,
      startedAt: expect.any(Number),
      endedAt: expect.any(Number),
    },
  ]);
  expect(ensureFresh).toHaveBeenCalledTimes(2);
});

it("keeps a revocation and a denial plain refusals, never uncertain (#2195)", async () => {
  const fences: GrantFence[] = [];
  const { grants, state } = epochGrants(10_000, (fence) => fences.push(fence));
  const generation = instance().signal;
  const check = vi.fn(async () => true);
  const scope = { plugin: "first", orgId: "org-a" };
  const revoked = await grants.issue(scope, check, undefined, generation);
  grants.revoke(scope);
  expect(revoked?.signal.reason).toBeInstanceOf(IsolatedRpcError);
  expect(revoked?.signal.reason).not.toBeInstanceOf(IsolatedGrantUncertain);
  const denied = await grants.issue(scope, check, undefined, generation);
  check.mockResolvedValue(false);
  state.epoch = "2";
  await grants.epochChanged();
  expect(denied?.signal.aborted).toBe(true);
  expect(denied?.signal.reason).not.toBeInstanceOf(IsolatedGrantUncertain);
  await expect(grants.issue(scope, check, undefined, generation)).resolves.toBeUndefined();
  expect(fences).toEqual([]);
  // An expired epoch is not a revocation either.
  check.mockResolvedValue(true);
  const live = await grants.issue(scope, check, undefined, generation);
  grants.fenceAll();
  expect(live?.signal.reason).toMatchObject({ reason: "epoch_expired" });
  // Both epoch paths are counted too: the in-flight fence and each unconfirmed admission.
  state.epoch = undefined;
  await expect(grants.issue(scope, check, undefined, generation)).rejects.toMatchObject({
    reason: "epoch_unconfirmed",
  });
  expect(fences).toEqual([
    { plugin: "first", orgId: "org-a", reason: "epoch_expired", calls: 1 },
    { plugin: "first", orgId: "org-a", reason: "epoch_unconfirmed", calls: 1 },
  ]);
});

it("reports an admission that waits on a database check, and only that one (#2308)", async () => {
  const { grants, state } = epochGrants();
  const check = vi.fn(async () => true);
  const onCheck = vi.fn();
  const owner = instance().signal;
  // cold: the first admission checks PostgreSQL
  (
    await grants.issue({ plugin: "p", orgId: "org-a" }, check, undefined, owner, onCheck)
  )?.release();
  expect(onCheck).toHaveBeenCalledTimes(1);
  // warm: the cached grant admits without a check
  (
    await grants.issue({ plugin: "p", orgId: "org-a" }, check, undefined, owner, onCheck)
  )?.release();
  expect(onCheck).toHaveBeenCalledTimes(1);
  // a new epoch makes the next admission check again, and report it once
  state.epoch = "2";
  (
    await grants.issue({ plugin: "p", orgId: "org-a" }, check, undefined, owner, onCheck)
  )?.release();
  expect(onCheck).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes(2);
  // a revoked instance is refused before any check: nothing is reported
  const gone = instance();
  gone.abort();
  await expect(
    grants.issue({ plugin: "p", orgId: "org-a" }, check, undefined, gone.signal, onCheck),
  ).resolves.toBeUndefined();
  expect(onCheck).toHaveBeenCalledTimes(2);
});

it("reports each admission that joins a pending check (#2308)", async () => {
  const { grants } = epochGrants();
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((done) => {
    resolve = done;
  });
  const check = vi.fn(() => pending);
  const onCheck = vi.fn();
  const owner = instance().signal;
  const admissions = [1, 2, 3].map(() =>
    grants.issue({ plugin: "p", orgId: "org-a" }, check, undefined, owner, onCheck),
  );
  await vi.waitFor(() => expect(onCheck).toHaveBeenCalledTimes(3));
  expect(check).toHaveBeenCalledTimes(1);
  resolve(true);
  for (const grant of await Promise.all(admissions)) grant?.release();
});

it("refuses a draining, stopping, predecessor, not current or not serving call before the grant cache (#2308)", async () => {
  const open: AdmissionGateState = {
    draining: false,
    predecessor: false,
    current: () => true,
    open: () => true,
    preparing: () => false,
  };
  const draining = () => new Error("draining");
  const { grants } = epochGrants();
  const check = vi.fn(async () => true);
  const onCheck = vi.fn();
  const owner = instance().signal;
  const admit = vi.fn(() =>
    grants.issue({ plugin: "p", orgId: "o" }, check, undefined, owner, onCheck),
  );
  const refusals: Array<[string, Partial<AdmissionGateState>, "rejects" | "refused"]> = [
    // a stopping replica and a draining instance share the flag
    ["draining or stopping", { draining: true }, "rejects"],
    ["predecessor", { predecessor: true }, "rejects"],
    ["not current", { current: () => false }, "refused"],
    ["not serving yet", { open: () => false }, "refused"],
  ];
  for (const [, change, outcome] of refusals) {
    const gated = gateAdmission({ ...open, ...change }, draining, admit);
    if (outcome === "rejects") await expect(gated).rejects.toThrow("draining");
    else await expect(gated).resolves.toBeUndefined();
  }
  expect(admit).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  expect(onCheck).not.toHaveBeenCalled();
  // the storage probe of an instance being prepared still reaches the cache
  (
    await gateAdmission({ ...open, current: () => false, preparing: () => true }, draining, admit)
  )?.release();
  (await gateAdmission(open, draining, admit))?.release();
  expect(admit).toHaveBeenCalledTimes(2);
  expect(onCheck).toHaveBeenCalledTimes(1);
});
