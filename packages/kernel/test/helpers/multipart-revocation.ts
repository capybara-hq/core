import { expect, vi } from "vitest";
import type {
  DeploymentProfileLease,
  ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import { GrantEpoch, grantEpochReader } from "../../src/extensions/grant-epoch.js";
import { IsolatedInvocationGrants } from "../../src/extensions/isolated/authorization.js";
import { CodecInvocation, CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import {
  StorageBinding,
  storageInvocation,
} from "../../src/extensions/isolated/object-store-broker.js";
import { StorageClients } from "../../src/extensions/isolated/s3-transport.js";
import type { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import { fixture, gate, key, valid } from "./multipart-loopback.js";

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
}: {
  url: string;
  storage: Parameters<StorageClients["acquire"]>[0] & { endpoint: string };
  alias: string | null;
  store: ProfileStore;
  profile: DeploymentProfileLease;
  admission: PersonalStorageAdmission;
  revoke: () => Promise<unknown>;
  checkGrant: () => Promise<boolean>;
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
      const result = storageInvocation(binding, undefined, client.stop.signal, async () => {
        await binding.step(codec, scope, req.handle, "beginMultipart", codec.signal);
        part.open();
        await binding.step(codec, scope, req.handle, "uploadPart", codec.signal);
      }).catch((error: unknown) => error);
      await Promise.race([posted.promise, result]);
      expect(f.requests).toHaveLength(1);
      if (alias) {
        deliver.open();
        await Promise.race([part.promise, result]);
        expect(cancel).not.toHaveBeenCalled();
      }
      expect(await attempts()).toEqual([{ spent: false }]);
      await revoke();
      await notice.promise;
      expect(await result).toMatchObject({ code: "refused" });
      expect(revoked).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(spy).toHaveBeenCalledOnce();
      expect(admission.owners?.size).toBe(1);
      deliver.open();
      const drained = profile.drainStorage(5000);
      await Promise.race([deleted.promise, drained]);
      expect(f.requests.map((r) => r.method)).toEqual(["POST", "DELETE"]);
      expect(f.requests[0]?.socket).toBe(f.requests[1]?.socket);
      expect(await attempts()).toEqual([{ spent: true }]);
      expect(admission.owners?.size).toBe(1);
      ack.open();
      expect(await drained).toBe(true);
      expect(admission.owners?.size).toBe(0);
      expect(await attempts()).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      off();
      grant.release();
    }
  } finally {
    ack.open();
    deliver.open();
    f.ctx.abort();
    codec.close();
    epoch.stop();
    spy.mockRestore();
    await reader.close();
  }
}
