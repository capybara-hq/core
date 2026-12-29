import { sql } from "kysely";
import { Client } from "pg";
import { expect, vi } from "vitest";
import type { CatalogCli } from "../../src/catalog/cli.js";
import type { DeploymentProfileLease } from "../../src/extensions/deployment-profile.js";
import {
  MultipartOwner,
  storageDiagnostics,
} from "../../src/extensions/isolated/multipart-owner.js";
import { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import { PluginDeploymentConfigLock } from "../../src/extensions/locks.js";
import type { PersonalStorageIdentity } from "../../src/extensions/personal-storage.js";
import type { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";
import { claimCases, delayChange, exerciseClaimWindow } from "./multipart-claim-window.js";
import { heldClock } from "./multipart-config-pair.js";
import { replica } from "./multipart-delivery.js";
import { fixture, key, valid } from "./multipart-loopback.js";
import { writerProgress } from "./multipart-writer.js";
import { rethrowWriterFailure } from "./multipart-writer-failure.js";

export const reservationCases = [
  "locks-public",
  "locks-private",
  ...claimCases,
  "writer-public",
  "writer-private",
] as const;
type Scenario = (typeof reservationCases)[number];
const plugin = "object-store-s3";

// A compatible request must actually find the installed row. Only SQLSTATE
// 55P03 is a lock conflict. Never turn an arbitrary database error into proof.
async function compatible(client: Client, mode: "KEY SHARE" | "NO KEY UPDATE") {
  await client.query("begin");
  try {
    const result = await client.query(
      `select 1 from capybara.extension_installs where name=$1 for ${mode} nowait`,
      [plugin],
    );
    if (result.rowCount !== 1) throw Error("Missing installed row");
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") return false;
    throw error;
  } finally {
    await client.query("rollback");
  }
}

function requireCapture(
  reservation: CleanupReservation,
): asserts reservation is CleanupReservation & {
  readonly revalidate: NonNullable<CleanupReservation["revalidate"]>;
} {
  if (typeof reservation.revalidate !== "function") throw Error("No credential capture");
}

function writerTarget(reservation: CleanupReservation) {
  requireCapture(reservation);
  return reservation;
}

async function checkModes(
  cli: CatalogCli,
  url: string,
  reservation: CleanupReservation,
  owner: MultipartOwner,
  terminal: () => Record<string, unknown> | undefined,
) {
  const probe = new Client({ connectionString: url });
  await probe.connect();
  const locks = cli.app.get(PluginDeploymentConfigLock);
  const lock = locks.lock.bind(locks);
  const trace: Array<{ mode: string; keyShare: boolean; noKeyUpdate: boolean }> = [];
  const spy = vi.spyOn(locks, "lock").mockImplementation(async (name) => {
    if (name !== plugin) return lock(name);
    const tx = locks.txHost.current();
    if (!tx) throw Error("Missing config lock transaction");
    const { rows } = await sql<{ mode: string }>`
      select mode from pg_locks where locktype='advisory' and granted
        and pid=pg_backend_pid() and objsubid=1
        and database=(select oid from pg_database where datname=current_database())
        and classid=((hashtext('capybara.plugin-install:object-store-s3')::bigint >> 32) & 4294967295)::oid
        and objid=hashtext('capybara.plugin-install:object-store-s3')::oid
    `.execute(tx);
    if (rows.length !== 1 || !rows[0]) throw Error("Ambiguous install mode");
    trace.push({
      mode: rows[0].mode,
      keyShare: await compatible(probe, "KEY SHARE"),
      noKeyUpdate: await compatible(probe, "NO KEY UPDATE"),
    });
    await lock(name);
  });
  try {
    requireCapture(reservation);
    using methods = vi.spyOn(reservation, "revalidate");
    const exclusive = { mode: "ExclusiveLock", keyShare: false, noKeyUpdate: false };
    await reservation.revalidate();
    expect(trace).toEqual([exclusive]);
    await owner.create("text/plain");
    expect(trace).toEqual([exclusive, exclusive]);
    {
      using _clock = heldClock();
      owner.cancel();
      await vi.waitFor(() => expect(terminal()?.releaseConfirmed).toBe(true), { interval: 2 });
    }
    expect(methods.mock.calls).toEqual([[], ["POST"], ["DELETE"]]);
    expect(trace).toEqual([
      exclusive,
      exclusive,
      { mode: "ShareLock", keyShare: true, noKeyUpdate: false },
    ]);
  } finally {
    spy.mockRestore();
    await probe.end();
  }
}

export async function exerciseReservation(
  scenario: Scenario,
  cli: CatalogCli,
  url: string,
  profile: DeploymentProfileLease,
  storage: ConstructorParameters<typeof MultipartOwner>[4] & { endpoint: string },
  pin: PersonalStorageIdentity,
) {
  await using b = replica(url);
  const policy = await b.store.current();
  if (policy?.state !== "enabled") throw Error("Missing approved policy");
  expect(policy.alias !== null).toBe(scenario.endsWith("private"));
  const revision = { plugin, version: policy.version, sha512: policy.sha512 };
  const admission = profile.bindStorage(pin, policy.grant_generation, "api", {
    serving: () => true,
    checkGrant: async () => (await b.grants.live(revision))?.generation === policy.grant_generation,
  });
  const owners = admission.owners;
  if (!owners) throw Error("Missing cleanup owners");
  await using tls = await fixture(
    valid,
    200,
    policy.alias,
    75,
    204,
    false,
    undefined,
    storage.endpoint,
  );
  const reservation = await PersonalStorageAdmission.reserve(
    admission,
    storage,
    tls.ctx.signal,
    60000,
  );
  const window = claimCases.find((c) => c === scenario);
  using notices = window ? delayChange(cli) : undefined;
  const owner = new MultipartOwner(
    owners,
    reservation,
    60000,
    tls.net,
    storage,
    key,
    { live: () => true, stop: () => owner.cancel() },
    undefined,
  );
  const terminals: Record<string, unknown>[] = [];
  const observe = (raw: unknown) => {
    const event = raw as Record<string, unknown>;
    if (
      event.action === "multipartCleanup" &&
      event.phase === "terminal" &&
      event.uploadSeq === owner.uploadSeq
    )
      terminals.push(event);
  };
  storageDiagnostics.subscribe(observe);
  try {
    using claim = window && notices ? undefined : vi.spyOn(reservation, "claim");
    const writer = scenario.startsWith("writer-") ? writerTarget(reservation) : undefined;
    using methods = writer ? vi.spyOn(writer, "revalidate") : undefined;
    try {
      let sent = true;
      if (window && notices) {
        sent = await exerciseClaimWindow(
          window,
          cli,
          b,
          reservation,
          owner,
          notices,
          () => terminals[0],
        );
      } else {
        if (writer && methods) {
          await owner.create("text/plain");
          // Probe a real reserved DELETE separately from cancellation. A queued
          // install writer can legitimately stall cancellation-time proof refresh.
          await writerProgress(cli, b, () => writer.revalidate("DELETE"));
          expect(claim).not.toHaveBeenCalled();
          expect(tls.requests.map((r) => r.method)).toEqual(["POST"]);
          expect(terminals).toHaveLength(0);
          const after = await b.store.current();
          expect(
            after?.epoch === policy.epoch &&
              after.credential_generation === policy.credential_generation &&
              after.state === "enabled",
          ).toBe(true);
          {
            using _clock = heldClock();
            owner.cancel();
            await vi.waitFor(() => expect(terminals[0]?.releaseConfirmed).toBe(true), {
              interval: 2,
            });
          }
          expect(methods.mock.calls).toEqual([["POST"], ["DELETE"], ["DELETE"]]);
        } else {
          await checkModes(cli, url, reservation, owner, () => terminals[0]);
        }
        expect(claim).toHaveBeenCalledTimes(1);
      }
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        reason: sent ? "abort_acknowledged" : "connection_lost",
        claimed: sent,
        handedOff: sent,
        acknowledged: sent,
        httpStatus: sent ? 204 : 0,
        releaseConfirmed: true,
        idBound: true,
      });
      const calls = tls.requests.map((r) => [r.method, r.signed]);
      if (sent) {
        expect(calls).toEqual([
          ["POST", true],
          ["DELETE", true],
        ]);
        expect(tls.requests[0]?.socket === tls.requests[1]?.socket).toBe(true);
      } else expect(calls).toEqual([["POST", true]]);
      expect(tls.connections()).toBe(1);
      expect(owners.size).toBe(0);
      expect(await b.store.drain(policy.epoch)).toBe("drained");
    } catch (error) {
      if (claim && methods) rethrowWriterFailure(error, claim, methods, terminals);
      throw error;
    }
  } finally {
    storageDiagnostics.unsubscribe(observe);
    owner.cancel();
    await owners.drain(0);
  }
}
