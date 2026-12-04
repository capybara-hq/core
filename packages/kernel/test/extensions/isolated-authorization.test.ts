import { expect, it, vi } from "vitest";
import {
  GRANT_FULL_REVALIDATION_MS,
  type GrantEpochView,
  IsolatedInvocationGrants,
} from "../../src/extensions/isolated/authorization.js";

const instance = () => new AbortController();

/** A grant cache over a controllable epoch: fresh at "1" unless the test changes it. */
function epochGrants(capacity = 10_000) {
  const state: { epoch: string | undefined; clock: number } = { epoch: "1", clock: 0 };
  const read = vi.fn(async () => state.epoch);
  const epochs: GrantEpochView = {
    start: () => {},
    fresh: () => state.epoch,
    ensureFresh: read,
  };
  const grants = new IsolatedInvocationGrants(epochs, capacity, () => state.clock);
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
  await expect(issue()).resolves.toBeUndefined();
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
