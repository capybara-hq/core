import { expect, vi } from "vitest";
import type {
  DeploymentProfileLease,
  ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import { GrantEpoch, grantEpochReader } from "../../src/extensions/grant-epoch.js";
import { IsolatedInvocationGrants } from "../../src/extensions/isolated/authorization.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { storageDiagnostics } from "../../src/extensions/isolated/multipart-owner.js";
import {
  StorageBinding,
  storageInvocation,
} from "../../src/extensions/isolated/object-store-broker.js";
import { StorageClients } from "../../src/extensions/isolated/s3-transport.js";
import type { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import { heldClock } from "./multipart-config-pair.js";
import { fixture, gate, key, valid } from "./multipart-loopback.js";
import { type PrivateWindow, privateWindow } from "./multipart-private-window.js";

/** A second catalog commits the revocation. Only the replica's normal epoch reader
 * can cancel the call. Independently observe the primary LISTEN notification. */
export async function exerciseRevocation({
  url,
  storage,
  alias,
  store,
  profile,
  admission,
  revoke,
  checkGrant,
  attempts,
  drain,
  observation,
}: {
  observation?: PrivateWindow;
  url: string;
  storage: Parameters<StorageClients["acquire"]>[0] & { endpoint: string };
  alias: string | null;
  store: ProfileStore;
  profile: DeploymentProfileLease;
  admission: PersonalStorageAdmission;
  revoke: () => Promise<unknown>;
  checkGrant: () => Promise<boolean>;
  drain: () => Promise<string>;
  attempts: () => Promise<{ spent: boolean }[]>;
}) {
  const posted = gate(),
    deliver = gate(),
    deleted = gate(),
    ack = gate(),
    notice = gate(),
    part = gate();
  await using f = await fixture(
    valid,
    200,
    alias,
    75,
    204,
    false,
    async (method) => {
      if (method === "POST") {
        posted.open();
        await deliver.promise;
      }
      if (method === "DELETE") {
        deleted.open();
        await ack.promise;
      }
    },
    storage.endpoint,
  );
  const subscribe = store.watchCleanup.bind(store);
  const spy = vi.spyOn(store, "watchCleanup").mockImplementation(() => {
    const sub = subscribe();
    sub.events.addEventListener("change", notice.open, { once: true });
    return sub;
  });
  const reader = grantEpochReader({ url, readTimeoutMs: 1000, onError: () => {} });
  const epoch = new GrantEpoch({
    read: reader.read,
    maxAgeMs: 3000,
    onChange: () => {
      void grants.epochChanged();
    },
    onSettleDeadline: (previous) => grants.fenceStale(previous),
    onExpired: () => grants.fenceAll(),
  });
  const grants = new IsolatedInvocationGrants(epoch, 8);
  const scope = {
    mode: "deployment",
    role: "api",
    invocation: "call",
    revision: "rev",
    lane: "lane",
  } as const;
  const codec = new CodecInvocation<unknown, unknown>(scope, {
    now: () => performance.now(),
    parentDeadline: performance.now() + 60000,
    maxTimeoutMs: 60000,
    maxReferences: 1,
  });
  const revoked = vi.fn(),
    cancel = vi.fn();
  const log = { warn: vi.fn() };
  const client = new StorageClients(f.net, f.ctx.signal).acquire(storage, storage);
  const binding = new StorageBinding(
    { method: "put", key, contentType: "text/plain" },
    storage,
    client.transport,
    () => !client.stop.signal.aborted,
    { body: new ReadableStream({ cancel }) },
    { log },
    client.stop.signal,
    new CodecSinkBudget(),
    admission,
  );
  let blocker: "grant" | "policy" | undefined;
  let control: ReturnType<typeof privateWindow> | undefined;
  let invocation: Promise<unknown> | undefined;
  let draining: Promise<boolean> | undefined;
  // storageInvocation may reject before its internal run() exits. Observe
  // the original binding.close promise, without changing the returned value.
  const closed = gate();
  const close = binding.close.bind(binding);
  let closeFailed = false;
  const closeSpy = observation
    ? vi.spyOn(binding, "close").mockImplementation(() => {
        const result = close();
        void result.then(closed.open, () => {
          closeFailed = true;
          closed.open();
        });
        return result;
      })
    : undefined;
  let cleanupError: { cause: unknown } | undefined;
  function cleanup(action: () => void) {
    try {
      action();
    } catch (cause) {
      cleanupError ??= { cause };
    }
  }
  const terminal: unknown[] = [];
  const observe = (raw: unknown) => {
    const event = raw as Record<string, unknown>;
    if (event.action === "multipartCleanup" && event.phase === "terminal") terminal.push(event);
  };
  storageDiagnostics.subscribe(observe);
  try {
    const grant = await grants.issue(
      { plugin: "object-store-s3" },
      checkGrant,
      revoked,
      f.ctx.signal,
    );
    if (!grant) throw Error("Missing live grant");
    const off = binding.watchCancellation(grant.signal);
    try {
      const req = binding.request(codec, checkGrant);
      const enteredPart = vi.fn();
      const result = storageInvocation(binding, undefined, client.stop.signal, async () => {
        await binding.step(codec, scope, req.handle, "beginMultipart", codec.signal);
        enteredPart();
        part.open();
        await binding.step(codec, scope, req.handle, "uploadPart", codec.signal);
      }).catch((error: unknown) => error);
      invocation = result;
      await Promise.race([posted.promise, result]);
      expect(f.requests).toHaveLength(1);
      if (alias) {
        deliver.open();
        await Promise.race([part.promise, result]);
        expect(cancel).not.toHaveBeenCalled();
      }
      expect(await attempts()).toEqual([{ spent: false }]);
      if (observation) {
        const socket = f.requests[0]?.socket;
        if (!alias || !socket) throw Error("Missing private POST");
        control = privateWindow(
          observation,
          admission,
          () => !socket.destroyed && socket.readable && socket.writable,
        );
      }
      // This path must send the DELETE, so a slow turn on a busy host may not end its 100 ms
      // evidence. The observed windows need real time: they may let it lapse.
      using _clock = control ? undefined : heldClock();
      await revoke();
      await notice.promise;
      expect(await result).toMatchObject({ code: "refused" });
      expect(revoked).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(grant.signal.aborted).toBe(true);
      expect(binding.cancellation.aborted).toBe(true);
      expect(await checkGrant()).toBe(false);
      expect(enteredPart).toHaveBeenCalledTimes(alias ? 1 : 0);
      for (const action of ["uploadPart", "completeMultipart"] as const)
        await expect(
          binding.step(codec, scope, req.handle, action, codec.signal),
        ).rejects.toMatchObject({ code: "refused" });
      // With a known ID, cleanup may reach the held DELETE before the
      // caller resumes. With a pending Create the ID is still unavailable.
      if (!alias) expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
      expect(spy).toHaveBeenCalledOnce();
      expect(admission.owners?.size).toBe(1);
      deliver.open();
      const drained = profile.drainStorage(5000);
      draining = drained;
      await Promise.race([deleted.promise, drained]);
      if (control && f.requests.length === 1) {
        expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
        const local = await drained;
        expect(local).toBe(true);
        expect(admission.owners?.size).toBe(0);
        expect(await attempts()).toEqual([]);
        const epochDrain = await drain();
        expect(epochDrain).toBe("drained");
        blocker = await control.summary();
        expect(terminal).toEqual([
          expect.objectContaining({
            createDispatched: true,
            idBound: true,
            claimed: false,
            handedOff: false,
            acknowledged: false,
            httpStatus: 0,
            releaseConfirmed: true,
            reason: "route_refused",
            connectAttempts: 1,
          }),
        ]);
        expect(f.connections()).toBe(1);
        expect(f.requests.map((r) => [r.method, r.signed])).toEqual([["POST", true]]);
      } else {
        expect(f.requests.map((r) => r.method)).toEqual(["POST", "DELETE"]);
        expect(f.requests[0]?.socket).toBe(f.requests[1]?.socket);
        expect(await attempts()).toEqual([{ spent: true }]);
        expect(await drain()).toBe("pending");
        expect(terminal).toEqual([]);
        expect(admission.owners?.size).toBe(1);
        ack.open();
        expect(await drained).toBe(true);
        expect(admission.owners?.size).toBe(0);
        expect(await attempts()).toEqual([]);
        expect(await drain()).toBe("drained");
        expect(enteredPart).toHaveBeenCalledTimes(alias ? 1 : 0);
        expect(f.connections()).toBe(1);
        expect(f.requests.map(({ method, url, signed }) => [method, url, signed])).toEqual([
          ["POST", "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploads=", true],
          [
            "DELETE",
            "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploadId=opaque%2B%2F%3D%25%26%3F&x-id=AbortMultipartUpload",
            true,
          ],
        ]);
        expect(terminal).toEqual([
          expect.objectContaining({
            createDispatched: true,
            idBound: true,
            claimed: true,
            handedOff: true,
            acknowledged: true,
            httpStatus: 204,
            releaseConfirmed: true,
            reason: "abort_acknowledged",
            connectAttempts: 1,
          }),
        ]);
        expect(log.warn).not.toHaveBeenCalled();
        if (control) expect(await control.summary()).toBeUndefined();
      }
    } finally {
      try {
        if (observation) {
          // Never wait on a holder or a pending ACK before opening its gate.
          control?.unblock();
          ack.open();
          deliver.open();
          const registry = admission.owners as unknown as {
            active: Set<{ done: Promise<void> }>;
          };
          const owners = Array.from(registry.active, (owner) => owner.done);
          f.ctx.abort();
          const results = await Promise.allSettled([
            invocation,
            invocation && closed.promise,
            draining,
            ...owners,
          ]);
          if (closeFailed || results.some((item) => item.status === "rejected"))
            cleanupError ??= { cause: Error("Private invocation teardown failed") };
        }
      } catch (cause) {
        cleanupError ??= { cause };
      } finally {
        cleanup(off);
        cleanup(() => grant.release());
      }
    }
  } finally {
    try {
      if (control) await control.close();
    } catch (cause) {
      cleanupError ??= { cause };
    }
    cleanup(() => closeSpy?.mockRestore());
    cleanup(() => storageDiagnostics.unsubscribe(observe));
    cleanup(ack.open);
    cleanup(deliver.open);
    cleanup(() => f.ctx.abort());
    cleanup(() => codec.close());
    cleanup(() => epoch.stop());
    cleanup(() => spy.mockRestore());
    try {
      await reader.close();
    } catch (cause) {
      cleanupError ??= { cause };
    }
  }
  if (cleanupError) throw cleanupError.cause;
  if (blocker) throw Error(`DELETE renewal blocked by own capture on ${blocker}`);
}
