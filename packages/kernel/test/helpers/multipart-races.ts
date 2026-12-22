import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import type { CatalogCli } from "../../src/catalog/cli.js";
import type { BootstrapRevisionInput } from "../../src/extensions/bootstrap-review.js";
import { DeploymentProfileLease, ProfileStore } from "../../src/extensions/deployment-profile.js";
import { profileKey } from "../../src/extensions/personal-storage.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { StorageCleanupConsent } from "../../src/extensions/storage-cleanup-consent.js";
import { StorageCleanupPolicy } from "../../src/extensions/storage-cleanup-policy.js";
import { cleanupInventory } from "../../src/extensions/storage-cleanup-withdrawal.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { accountsFor } from "./identity.js";
import { gate } from "./multipart-loopback.js";

// The first transaction has finished its writes but cannot commit until the
// other backend has actually queued on its lock. No timing-based ordering.
async function contend(
  first: CatalogCli,
  change: () => Promise<unknown>,
  second: () => Promise<unknown>,
  lock = "object-store-s3",
  renew = false,
) {
  const db = first.app.get(KernelDb);
  const ready = gate(),
    commit = gate();
  let pid = 0;
  const holding = first.permissions.txHost.run(async () => {
    pid =
      (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(db.db)).rows[0]?.pid ?? 0;
    await change();
    ready.open();
    await commit.promise;
  });
  await Promise.race([holding, ready.promise]);
  const waiting = second().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await vi.waitFor(async () => {
      const { rows } = await sql`select pid from pg_locks where locktype='advisory' and not granted
          and objid=hashtext(${`capybara.plugin-install:${lock}`}::text)::oid and ${pid}=any(pg_blocking_pids(pid))`.execute(
        db.db,
      );
      expect(rows).toHaveLength(1);
      if (renew) {
        const blocked = await sql`select pid from pg_stat_activity where datname=current_database()
        and query like '%extension_profile %for share%' and ${pid}=any(pg_blocking_pids(pid))`.execute(
          db.db,
        );
        expect(blocked.rows).toHaveLength(1);
      }
    });
  } finally {
    commit.open();
    await holding;
    await waiting;
  }
  return waiting;
}

export async function raceReopen(
  a: CatalogCli,
  b: CatalogCli,
  inputs: readonly BootstrapRevisionInput[],
) {
  const db = a.app.get(KernelDb);
  const policy = a.app.get(StorageCleanupPolicy);
  const p = await policy.current();
  if (p?.state !== "whole") throw Error("Expected historical storage grant");
  const name = "object-store-s3";
  const actor = await accountsFor(db.db).createLocal({
    login: "race-admin",
    displayName: "Operator",
    password: "Personal-test-123!",
    superAdmin: true,
  });
  const inventory = cleanupInventory(p);
  const revokeOld = () =>
    b.permissions.revoke(actor.id, name, {
      revision: inventory.revision,
      generation: inventory.generation,
    });
  const withdrawOld = () =>
    b.permissions.revoke(
      actor.id,
      name,
      p.alias
        ? { ...inventory, keys: [PRIVATE_ENDPOINT_KEY_PREFIX + p.alias] }
        : { ...inventory, cleanupOnly: true },
    );
  const review = await a.bootstrapReview.review(inputs);
  const approve = () =>
    a.bootstrapReview.approve(inputs, review.hash, "cli", { cleanupEpoch: p.epoch });
  const audit = () =>
    db
      .selectFrom("audit_events")
      .select(["id", "action", "detail"])
      .where("target", "=", name)
      .orderBy("id")
      .execute();
  const previous = await audit();
  // Exercise exactly the two bootstrap prelocks in opposite request order.
  const batch = (replica: CatalogCli, entries: readonly BootstrapRevisionInput[]) =>
    replica.permissions.txHost.run(() => replica.app.get(StorageCleanupConsent).lockBatch(entries));
  const ascending = [...inputs].sort((x, y) => x.name.localeCompare(y.name));
  expect(ascending.map((entry) => entry.name)).toEqual(["independent", name]);
  const descending = [...ascending].reverse();
  for (const [first, request, second, opposite] of [
    [a, ascending, b, descending],
    [b, descending, a, ascending],
  ] as const) {
    expect(
      await contend(
        first,
        () => batch(first, request),
        () => batch(second, opposite),
        "independent",
      ),
    ).toEqual({ value: undefined });
  }
  if (p.alias) {
    expect(await contend(b, withdrawOld, approve)).toMatchObject({ error: { code: "stale" } });
    const withdrawn = await policy.current();
    expect(withdrawn).toMatchObject({ state: "disabled", epoch: String(BigInt(p.epoch) + 1n) });
    expect(
      await a.app.get(ExtensionRevisionGrants).live({ plugin: name, ...inventory.revision }),
    ).toBeUndefined();
    const next = await a.bootstrapReview.review(inputs);
    const lease = new DeploymentProfileLease(b.app.get(ProfileStore));
    const profile = await profileKey("personal_storage");
    try {
      expect(
        await contend(
          a,
          () =>
            a.bootstrapReview.approve(inputs, next.hash, "cli", {
              cleanupEpoch: next.cleanupEpoch as string,
            }),
          () => lease.start(profile),
        ),
      ).toEqual({ value: undefined });
      lease.assertFresh();
    } finally {
      await lease.stop(true);
    }
  } else {
    expect(await contend(a, approve, revokeOld)).toMatchObject({
      error: { code: "extension.permission_review_stale" },
    });
  }
  const after = await policy.current();
  expect(after).toMatchObject({
    grant_generation: p.grant_generation + 1,
    state: "enabled",
    epoch: String(BigInt(p.epoch) + (p.alias ? 3n : 2n)),
  });
  const committed = await audit();
  const added = committed.filter((row) => !previous.some((before) => before.id === row.id));
  const details = added
    .filter((r) => r.action === "extension.permissions_approved")
    .map((row) => row.detail);
  const identity = {
    ...inventory.revision,
    generation: p.grant_generation + 1,
    batchHash: after?.batch,
  };
  expect(details).toHaveLength(2);
  const cleanupRow = (detail: unknown) =>
    !!detail && typeof detail === "object" && Object.hasOwn(detail, "cleanup");
  expect(details.filter((detail) => !cleanupRow(detail))).toEqual([
    expect.objectContaining({
      ...identity,
      source: "operator_cli",
      personalStorage: p.tree_digest,
      reviewHash: expect.any(String),
    }),
  ]);
  expect(details.filter(cleanupRow)).toEqual([
    expect.objectContaining({
      ...identity,
      cleanup: review.cleanup,
      epoch: after?.epoch,
      previousEpoch: String(BigInt(p.epoch) + (p.alias ? 1n : 0n)),
      deployment: p.deployment,
      profileGeneration: p.profile_generation,
    }),
  ]);
  expect(await pointer(b)).toEqual({
    approved_version: p.version,
    approved_sha512: p.sha512,
    approved_generation: identity.generation,
  });
  expect(added.filter((r) => r.action === "extension.storage_cleanup_revoked")).toHaveLength(
    p.alias ? 1 : 0,
  );
  expect(added.filter((r) => r.action === "extension.grant_revoked")).toHaveLength(0);
  for (const action of [revokeOld, withdrawOld])
    await expect(action()).rejects.toMatchObject({ code: "extension.permission_review_stale" });
  expect(await policy.current()).toEqual(after);
  expect(await audit()).toEqual(committed);
  expect(
    await b.app.get(ExtensionRevisionGrants).live({ plugin: name, ...inventory.revision }),
  ).toMatchObject({ generation: p.grant_generation + 1, state: "approved" });
}

export async function prepareWholeRace(
  a: CatalogCli,
  b: CatalogCli,
  inputs: readonly BootstrapRevisionInput[],
) {
  const db = a.app.get(KernelDb);
  const actor = await accountsFor(db.db).createLocal({
    login: "revocation-admin",
    displayName: "Operator",
    password: "Personal-test-123!",
    superAdmin: true,
  });
  const p = await a.app.get(StorageCleanupPolicy).current();
  if (p?.state !== "enabled") throw Error("Expected active policy");
  const { revision, generation } = cleanupInventory(p);
  const old = await b.bootstrapReview.review(inputs);
  return async () => {
    const result = await contend(
      a,
      () => a.permissions.revoke(actor.id, "object-store-s3", { revision, generation }),
      () => b.bootstrapReview.approve(inputs, old.hash, "cli", { cleanupEpoch: p.epoch }),
    );
    expect(result).toMatchObject({ error: { code: "stale" } });
    expect(await a.app.get(StorageCleanupPolicy).current()).toMatchObject({
      state: "whole",
      epoch: p.epoch,
    });
    const audit = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "extension.grant_revoked")
      .where("target", "=", "object-store-s3")
      .execute();
    expect(audit).toEqual([{ detail: expect.objectContaining({ generation, state: "revoked" }) }]);
  };
}

function pointer(replica: CatalogCli) {
  return replica.app
    .get(KernelDb)
    .selectFrom("extension_installs")
    .select(["approved_generation", "approved_version", "approved_sha512"])
    .where("name", "=", "object-store-s3")
    .executeTakeFirstOrThrow();
}

export async function restoreWithLeases(
  a: CatalogCli,
  b: CatalogCli,
  revoke: () => Promise<unknown>,
  restore: () => Promise<void>,
) {
  const profile = await profileKey("personal_storage");
  const store = b.app.get(ProfileStore);
  for (const reopen of [false, true]) {
    const old = new DeploymentProfileLease(store),
      fresh = new DeploymentProfileLease(store);
    await old.start(profile);
    try {
      const baseline = await a.app.get(StorageCleanupPolicy).current();
      if (!baseline?.alias) throw Error("Expected active private binding");
      const grants = a.app.get(ExtensionRevisionGrants);
      const revision = {
        plugin: "object-store-s3",
        version: baseline.version,
        sha512: baseline.sha512,
      };
      const original = {
        approved_generation: baseline.grant_generation,
        approved_version: baseline.version,
        approved_sha512: baseline.sha512,
      };
      const key = PRIVATE_ENDPOINT_KEY_PREFIX + baseline.alias;
      expect(await pointer(b)).toEqual(original);
      expect(await grants.live(revision)).toMatchObject({
        state: "approved",
        generation: baseline.grant_generation,
      });
      await revoke();
      if (reopen) await grants.revoke(revision, null);
      expect(await grants.get(revision)).toMatchObject({
        state: reopen ? "revoked" : "partially_revoked",
        generation: baseline.grant_generation,
        disabledKeys: [key],
      });
      expect(await pointer(b)).toEqual(original);
      const next = baseline.grant_generation + Number(reopen);
      // Key-only restoration stays on the row. Whole revocation forces a new
      // generation carrying the disabled key before the same restore call.
      const restoreKeys = grants.restoreKeys.bind(grants);
      const check = vi.spyOn(grants, "restoreKeys").mockImplementationOnce(async (...args) => {
        expect(args[3]).toEqual({ generation: next, disabledKeys: [key] });
        expect(await grants.get(revision)).toMatchObject({
          generation: next,
          state: "partially_revoked",
        });
        return restoreKeys(...args);
      });
      try {
        const outcome = await contend(
          a,
          restore,
          () => Promise.all([fresh.start(profile), old.renew()]),
          "object-store-s3",
          true,
        );
        expect(outcome).toEqual({ value: [undefined, undefined] });
        expect(check).toHaveBeenCalledOnce();
      } finally {
        check.mockRestore();
      }
      expect(await b.app.get(ExtensionRevisionGrants).live(revision)).toMatchObject({
        generation: next,
        state: "approved",
        disabledKeys: [],
      });
      expect(await pointer(b)).toEqual({ ...original, approved_generation: next });
      old.assertFresh();
      fresh.assertFresh();
      expect(old.generation).toBe(fresh.generation);
      const policy = b.app.get(StorageCleanupPolicy);
      const current = await policy.current();
      if (current?.state !== "disabled") throw Error("Restore granted cleanup");
      const leases = await b.app
        .get(KernelDb)
        .selectFrom("extension_profile_leases")
        .select("incarnation")
        .execute();
      expect(leases).toHaveLength(2);
      for (const row of leases)
        await expect(policy.reserve({ ...current, ...row }, 60000)).rejects.toThrow(
          /cleanup authority/,
        );
    } finally {
      await Promise.all([old.stop(true), fresh.stop(true)]);
    }
  }
}
