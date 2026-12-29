import { AsyncLocalStorage } from "node:async_hooks";
import { expect, vi } from "vitest";
import type { CatalogCli } from "../../src/catalog/cli.js";
import { ExtensionDeploymentConfigService } from "../../src/extensions/deployment-config.js";
import { ProfileStore } from "../../src/extensions/deployment-profile.js";
import type { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import { lockRevocationGeneration } from "../../src/extensions/permissions.service.js";
import {
  CleanupFenceError,
  type CleanupReservation,
  StorageCleanupPolicy,
} from "../../src/extensions/storage-cleanup-policy.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { accountsFor } from "./identity.js";
import { heldClock } from "./multipart-config-pair.js";
import type { replica } from "./multipart-delivery.js";
import { gate } from "./multipart-loopback.js";
import { withdrawalProof } from "./multipart-withdraw-proof.js";

export const claimCases = [
  "claim-write-public",
  "claim-write-private",
  "claim-clear-public",
  "claim-clear-private",
  "claim-withdraw-public",
  "claim-withdraw-private",
  "claim-withdraw-prepare-private",
  "claim-rollback-public",
  "claim-rollback-private",
] as const;
type Scenario = (typeof claimCases)[number];
type Remote = ReturnType<typeof replica>;

// Defer change delivery, never loss. The SQL decision must stand on its own.
// Install before constructing the owner, which opens the real LISTEN session.
export function delayChange(cli: CatalogCli) {
  const store = cli.app.get(ProfileStore);
  const listen = store.watchCleanup.bind(store);
  const local = new EventTarget();
  let whole = false;
  let deferred = 0;
  let delaying = false;
  let lost = false;
  const spy = vi.spyOn(store, "watchCleanup").mockImplementation(() => {
    const sub = listen();
    sub.events.addEventListener("lost", () => {
      lost = true;
      local.dispatchEvent(new Event("lost"));
    });
    sub.events.addEventListener("change", () => {
      if (delaying) deferred++;
      else {
        local.dispatchEvent(new Event("change"));
        whole = true;
      }
    });
    return { ...sub, events: local };
  });
  return {
    whole: () => whole,
    pause: () => {
      delaying = true;
    },
    lost: () => lost,
    count: () => deferred,
    [Symbol.dispose]() {
      spy.mockRestore();
      if (deferred) local.dispatchEvent(new Event("change"));
    },
  };
}

export async function exerciseClaimWindow(
  scenario: Scenario,
  cli: CatalogCli,
  b: Remote,
  reservation: CleanupReservation,
  owner: MultipartOwner,
  notices: ReturnType<typeof delayChange>,
  terminal: () => Record<string, unknown> | undefined,
) {
  const policy = await b.store.current();
  if (policy?.state !== "enabled") throw Error("Missing enabled policy");
  const plugin = "object-store-s3";
  const revision = { plugin, version: policy.version, sha512: policy.sha512 };
  const rollback = scenario.startsWith("claim-rollback-");
  const withdraw = rollback || scenario.startsWith("claim-withdraw-");
  const actor = withdraw
    ? undefined
    : await accountsFor(cli.app.get(KernelDb).db).createLocal({
        login: "root",
        displayName: "Root",
        password: "Personal-test-123!",
        superAdmin: true,
      });
  const configs = cli.app.get(ExtensionDeploymentConfigService);
  const attempts = () =>
    b.db.selectFrom("extension_storage_cleanup_attempts").select(["spent", "epoch"]).execute();
  const pending = [{ spent: false, epoch: policy.epoch }];
  const held = gate(),
    resume = gate(),
    finishing = gate(),
    release = gate(),
    refresh = gate();
  const guard = (owner as unknown as { guard: { signal: AbortSignal; proof?: () => number } })
    .guard;
  const alignment =
    withdraw && !rollback ? withdrawalProof(owner, reservation, notices.lost) : undefined;
  const live = () =>
    alignment ? alignment.current() : !guard.signal.aborted && (guard.proof?.() ?? 0) > 0;
  if (!reservation.revalidate) throw Error("No revalidation callback");
  const revalidate = reservation.revalidate;
  let verified = false;
  using capture = vi
    .spyOn(
      reservation as { revalidate: NonNullable<CleanupReservation["revalidate"]> },
      "revalidate",
    )
    .mockImplementation(async (method) => {
      await revalidate(method);
      if (method === "DELETE") {
        verified = true;
        if (alignment) await alignment.holdDelete();
      }
    });
  const check = reservation.check.bind(reservation);
  let checks = 0;
  using reads = vi.spyOn(reservation, "check").mockImplementation(async () => {
    if (alignment) return alignment.read();
    if (++checks > 1) await refresh.promise;
    await check();
  });
  const finish = reservation.finish.bind(reservation);
  using close = vi.spyOn(reservation, "finish").mockImplementation(async () => {
    finishing.open();
    await release.promise;
    await finish();
  });

  // Only record the locked row consumed inside the real claim transaction.
  // Neither a rejected credential capture nor an aborted owner qualifies.
  const inClaim = new AsyncLocalStorage<boolean>();
  const service = cli.app.get(StorageCleanupPolicy);
  const observer = service as unknown as {
    requireAdmission(
      binding: unknown,
      row: Awaited<ReturnType<StorageCleanupPolicy["current"]>>,
      revoked: boolean,
      create: boolean,
    ): void;
  };
  const original = observer.requireAdmission.bind(service);
  const decisions: Array<{
    epoch: string | undefined;
    state: string | undefined;
    rejected: boolean;
  }> = [];
  let rejectedBy: unknown;
  using admission = vi
    .spyOn(observer, "requireAdmission")
    .mockImplementation((binding, row, revoked, create) => {
      if (!inClaim.getStore()) return original(binding, row, revoked, create);
      if (!service.txHost.current() || create) throw Error("Wrong admission boundary");
      const decision = { epoch: row?.epoch, state: row?.state, rejected: false };
      decisions.push(decision);
      try {
        original(binding, row, revoked, create);
      } catch (error) {
        rejectedBy = error;
        decision.rejected = true;
        throw error;
      }
    });
  const actual = reservation.claim.bind(reservation);
  let entered = false,
    liveAfter = false,
    sameRefusal = false;
  using claim = vi.spyOn(reservation, "claim").mockImplementation(async () => {
    held.open();
    await resume.promise;
    if (!live()) throw Error("Expired before SQL claim");
    entered = true;
    try {
      await inClaim.run(true, actual);
    } catch (error) {
      sameRefusal = error instanceof CleanupFenceError && rejectedBy === error;
      throw error;
    } finally {
      liveAfter = live();
    }
  });
  let preparation: Promise<void> | undefined;
  let clock: ReturnType<typeof heldClock> | undefined;
  try {
    await owner.create("text/plain");
    if (withdraw) {
      await b.grants.revoke(revision, null);
      await vi.waitFor(async () => expect((await b.store.current())?.state).toBe("whole"), {
        interval: 2,
      });
      await vi.waitFor(() => expect(notices.whole()).toBe(true), { interval: 2 });
    }
    const prior = await b.store.current();
    if (!prior || prior.epoch !== policy.epoch) throw Error("Stale cleanup epoch");
    expect(prior.state).toBe(withdraw ? "whole" : "enabled");
    notices.pause();
    const crossPeriod = scenario === "claim-withdraw-prepare-private";
    // Keep real clocks only while align(true) intentionally proves a superseded proof lapses.
    if (!crossPeriod) clock = heldClock();
    owner.cancel();
    if (alignment) {
      preparation = alignment.align(crossPeriod);
      await Promise.race([preparation, finishing.promise]);
      if (!alignment.current()) throw Error("Withdrawal preparation ended without proof");
      if (crossPeriod) clock = heldClock();
    }
    await Promise.race([held.promise, finishing.promise]);
    expect(capture.mock.calls).toEqual([["POST"], ["DELETE"]]);
    expect(verified).toBe(true);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(entered).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(await attempts()).toEqual(pending);
    if (alignment) expect(alignment.current()).toBe(true);
    if (withdraw) {
      const rollbackSignal = Error("Rollback withdrawal");
      const mutation = b.txHost.run(async () => {
        await lockRevocationGeneration(
          b.db,
          b.install,
          revision,
          policy.grant_generation,
          true,
          true,
        );
        const result = await b.store.withdraw(prior);
        expect(result).toEqual({ drain: "pending", epoch: String(BigInt(policy.epoch) + 1n) });
        if (rollback) throw rollbackSignal;
      });
      if (rollback) await expect(mutation).rejects.toBe(rollbackSignal);
      else await mutation;
    } else if (actor) {
      if (scenario.startsWith("claim-write-"))
        await configs.put(plugin, { publicEndpoint: "https://files.example.test" }, actor.id);
      else await configs.clear(plugin, actor.id);
    }
    const after = await b.store.current();
    const epoch = rollback ? prior.epoch : String(BigInt(prior.epoch) + 1n);
    const state = rollback ? "whole" : "disabled";
    expect(after).toMatchObject({
      state,
      epoch,
      cause: rollback ? "whole" : withdraw ? "withdrawal" : "credential",
    });
    expect(entered).toBe(false);
    expect(await attempts()).toEqual(pending);
    expect(live()).toBe(true);
    resume.open();
    await finishing.promise;
    expect(decisions).toEqual([{ state, epoch, rejected: !rollback }]);
    expect(sameRefusal).toBe(!rollback);
    expect(liveAfter).toBe(true);
    expect(await attempts()).toEqual([{ spent: rollback, epoch: prior.epoch }]);
    if (!rollback)
      await vi.waitFor(() => expect(notices.count()).toBeGreaterThan(0), { interval: 2 });
    expect(notices.lost()).toBe(false);
    release.open();
    await vi.waitFor(() => expect(terminal()?.releaseConfirmed).toBe(true), { interval: 2 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalled();
    expect(admission.mock.calls.length).toBeGreaterThan(0);
    expect(await attempts()).toEqual([]);
    return rollback;
  } finally {
    clock?.[Symbol.dispose]();
    alignment?.stop();
    resume.open();
    refresh.open();
    release.open();
    if (alignment) {
      // untilAborted can settle before the underlying work. Open every gate
      // first, then join the owner and actual calls before disposing spies.
      owner.cancel();
      await alignment.done;
      const calls = [capture, reads, claim, close].flatMap((spy) =>
        spy.mock.results.map((result) => (result.type === "return" ? result.value : undefined)),
      );
      await Promise.allSettled([preparation, ...calls]);
    }
    inClaim.disable();
  }
}
