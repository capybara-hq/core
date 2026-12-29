import { sql } from "kysely";
import { expect, vi } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import {
  MultipartOwner,
  storageDiagnostics,
} from "../../src/extensions/isolated/multipart-owner.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { lockRevocationGeneration } from "../../src/extensions/permissions.service.js";
import {
  ExtensionRevisionGrants,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import {
  CleanupFenceError,
  StorageCleanupPolicy,
} from "../../src/extensions/storage-cleanup-policy.js";
import { listenForStorageFences } from "../../src/extensions/storage-cleanup-watch.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "./database.js";
import { heldClock } from "./multipart-config-pair.js";
import { config, fixture, gate, key, valid } from "./multipart-loopback.js";
import { runConfig } from "./runs.js";

export function replica(url: string) {
  const pool = createDb(url, 4);
  const log = createLogger("error");
  const { db, txHost, xactLock } = databaseHandles(pool, log);
  const install = new PluginInstallLock(xactLock, txHost);
  const store = new StorageCleanupPolicy(db, txHost, install);
  const grants = new ExtensionRevisionGrants(db, txHost, NO_OUTBOX);
  return { pool, db, txHost, install, store, grants, [Symbol.asyncDispose]: () => pool.destroy() };
}

type Admission = Parameters<StorageCleanupPolicy["reserve"]>[0];
export const windows = [
  "before claim",
  "observed",
  "delayed",
  "during DELETE",
  "primary stall",
] as const;
export async function delivery(
  window: (typeof windows)[number],
  url: string,
  a: StorageCleanupPolicy,
  p: Admission,
  revision: RevisionIdentity,
) {
  await using b = replica(url);
  const incoming = gate(),
    ack = gate(),
    held = gate(),
    resume = gate(),
    refresh = gate(),
    finishing = gate(),
    release = gate(),
    wholeNotice = gate(),
    withdrawNotice = gate();
  await using tls = await fixture(valid, 200, p.alias, 75, 204, false, async (method) => {
    if (method === "DELETE") {
      incoming.open();
      await ack.promise;
    }
  });
  const settings = new KernelConfigService(
    { config: runConfig({ pg: url, redis: "redis://127.0.0.1:6379" }) },
    createLogger("error"),
  );
  const primary = listenForStorageFences(settings);
  const local = new EventTarget();
  const forwarded = vi.fn(() => local.dispatchEvent(new Event("change")));
  const delayed = window === "delayed" || window === "before claim";
  let notices = 0;
  primary.events.addEventListener("change", () => {
    notices++;
    if (notices === 1) {
      forwarded();
      wholeNotice.open();
    } else {
      if (!delayed) forwarded();
      withdrawNotice.open();
    }
  });
  primary.events.addEventListener("lost", () => local.dispatchEvent(new Event("lost")));
  const owners = new CleanupOwners(
    tls.stop.signal,
    () => {},
    () => 1,
    () => ({ ...primary, events: local }),
  );
  const reservation = await a.reserve(p, 60000);
  const attempt = () =>
    b.db.selectFrom("extension_storage_cleanup_attempts").select(["spent", "epoch"]).execute();
  const originalFinish = reservation.finish.bind(reservation);
  const finish = vi.spyOn(reservation, "finish").mockImplementation(async () => {
    finishing.open();
    await release.promise;
    await originalFinish();
  });
  // Hold any periodic refresh after the initial proof so it cannot win the
  // race with the actual SQL claim or the synchronous pre-write fence.
  const check = reservation.check.bind(reservation);
  let reads = 0;
  if (window === "observed" || delayed) {
    vi.spyOn(reservation, "check").mockImplementation(async () => {
      if (++reads > 1) await refresh.promise;
      await check();
    });
  }
  const originalClaim = reservation.claim.bind(reservation);
  const claim = vi.spyOn(reservation, "claim").mockImplementation(async () => {
    if (window === "before claim") {
      held.open();
      await resume.promise;
    }
    await originalClaim();
  });
  // The first ready call ends before(). The second is the synchronous
  // submit fence after the socket check, while refresh is still gated.
  const ready = CleanupGuard.prototype.ready;
  const submissions: { live: boolean; rejected: boolean }[] = [];
  const submit = vi.spyOn(CleanupGuard.prototype, "ready").mockImplementation(function (
    this: CleanupGuard,
    method,
  ) {
    if (method !== "DELETE") return ready.call(this, method);
    try {
      ready.call(this, method);
      submissions.push({ live: !this.signal.aborted, rejected: false });
    } catch (error) {
      if (error instanceof CleanupFenceError)
        submissions.push({ live: !this.signal.aborted, rejected: true });
      throw error;
    }
  });
  const before = CleanupGuard.prototype.before;
  const gateSend = vi.spyOn(CleanupGuard.prototype, "before").mockImplementation(async function (
    this: CleanupGuard,
    method,
    check,
  ) {
    await before.call(this, method, check);
    if (method === "DELETE" && (window === "observed" || window === "delayed")) {
      held.open();
      await resume.promise;
    }
  });
  const log = { warn: vi.fn() };
  const terminal: Record<string, unknown>[] = [];
  const observe = (raw: unknown) => {
    const event = raw as Record<string, unknown>;
    if (event.phase === "terminal") terminal.push(event);
  };
  storageDiagnostics.subscribe(observe);
  const owner = new MultipartOwner(
    owners,
    reservation,
    60000,
    tls.net,
    config,
    key,
    { live: () => true, stop: () => owner.cancel() },
    log,
  );
  let transaction: Promise<void> | undefined;
  let pid = 0;
  try {
    await owner.create("text/plain");
    await b.grants.revoke(revision, null);
    await wholeNotice.promise;
    const whole = await b.store.current();
    if (whole?.state !== "whole") throw Error("Whole revocation not committed");
    expect(whole.epoch).toBe(p.epoch);
    const stalled = window === "primary stall";
    if (stalled) {
      transaction = b.txHost.run(async () => {
        pid =
          (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(b.db.db)).rows[0]?.pid ??
          0;
        await sql`select singleton from capybara.extension_storage_cleanup_policy for update`.execute(
          b.db.db,
        );
        held.open();
        await resume.promise;
      });
      await Promise.race([transaction, held.promise]);
    }
    using _clock = stalled ? undefined : heldClock();
    owner.cancel();
    const wire = window === "delayed" || window === "during DELETE";
    // A stalled claim still commits once the lock is free. It is burned, never sent.
    const spent = window !== "before claim";
    if (stalled) {
      await vi.waitFor(
        async () => {
          const { rows } =
            // The claim's 100 ms window opens before this query starts, so it has
            // closed once PostgreSQL reports the query blocked for that long.
            await sql`select pid from pg_stat_activity where datname=current_database() and ${pid}=any(pg_blocking_pids(pid)) and clock_timestamp()-query_start>interval '100 milliseconds'`.execute(
              b.pool,
            );
          expect(rows).toHaveLength(1);
        },
        { interval: 2 },
      );
      expect(claim).toHaveBeenCalledOnce();
      expect(await attempt()).toEqual([{ epoch: p.epoch, spent: false }]);
      resume.open();
      await transaction;
      await claim.mock.results[0]?.value;
      await finishing.promise;
    } else {
      await Promise.race([
        window === "during DELETE" ? incoming.promise : held.promise,
        finishing.promise,
      ]);
      expect(finish).not.toHaveBeenCalled();
      expect(await attempt()).toEqual([{ epoch: p.epoch, spent }]);
      const result = await b.txHost.run(async () => {
        await lockRevocationGeneration(b.db, b.install, revision, p.grant_generation, true, true);
        return b.store.withdraw(whole);
      });
      expect(result).toEqual({ drain: "pending", epoch: String(BigInt(p.epoch) + 1n) });
      await withdrawNotice.promise;
      expect(forwarded).toHaveBeenCalledTimes(delayed ? 1 : 2);
      if (window === "observed" || window === "delayed")
        expect(submissions).toEqual([{ live: true, rejected: false }]);
      resume.open();
      if (window === "before claim")
        await expect(claim.mock.results[0]?.value).rejects.toThrow(CleanupFenceError);
      if (window === "delayed") {
        await Promise.race([incoming.promise, finishing.promise]);
        expect(tls.requests).toHaveLength(2);
        forwarded();
        refresh.open();
      }
      await finishing.promise;
      refresh.open();
    }
    expect(await attempt()).toEqual([{ epoch: p.epoch, spent }]);
    expect(await b.store.drain(p.epoch)).toBe("pending");
    if (window === "observed" || window === "delayed")
      expect(submissions).toEqual([
        { live: true, rejected: false },
        { live: true, rejected: window === "observed" },
      ]);
    expect(owners.size).toBe(1);
    expect(terminal).toEqual([]);
    release.open();
    expect(await owners.drain(1000)).toBe(true);
    expect(await b.store.drain(p.epoch)).toBe("drained");
    expect(await attempt()).toEqual([]);
    expect(notices).toBe(stalled ? 1 : 2);
    expect(owners.size).toBe(0);
    expect(finish).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalledOnce();
    expect(tls.connections()).toBe(1);
    expect(tls.requests.map((r) => r.method)).toEqual(wire ? ["POST", "DELETE"] : ["POST"]);
    if (wire) expect(tls.requests[0]?.socket).toBe(tls.requests[1]?.socket);
    expect(terminal).toEqual([
      expect.objectContaining({
        action: "multipartCleanup",
        uploadSeq: owner.uploadSeq,
        createDispatched: true,
        idBound: true,
        connectAttempts: 1,
        // The stalled claim normally returns to a live guard, which refuses its closed window.
        // On a busy host the rolling proof can lapse first. Neither path hands off a DELETE.
        claimed: stalled ? expect.any(Boolean) : spent,
        handedOff: wire,
        acknowledged: false,
        httpStatus: 0,
        releaseConfirmed: true,
        // A failed submit destroys the assigned request socket. A lapsed proof can
        // instead settle a stalled claim before the exchange reports that loss.
        reason: wire
          ? "abort_unconfirmed"
          : stalled
            ? expect.stringMatching(/^(connection_lost|route_refused)$/)
            : "connection_lost",
      }),
    ]);
    expect(terminal[0]?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(terminal[0]?.elapsedMs).toBeLessThanOrEqual(5000);
    expect(log.warn).toHaveBeenCalledOnce();
  } finally {
    refresh.open();
    ack.open();
    resume.open();
    release.open();
    await transaction;
    await owners.drain(0);
    await primary.close();
    submit.mockRestore();
    gateSend.mockRestore();
    storageDiagnostics.unsubscribe(observe);
  }
}
