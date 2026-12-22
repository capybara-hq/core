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
import type { PersonalStorageIdentity } from "../../src/extensions/personal-storage.js";
import { CleanupFenceError } from "../../src/extensions/storage-cleanup-policy.js";
import { replica } from "./multipart-delivery.js";
import { fixture, gate, result } from "./multipart-loopback.js";

export const proofWindows = [
  "proof-normal-private",
  "proof-pair-private",
  "proof-pending-private",
  "proof-initial-private",
  "proof-late-private",
  "proof-denied-private",
] as const;
type Mode = (typeof proofWindows)[number];

// Inspect the wait graph on a third session. No backend IDs or query text
// leave the test. ShareLock is the periodic check, ExclusiveLock the capture.
async function blockers(holder: Client, initial: boolean) {
  const { rows } = await holder.query<{ readers: number; writers: number }>(
    `
 with direct as (select pid from pg_locks
 where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))
 and objid=hashtext(case when $1::boolean then 'capybara.plugin-install:object-store-s3'
 else 'capybara.plugin-deployment-config:object-store-s3' end)::oid)
 select count(*) filter(where mode='ShareLock')::int as readers,
 count(*) filter(where mode='ExclusiveLock')::int as writers
 from pg_locks w where locktype='advisory' and not granted
 and (w.objid=hashtext('capybara.plugin-install:object-store-s3')::oid or w.pid in(select pid from direct))
 and (w.pid in(select pid from direct) or
 (not $1::boolean and exists(select 1 from direct d where d.pid=any(pg_blocking_pids(w.pid)))))`,
    [initial],
  );
  return rows[0];
}

export async function exerciseProofWindow(
  mode: Mode,
  url: string,
  profile: DeploymentProfileLease,
  store: ProfileStore,
  storage: ConstructorParameters<typeof MultipartOwner>[4] & { endpoint: string },
  pin: PersonalStorageIdentity,
) {
  await using b = replica(url);
  const policy = await b.store.current();
  if (!policy?.alias) throw Error("Expected private storage");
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
    const capture = reservation.revalidate;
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
          await check();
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
    vi.spyOn(reservation as { revalidate: () => Promise<void> }, "revalidate").mockImplementation(
      () =>
        track(
          (async () => {
            if (!cancelling) return capture();
            capturing = true;
            if (pair || label === "pending") await allowCapture.promise;
            record.captureAt = stamp();
            try {
              await capture();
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
        initial
          ? "capybara.plugin-install:object-store-s3"
          : "capybara.plugin-deployment-config:object-store-s3",
      ]);
    };
    if (initial || pair) await hold();
    // The real grant propagation is tested separately. Cancel both owners on
    // the same turn after observing the primary commit to isolate the proof path.
    origin = performance.now();
    cancelling = true;
    known.owner.cancel();
    pending.owner.cancel();
    deliver.open();
    if (!initial) {
      await vi.waitFor(
        () => {
          expect(known.record.returnedAt.length).toBeGreaterThan(0);
          expect(pending.record.returnedAt.length).toBeGreaterThan(0);
          expect(pending.capturing()).toBe(true);
        },
        { interval: 2 },
      );
      if (!pair && mode !== "proof-normal-private")
        await vi.waitFor(() => expect(known.terminal()?.acknowledged).toBe(true), { interval: 2 });
      if (single) await hold();
      if (mode === "proof-denied-private") {
        await b.txHost.run(() => b.store.withdraw(whole));
        expect((await b.store.current())?.state).toBe("disabled");
      }
      allowCapture.open();
    }
    if (lock)
      await vi.waitFor(
        async () => {
          const graph = await blockers(holder, initial);
          expect(graph?.readers).toBe(single ? 1 : 2);
          if (!initial) expect(graph?.writers).toBe(single ? 1 : 2);
        },
        { interval: 2 },
      );
    await vi.waitFor(() => expect(terminals.size).toBe(2), { interval: 2 });
    if (lock) {
      expect(known.record.capture).toBe(single ? "ok" : "none");
      expect(pending.record.capture).toBe("none");
      for (const item of single ? [pending] : [known, pending]) {
        expect(item.record.readAt.length).toBe(item.record.returnedAt.length + 1);
        if (initial) expect(item.record.returnedAt).toHaveLength(0);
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
      const sent = mode === "proof-normal-private" || (!initial && !pair && i === 0);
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
