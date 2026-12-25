import { Client } from "pg";
import { expect, vi } from "vitest";
import type {
  DeploymentProfileLease,
  ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import {
  MultipartOwner,
  storageDiagnostics,
} from "../../src/extensions/isolated/multipart-owner.js";
import { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import type { PluginDeploymentConfigLock, PluginInstallLock } from "../../src/extensions/locks.js";
import type { PersonalStorageIdentity } from "../../src/extensions/personal-storage.js";
import { CleanupFenceError } from "../../src/extensions/storage-cleanup-policy.js";
import { heldClock, pairedCaptures } from "./multipart-config-pair.js";
import { replica } from "./multipart-delivery.js";
import { installWaiters } from "./multipart-install-wait.js";
import { fixture, gate, result } from "./multipart-loopback.js";

export const proofWindows = [
  "proof-normal-private",
  "proof-pair-private",
  "proof-pending-private",
  "proof-initial-private",
  "proof-late-private",
  "proof-denied-private",
  "proof-config-wait-private",
  "proof-dual-config-public",
  "proof-dual-config-private",
] as const;
type Mode = (typeof proofWindows)[number];

// A single statement must see the capture waiting on our config lock and,
// on the failing baseline, the same capture blocking the installation reader.
async function configWait(holder: Client) {
  const { rows } = await holder.query<{ waiting: number; blocked: boolean }>(`
    with keys(kind, k) as (values
      ('config', hashtext('capybara.plugin-deployment-config:object-store-s3')::bigint),
      ('install', hashtext('capybara.plugin-install:object-store-s3')::bigint)
    ), locks as materialized (
      select l.pid, l.mode, l.granted, keys.kind,
        case when not l.granted then pg_blocking_pids(l.pid) end as blockers
      from pg_locks l join keys on l.classid = ((k >> 32) & 4294967295)::oid
        and l.objid = (k & 4294967295)::oid and l.objsubid = 1
      where l.locktype = 'advisory'
        and l.database = (select oid from pg_database where datname = current_database())
    ), captures as (
      select w.pid from locks w join locks h on h.pid = pg_backend_pid()
        and h.kind = 'config' and h.granted and h.mode = 'ExclusiveLock'
      where w.kind = 'config' and not w.granted and w.mode = 'ExclusiveLock'
        and h.pid = any(w.blockers)
    )
    select count(*)::int as waiting, exists (
      select 1 from locks w join captures c on c.pid = any(w.blockers)
      join locks h on h.pid = c.pid and h.kind = 'install'
        and h.granted and h.mode = 'ExclusiveLock'
      where w.kind = 'install' and not w.granted and w.mode = 'ShareLock'
    ) as blocked from captures`);
  return rows[0];
}

// Only refresh() installs a new proof after cancel(). A completed PG query
// alone does not mean the guard accepted the result.
async function crossProofWindow(holder: Client, owner: MultipartOwner) {
  const { guard, bound } = owner as unknown as {
    bound: boolean;
    guard: {
      proof?: () => number;
      signal: AbortSignal;
      revision: number;
      verified: number;
      expired: boolean;
    };
  };
  expect(bound).toBe(true);
  expect(guard.signal.aborted).toBe(false);
  const version = guard.revision;
  expect(guard.verified).toBe(version);
  const first = guard.proof;
  if (!first || first() <= 0) throw Error("Missing valid initial proof");
  let blockedProof: (() => number) | undefined;
  let expired = false;
  const onAbort = () => {
    expired =
      !guard.expired &&
      blockedProof !== undefined &&
      guard.proof === blockedProof &&
      guard.verified === version &&
      guard.revision === version &&
      blockedProof() <= 0;
  };
  guard.signal.addEventListener("abort", onAbort, { once: true });
  let blocked = false;
  let observedAt: number | undefined;
  let previous = first;
  let accepted = false;
  try {
    await vi.waitFor(
      async () => {
        const sampled = guard.proof;
        const graph = await configWait(holder);
        if (guard.signal.aborted) return;
        if (graph?.waiting !== 1) throw Error("Waiting for the configuration edge");
        blocked ||= graph.blocked;
        const current = guard.proof;
        if (
          !current ||
          current !== sampled ||
          guard.revision !== version ||
          guard.verified !== version ||
          current() <= 0
        )
          throw Error("No continuous live proof for this sample");
        if (graph.blocked) blockedProof = current;
        if (observedAt === undefined) {
          observedAt = performance.now();
          previous = current;
        }
        if (current !== previous) accepted = true;
        expect(performance.now() - observedAt).toBeGreaterThan(100);
      },
      { interval: 2 },
    );
    return {
      waiting: observedAt !== undefined,
      blocked,
      expired,
      accepted,
      unchanged: guard.revision === version && guard.verified === version,
      live: !guard.signal.aborted && (guard.proof?.() ?? 0) > 0,
    };
  } finally {
    guard.signal.removeEventListener("abort", onAbort);
  }
}

export async function exerciseProofWindow(
  mode: Mode,
  url: string,
  profile: DeploymentProfileLease,
  store: ProfileStore,
  storage: ConstructorParameters<typeof MultipartOwner>[4] & { endpoint: string },
  pin: PersonalStorageIdentity,
  install: PluginInstallLock,
  configLock: PluginDeploymentConfigLock,
) {
  await using b = replica(url);
  const policy = await b.store.current();
  if (!policy || (mode.endsWith("private") ? !policy.alias : policy.alias !== null))
    throw Error("Unexpected storage scope");
  using dual = mode.startsWith("proof-dual-config-") ? pairedCaptures(configLock) : undefined;
  const revision = { plugin: "object-store-s3", version: policy.version, sha512: policy.sha512 };
  const admission = profile.bindStorage(pin, policy.grant_generation, "api", {
    serving: () => true,
    checkGrant: async () => (await b.grants.live(revision))?.generation === policy.grant_generation,
  });
  const owners = admission.owners;
  if (!owners) throw Error("Expected cleanup owners");
  const initial = mode === "proof-initial-private",
    pair = mode === "proof-pair-private",
    single = mode === "proof-pending-private";
  const lock = initial || pair || single;
  using waiters = lock ? installWaiters(install) : undefined;
  const contention = mode === "proof-config-wait-private";
  const posted = gate(),
    deliver = gate(),
    allowCapture = gate(),
    releaseReply = gate();
  const labels = ["known", "pending"] as const;
  const key = (label: string) => `deployment/prefix/${label}`;
  let posts = 0,
    notified = false;
  await using tls = await fixture(
    (path) => {
      const label = path.includes("/known?") ? "known" : "pending";
      return result(
        `<Bucket>test-bucket</Bucket><Key>${key(label)}</Key><UploadId>${label}-id</UploadId>`,
      );
    },
    200,
    policy.alias,
    75,
    204,
    false,
    async (method) => {
      if (method === "POST" && ++posts === 2) {
        posted.open();
        await deliver.promise;
      }
    },
    storage.endpoint,
  );
  const holder = new Client({ connectionString: url });
  await holder.connect();
  const watch = store.watchCleanup.bind(store);
  const subscription = vi.spyOn(store, "watchCleanup").mockImplementation(() => {
    const sub = watch();
    sub.events.addEventListener(
      "change",
      () => {
        notified = true;
      },
      { once: true },
    );
    return sub;
  });
  const terminals = new Map<number, Record<string, unknown>>();
  const observe = (raw: unknown) => {
    const event = raw as Record<string, unknown>;
    if (
      event.action === "multipartCleanup" &&
      event.phase === "terminal" &&
      typeof event.uploadSeq === "number"
    )
      terminals.set(event.uploadSeq, event);
  };
  storageDiagnostics.subscribe(observe);
  const waits: Promise<unknown>[] = [];
  let cancelling = false;
  let origin = 0;
  const stamp = () => Math.round(performance.now() - origin);
  const instrument = async (label: (typeof labels)[number]) => {
    const reservation = await PersonalStorageAdmission.reserve(
      admission,
      storage,
      tls.ctx.signal,
      60000,
    );
    let capturing = false;
    type Recheck = (method?: "POST" | "DELETE") => Promise<void>;
    const capture: Recheck | undefined = reservation.revalidate;
    if (!capture) throw Error("Missing credential validation");
    const check = reservation.check.bind(reservation);
    let reads = 0;
    const record = {
      capture: "none",
      atFinish: undefined as { credentialOk: boolean; refreshOk: boolean } | undefined,
      late: false,
      readAt: [] as number[],
      returnedAt: [] as number[],
      captureAt: -1,
      resultAt: -1,
    };
    const track = <T>(p: Promise<T>) => {
      waits.push(p.catch(() => {}));
      return p;
    };
    vi.spyOn(reservation, "check").mockImplementation(() =>
      track(
        (async () => {
          const n = ++reads;
          record.readAt.push(stamp());
          if (waiters) await waiters.run(label, "reader", check);
          else await check();
          record.returnedAt.push(stamp());

          if (mode === "proof-late-private" && label === "pending" && n > 1) {
            record.late = true;
            await releaseReply.promise;
          }
        })(),
      ),
    );
    const finish = reservation.finish.bind(reservation);
    vi.spyOn(reservation, "finish").mockImplementation(() => {
      // Freeze the first settlement boundary before any release I/O.
      record.atFinish ??= {
        credentialOk: record.capture === "ok",
        refreshOk: record.returnedAt.length > 1,
      };
      return finish();
    });
    const claim = vi.spyOn(reservation, "claim");
    vi.spyOn(reservation as { revalidate: Recheck }, "revalidate").mockImplementation((method) =>
      track(
        (async () => {
          if (!cancelling) return capture(method);
          capturing = true;
          if (pair || dual || label === "pending") await allowCapture.promise;
          record.captureAt = stamp();
          try {
            if (dual) {
              if (method !== "DELETE") throw Error("Unexpected capture method");
              await dual.run(label, () => capture(method));
            } else if (waiters) await waiters.run(label, "capture", () => capture(method));
            else await capture(method);
            record.capture = "ok";
          } catch (error) {
            record.capture = error instanceof CleanupFenceError ? "denied" : "error";
            throw error;
          } finally {
            record.resultAt = stamp();
          }
          // Keep both successful results outside the guard until the existing
          // proof expires. No query or transaction is held by this gate.
          if (mode === "proof-late-private" && label === "pending") await releaseReply.promise;
        })(),
      ),
    );
    const owner = new MultipartOwner(
      owners,
      reservation,
      60000,
      tls.net,
      storage,
      key(label),
      { live: () => !cancelling, stop: () => owner.cancel() },
      undefined,
    );
    return {
      owner,
      capturing: () => capturing,
      claim,
      record,
      terminal: () => terminals.get(owner.uploadSeq),
    };
  };
  try {
    const known = await instrument("known");
    await known.owner.create("text/plain");
    const pending = await instrument("pending");
    const response = pending.owner.create("text/plain").then(
      () => true,
      () => false,
    );
    await Promise.race([posted.promise, response]);
    expect(tls.requests).toHaveLength(2);
    await b.grants.revoke(revision, null);
    await vi.waitFor(() => expect(notified).toBe(true), { interval: 2 });
    const whole = await b.store.current();
    if (whole?.state !== "whole" || whole.epoch !== policy.epoch)
      throw Error("Expected whole revoke");
    const hold = async () => {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtext($1))", [
        lock
          ? "capybara.plugin-install:object-store-s3"
          : "capybara.plugin-deployment-config:object-store-s3",
      ]);
      if (pair || single) {
        const row = await holder.query(
          "select 1 from capybara.extension_installs where name = 'object-store-s3' for update",
        );
        expect(row.rowCount).toBe(1);
      }
    };
    if (initial) await hold();
    // The real grant propagation is tested separately. Cancel both owners on
    // the same turn after observing the primary commit to isolate the proof path.
    origin = performance.now();
    // The paired wait proves lock independence, not that this host keeps up with 100 ms.
    using _clock = dual ? heldClock() : undefined;
    cancelling = true;
    known.owner.cancel();
    pending.owner.cancel();
    if (initial) waiters?.freezeInitial(known.owner, pending.owner);
    deliver.open();
    if (!initial) {
      await vi.waitFor(
        () => {
          expect(known.record.returnedAt.length).toBeGreaterThan(0);
          expect(pending.record.returnedAt.length).toBeGreaterThan(0);
          expect(pending.capturing()).toBe(true);
          if (pair || dual) expect(known.capturing()).toBe(true);
        },
        { interval: 2 },
      );
      if (!dual && !pair && mode !== "proof-normal-private")
        await vi.waitFor(() => expect(known.terminal()?.acknowledged).toBe(true), { interval: 2 });
      if (pair || single || contention || dual) await hold();
      if (mode === "proof-denied-private") {
        await b.txHost.run(() => b.store.withdraw(whole));
        expect((await b.store.current())?.state).toBe("disabled");
      }
      if (dual) {
        allowCapture.open();
        await dual.observe(holder, known.owner, pending.owner);
        for (const item of [known, pending]) {
          expect(item.record.capture).toBe("none");
          expect(item.claim).not.toHaveBeenCalled();
          expect(item.terminal()).toBeUndefined();
        }
        expect(tls.requests).toHaveLength(2);
        await holder.query("rollback");
      } else if (contention) {
        // Only the configuration mutex is held. Neither policy nor secrets change.
        const crossing = crossProofWindow(holder, pending.owner);
        allowCapture.open();
        const snapshot = await crossing;
        expect(pending.record.capture).toBe("none");
        expect(pending.claim).not.toHaveBeenCalled();
        if (snapshot.expired) {
          // Freeze the losing side before rollback can unblock either waiter.
          await vi.waitFor(() => expect(terminals.size).toBe(2), { interval: 2 });
          expect(pending.record.readAt.length).toBe(pending.record.returnedAt.length + 1);
          expect(pending.record.atFinish?.credentialOk).toBe(false);
        }
        await holder.query("rollback");
        await vi.waitFor(() => expect(terminals.size).toBe(2), { interval: 2 });
        await Promise.all(waits);
        expect(await b.store.current()).toMatchObject({
          state: "whole",
          epoch: policy.epoch,
          credential_generation: policy.credential_generation,
        });
        expect(await b.store.drain(policy.epoch)).toBe("drained");
        if (snapshot.expired) {
          expect(snapshot).toMatchObject({ waiting: true, blocked: true, unchanged: true });
          expect(known.terminal()).toMatchObject({ acknowledged: true, releaseConfirmed: true });
          expect(pending.terminal()).toMatchObject({
            reason: "route_refused",
            idBound: true,
            claimed: false,
            handedOff: false,
            releaseConfirmed: true,
          });
          expect(pending.claim).not.toHaveBeenCalled();
          expect(tls.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
          expect(
            tls.requests.some((r) => r.method === "DELETE" && r.socket === tls.requests[1]?.socket),
          ).toBe(false);
          throw Error("Config capture blocked install refresh until proof expiry");
        }
        expect(snapshot).toEqual({
          waiting: true,
          blocked: false,
          expired: false,
          accepted: true,
          unchanged: true,
          live: true,
        });
        expect(pending.record.atFinish).toEqual({ credentialOk: true, refreshOk: true });
      } else allowCapture.open();
    }
    if (waiters) {
      await waiters.witness(
        holder,
        single
          ? [["pending", pending.owner]]
          : [
              ["known", known.owner],
              ["pending", pending.owner],
            ],
      );
    }
    await vi.waitFor(() => expect(terminals.size).toBe(2), { interval: 2 });
    if (waiters) expect(waiters.expired(single ? 1 : 2)).toBe(true);
    if (initial) {
      expect(known.capturing()).toBe(true);
      expect(pending.capturing()).toBe(false);
    }
    if (lock) {
      expect(known.record.capture).toBe(single ? "ok" : "none");
      expect(pending.record.capture).toBe("none");
      for (const item of single ? [pending] : [known, pending]) {
        expect(item.record.readAt.length).toBe(item.record.returnedAt.length + 1);
        if (initial) {
          expect(item.record.readAt).toHaveLength(1);
          expect(item.record.returnedAt).toHaveLength(0);
        }
      }
    }
    if (mode === "proof-late-private") {
      expect(pending.record.atFinish).toEqual({ credentialOk: true, refreshOk: true });
    }
    releaseReply.open();
    if (lock) await holder.query("rollback");
    await Promise.all(waits);
    expect(await response).toBe(!initial);
    const both = [known, pending];
    const evidence = JSON.stringify(
      both.map((x) => ({
        ...x.record,
        claimCalls: x.claim.mock.calls.length,
        reason: x.terminal()?.reason,
        elapsed: x.terminal()?.elapsedMs,
      })),
    );
    for (const [i, x] of both.entries()) {
      if (dual) expect(x.record.atFinish).toEqual({ credentialOk: true, refreshOk: true });
      const sent =
        !!dual || contention || mode === "proof-normal-private" || (!initial && !pair && i === 0);
      expect(x.record.capture, evidence).toBe(
        initial && i === 1 ? "none" : mode === "proof-denied-private" && i === 1 ? "denied" : "ok",
      );
      expect(x.record.late).toBe(mode === "proof-late-private" && i === 1);
      // Independent withdrawal can invalidate the subscription before the
      // credential query finishes. In either order it must deny the query.
      if (mode === "proof-denied-private" && i === 1)
        expect(["connection_lost", "route_refused"]).toContain(x.terminal()?.reason);
      else
        expect(x.terminal()?.reason).toBe(
          sent ? "abort_acknowledged" : initial && i === 1 ? "id_unavailable" : "route_refused",
        );
      expect(x.terminal(), evidence).toMatchObject({
        claimed: sent,
        handedOff: sent,
        acknowledged: sent,
        httpStatus: sent ? 204 : 0,
        releaseConfirmed: true,
        idBound: !initial || i === 0,
      });
      expect(x.claim).toHaveBeenCalledTimes(sent ? 1 : 0);
      const calls = tls.requests.filter(
        (r) => r.socket === tls.requests[i]?.socket && r.method === "DELETE",
      );
      expect(calls).toHaveLength(sent ? 1 : 0);
      const label = labels[i];
      if (sent && label)
        expect(calls[0]).toMatchObject({
          signed: true,
          url: `/test-bucket/${key(label)}?uploadId=${label}-id&x-id=AbortMultipartUpload`,
        });
    }
    if (dual) {
      expect(tls.requests).toHaveLength(4);
      expect(tls.requests[0]?.socket !== tls.requests[1]?.socket).toBe(true);
      expect(await b.store.current()).toMatchObject({
        state: "whole",
        epoch: policy.epoch,
        credential_generation: policy.credential_generation,
      });
    }
    expect(tls.connections()).toBe(2);
    expect(owners.size).toBe(0);
    expect(await b.store.drain(policy.epoch)).toBe("drained");
  } finally {
    deliver.open();
    allowCapture.open();
    releaseReply.open();
    try {
      try {
        await holder.end();
      } finally {
        try {
          await owners.drain(0);
        } finally {
          await Promise.all(waits);
        }
      }
    } finally {
      try {
        subscription.mockRestore();
      } finally {
        storageDiagnostics.unsubscribe(observe);
      }
    }
  }
}
