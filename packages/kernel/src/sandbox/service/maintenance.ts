import { isStaleFenceError, type SandboxHandle } from "@capybara-hq/plugin-sdk";
import { type Expression, type ExpressionBuilder, type SqlBool, sql } from "kysely";
import type { KernelDatabase } from "../../db/kernel-schema.js";
import { deviceInstanceForeign } from "../../devices/access.js";
import { ApiError } from "../../errors.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { WORKER_AUTHORITY } from "../device-call-authority.js";
import { type SandboxLease, SandboxLockLostError } from "../leases.js";
import { type DeviceProviderEntry, isInProcessName, servesDialIn } from "../providers.js";
import {
  assertOwnRow,
  deviceResourceName,
  inOrgScope,
  inPool,
  opSignal,
  tokenOf,
} from "./helpers.js";
import { staleHolder } from "./network-fencing.js";
import { bindProvider, loadedFor } from "./policy-status.js";
import {
  EXCLUSIVE_WAIT_MS,
  type Fence,
  INTERRUPTED_CREATE_AFTER_MS,
  type Patch,
  type Row,
  type SandboxHost,
  SWEEP_BATCH,
  SWEEP_CONCURRENCY,
  SWEEP_INTENT_WAIT_MS,
  SWEEP_OP_TIMEOUT_MS,
} from "./types.js";

/**
 * Suspends running instances idle longer than `suspendAfterIdleMinutes` or running continuously
 * longer than `maxRunningMinutes`.
 */
export async function suspendIdle(host: SandboxHost, now: Date): Promise<number> {
  let n = 0;
  // each provider over its own rows only; rows of a provider that is not loaded are left as
  // they are
  for (const p of host.providers.all()) n += await suspendIdleOf(host, p, now);
  return n;
}

/**
 * The every-minute pass over interrupted creates (with `suspendIdle`, under its cron lock).
 */
export async function destroyInterruptedCreates(host: SandboxHost): Promise<number> {
  let n = 0;
  for (const p of host.providers.all()) {
    const due = (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
      eb.and([
        eb("provider", "=", p.plugin),
        eb("status", "=", "creating"),
        eb("handle", "is", null),
        // as the next create's destroy by name: a file system still being created is the
        // file-system path's
        eb("fs_status", "=", "ready"),
        eb("fs_handle", "is not", null),
        eb(
          "last_used_at",
          "<",
          sql<Date>`now() - make_interval(secs => ${INTERRUPTED_CREATE_AFTER_MS / 1000})`,
        ),
      ]);
    n += await sweepRows(host, p, due, "instance");
  }
  return n;
}

/** Whether the device has a live stream hold; a Redis error counts as none (the sweep goes on). */
async function streamHeld(host: SandboxHost, deviceId: string): Promise<boolean> {
  try {
    return (await host.leases.streamHolds(deviceId)) > 0;
  } catch (err) {
    host.log.warn("cannot read the device's stream holds", { deviceId, err });
    return false;
  }
}

/** `suspendIdle` for the rows of one provider. */
async function suspendIdleOf(
  host: SandboxHost,
  p: DeviceProviderEntry,
  now: Date,
): Promise<number> {
  const due = suspendDue(host, now, p.plugin);
  const runningBefore = new Date(
    now.getTime() - host.config.get().sandbox.limits.maxRunningMinutes * 60_000,
  );
  const rows = await candidates(host, due);
  let n = 0;
  await inPool(rows, SWEEP_CONCURRENCY, async (c) => {
    const overdue = c.running_since !== null && c.running_since < runningBefore;
    // an open viewer exempts the device from idle suspension only, never from the forced one
    if (!overdue && (await streamHeld(host, c.device_id))) return;
    const done = await tryLocked(
      host,
      c.device_id,
      async (lease, worker) => {
        return asPlatform("deployment-wide suspension sweep", async () => {
          const id = c.device_id;
          // org-filter: deployment-wide suspension sweep (worker) over every org's idle instances,
          // re-read under each device's lease
          const row = await host.db
            .selectFrom("device_instances")
            .selectAll()
            .where("device_id", "=", id)
            .where(due)
            .executeTakeFirst();
          if (!row?.handle) return false;
          const fence = { gen: row.generation };
          await worker(p, row.org_id).impl.suspend(row.handle, opSignal(lease));
          if (!(await lease.renew())) throw new SandboxLockLostError(id);
          await host.fenced(lease, id, fence, {
            status: "suspended",
            suspended_at: sql<Date>`now()`,
            running_since: null,
            sweep_failed_at: null,
          });
          host.log.info("sandbox suspended", { deviceId: id });
          return true;
        });
      },
      overdue,
      // a hold taken since the first look (a viewer that opened meanwhile) refuses the lease:
      // an open viewer exempts the device from idle suspension, never from the forced one
      !overdue,
    );
    if (done) n++;
  });
  return n;
}

/**
 * Destruction sweep: an instance unused for longer than `destroyAfterInactiveDays` is destroyed
 * (the instance only; the file system is kept); a deleted device or org loses its files too.
 */
export async function destroyInactive(host: SandboxHost, now: Date): Promise<number> {
  const providers = host.providers.all();
  let n = 0;
  // Gone devices (deleted, or of a deleted org), each provider over its own rows; rows of a
  // provider that is not loaded wait, untouched.
  for (const p of providers) {
    n += await sweepRows(host, p, (eb) => deviceGone(eb), "device");
  }
  const due = instanceDue(host, now);
  for (const p of providers) n += await sweepRows(host, p, due, "instance");
  return n;
}

/**
 * One destruction sweep over the rows of provider `p` matching `due`.
 */
async function sweepRows(
  host: SandboxHost,
  p: DeviceProviderEntry,
  due: (eb: ExpressionBuilder<KernelDatabase, "device_instances">) => Expression<SqlBool>,
  mode: "instance" | "device",
): Promise<number> {
  const mine = (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
    eb.and([eb("provider", "=", p.plugin), due(eb)]);
  let n = 0;
  await inPool(await candidates(host, mine), SWEEP_CONCURRENCY, async ({ device_id: id }) => {
    // an open viewer is device use: the inactivity destruction waits (a deleted device does not)
    if (mode === "instance" && (await streamHeld(host, id))) return;
    const done = await tryLocked(host, id, async (lease, worker) => {
      return asPlatform("deployment-wide destruction sweep", async () => {
        // org-filter: deployment-wide destruction sweep (worker) over every org's due instances,
        // re-read under each device's lease
        const row = await host.db
          .selectFrom("device_instances")
          .selectAll()
          .where("device_id", "=", id)
          .where(mine)
          .executeTakeFirst();
        if (!row) return false;
        await destroyRow(host, row, worker(p, row.org_id), lease, mode, direct(host, p));
        return true;
      });
    });
    if (done) n++;
  });
  return n;
}

/**
 * Destroys the device's instance, then its file system, then deletes its instance row
 * (device deletion, offboarding); nothing to do without a row.
 */
// org-filter: deviceId is the payload of the kernel's sandbox-destroy-for job, owed by the
// transaction that soft-deleted the device in its org; never caller input
export async function destroyDevice(host: SandboxHost, deviceId: string): Promise<void> {
  const row = await host.db
    .selectFrom("device_instances")
    .select(["device_id", "provider"])
    .where("device_id", "=", deviceId)
    .executeTakeFirst();
  if (!row) return;
  const p =
    row.provider !== null
      ? host.providers.forDevice(row.provider)
      : await host.providerOf(deviceId);
  if (!p && row.provider !== null && !(await providerInstalled(host, row.provider))) {
    await abandonInstance(host, deviceId, row.provider);
    return;
  }
  if (!p) {
    await host.markSweepFailure(deviceId);
    throw new Error(
      `cannot destroy device ${deviceId}: its provider ${row.provider ?? "(none)"} is not ` +
        "loaded; the destruction sweep retries it",
    );
  }
  const lease = await host.leases.acquireExclusive(
    deviceId,
    AbortSignal.timeout(EXCLUSIVE_WAIT_MS),
    undefined,
    { intent: true },
  );
  try {
    const current = await host.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", deviceId)
      .executeTakeFirst();
    if (current && current.provider !== null && current.provider !== p.plugin) {
      throw new Error(`cannot destroy device ${deviceId}: its instance row changed provider`);
    }
    if (current)
      await destroyRow(
        host,
        current,
        bindProvider(host, p, { deviceId, lease, authority: WORKER_AUTHORITY }),
        lease,
        "device",
        direct(host, p),
      );
  } finally {
    await lease.release();
  }
}

/**
 * Whether `provider` is still installed on this deployment.
 */
async function providerInstalled(host: SandboxHost, provider: string): Promise<boolean> {
  if (isInProcessName(provider)) return true;
  const install = await host.db
    .selectFrom("extension_installs as i")
    .leftJoin("catalog_items as c", "c.id", "i.catalog_item_id")
    .select(["i.catalog_item_id", "c.id as item_id", "c.deleted_at"])
    .where("i.name", "=", provider)
    .executeTakeFirst();
  if (!install) return false;
  return install.catalog_item_id === null || (install.item_id !== null && !install.deleted_at);
}

/**
 * Abandons the instance of a deleted device whose provider is no longer installed (#675).
 */
async function abandonInstance(
  host: SandboxHost,
  deviceId: string,
  provider: string,
): Promise<void> {
  // org-filter: only from destroyDevice: the kernel destroy job's device, not caller input
  const written = await host.db
    .with("a", (db) =>
      db
        .updateTable("device_instances")
        .set({ abandoned_at: sql<Date>`now()`, sweep_failed_at: null })
        .where("device_id", "=", deviceId)
        .where("provider", "=", provider)
        .where("abandoned_at", "is", null)
        .returning([
          "device_id",
          "provider",
          "handle",
          "fs_handle",
          "prev_provider",
          "prev_handle",
        ]),
    )
    .insertInto("audit_events")
    .columns(["action", "target", "detail"])
    .expression((eb) =>
      eb
        .selectFrom("a")
        .leftJoin("devices as d", "d.id", "a.device_id")
        .select([
          sql<string>`'device.instance_abandoned'`.as("action"),
          "a.device_id as target",
          sql<string>`jsonb_build_object(
            'orgId', d.org_id,
            'provider', a.provider,
            'handle', a.handle,
            'fsHandle', a.fs_handle,
            'prevProvider', a.prev_provider,
            'prevHandle', a.prev_handle,
            'reason', 'provider_uninstalled'
          )`.as("detail"),
        ]),
    )
    .returning("detail")
    .execute();
  if (written.length > 0) {
    host.log.warn("device instance abandoned: its provider is no longer installed", {
      deviceId,
      provider,
      detail: written[0]?.detail,
    });
  }
}

/**
 * Starts the device over with empty files (after `device.files_lost`, or on request).
 */
export async function resetFileSystem(
  host: SandboxHost,
  deviceId: string,
  expectedResets?: number,
): Promise<void> {
  const loaded = await loadedFor(host, deviceId);
  const lease = await host.leases.acquireExclusive(
    deviceId,
    AbortSignal.timeout(EXCLUSIVE_WAIT_MS),
    undefined,
    { intent: true },
  );
  // the reset is the kernel's own job, under this exclusive lease
  const p = bindProvider(host, loaded, { deviceId, lease, authority: WORKER_AUTHORITY });
  try {
    // org-filter: deviceId is the payload of the kernel's sandbox-reset-files job (enqueued after
    // the org-checked device request), not caller input
    const row = await host.db
      .selectFrom("device_instances")
      .selectAll()
      .where("device_id", "=", deviceId)
      .executeTakeFirst();
    // Under the exclusive lease, a completed reset has already advanced this counter.
    // A late replay must leave even a newly provisioned workspace untouched.
    if (!row || (expectedResets !== undefined && row.fs_resets !== expectedResets)) return;
    if (row.fs_resets > 0 && row.fs_status === "none" && row.status === "none") return;
    if (row.provider !== null && row.provider !== p.plugin) {
      throw deviceInstanceForeign(p.plugin, row.provider);
    }
    const fence = { gen: row.generation };
    // the fenced increment first: the provider calls carry this holder's own token (§3.2)
    await host.fenced(lease, deviceId, fence, {});
    const signal = opSignal(lease);
    const prev = await destroyInstance(host, row, p, signal, lease, fence);
    await destroyFiles(row, p, signal);
    if (!(await lease.renew())) throw new SandboxLockLostError(deviceId);
    await host.fenced(lease, deviceId, fence, {
      fs_handle: null,
      fs_status: "none",
      handle: null,
      status: "none",
      running_since: null,
      suspended_at: null,
      destroyed_at: sql<Date>`now()`,
      sweep_failed_at: null,
      // conversations that used the old files are told they were reset (seenBy)
      fs_resets: sql<number>`fs_resets + 1`,
      // the next file system and instance record their own limits
      instance_limits: null,
      ...prev,
    });
    host.log.info("device files reset", { deviceId });
  } finally {
    await lease.release();
  }
}

/** Sweep candidates: those whose last sweep failed come last, the rest least recently used first. */
async function candidates(
  host: SandboxHost,
  due: (eb: ExpressionBuilder<KernelDatabase, "device_instances">) => Expression<SqlBool>,
): Promise<{ device_id: string; running_since: Date | null }[]> {
  return asPlatform("deployment-wide sweep candidates", async () => {
    // org-filter: deployment-wide sweep candidates (suspension and destruction workers) across
    // every org
    return await host.db
      .selectFrom("device_instances")
      .select(["device_id", "running_since"])
      .where(due)
      .orderBy(sql`sweep_failed_at ASC NULLS FIRST`)
      .orderBy("last_used_at")
      .limit(SWEEP_BATCH)
      .execute();
  });
}

/**
 * One try at the exclusive lease: null -> false; else runs `fn`.
 */
async function tryLocked(
  host: SandboxHost,
  deviceId: string,
  fn: (
    lease: SandboxLease,
    worker: (p: DeviceProviderEntry, orgId: string) => DeviceProviderEntry,
  ) => Promise<boolean>,
  overdue = false,
  unlessStreams = false,
): Promise<boolean> {
  let lease: SandboxLease | null;
  try {
    lease = await host.leases.tryExclusive(deviceId, unlessStreams ? { unlessStreams } : {});
    if (!lease && overdue) {
      lease = await host.leases
        .acquireExclusive(
          deviceId,
          AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS),
          Math.max(host.leases.pollMs * 2, SWEEP_INTENT_WAIT_MS),
          { intent: true },
        )
        .catch((err: unknown) => {
          if (err instanceof ApiError && err.code === "sandbox.busy") return null;
          throw err;
        });
    }
  } catch (err) {
    host.log.warn("cannot take sandbox lock", { deviceId, err });
    return false;
  }
  if (!lease) return false;
  try {
    const held = lease;
    return await fn(lease, (p, orgId) =>
      inOrgScope(
        bindProvider(host, p, { deviceId, lease: held, authority: WORKER_AUTHORITY }),
        orgId,
      ),
    );
  } catch (err) {
    host.log.warn("sandbox maintenance failed; will retry", { deviceId, err });
    // the sweep's own platform scope ended with its body: the bookkeeping takes it again
    // org-filter: deployment-wide sweep bookkeeping on the device the sweep holds under its lease
    await asPlatform("deployment-wide sweep bookkeeping", () =>
      host.markSweepFailure(deviceId),
    ).catch(() => {});
    return false;
  } finally {
    await lease.release();
  }
}

/**
 * Destroy the exact previous handle before its row can be cleared or deleted.
 */
async function retire(
  host: SandboxHost,
  id: string,
  provider: string,
  handle: SandboxHandle,
  signal: AbortSignal,
  fence: Fence,
): Promise<void> {
  const old = host.providers.forDevice(provider)?.impl;
  if (!old)
    throw new Error(
      `cannot destroy device ${id}'s previous instance: provider ${provider} is not loaded`,
    );
  try {
    // abort-any(rare): once per sandbox maintenance step
    await old.destroy(
      handle,
      AbortSignal.any([signal, AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS)]),
      tokenOf(fence),
    );
  } catch (err) {
    if (isStaleFenceError(err)) throw new SandboxLockLostError(id, "generation");
    throw err;
  }
}

/**
 * Under the lease: destroys the row's instance with its own provider `p` (and an instance an
 * earlier kernel recorded in `prev_*`).
 */
async function destroyInstance(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
  signal: AbortSignal,
  held: SandboxLease,
  fence: Fence,
): Promise<Patch> {
  const id = row.device_id;
  assertOwnRow(row, p);
  try {
    if (row.handle) {
      await p.impl.destroy(row.handle, signal, tokenOf(fence));
      if (!(await held.renew())) throw new SandboxLockLostError(id);
      await host.recordDestruction(row, p);
    } else if (row.status === "creating") {
      // the provider may have built it already: only the name finds it
      await p.impl.destroyByName(deviceResourceName(id), signal, tokenOf(fence));
    }
  } catch (err) {
    if (isStaleFenceError(err))
      throw await staleHolder(host, held, id, p.plugin, fence, "destroy", err);
    throw err;
  }
  return retirePrevious(host, row, signal, fence);
}

/** Under the lease: retires an instance an earlier kernel recorded in `prev_*`. */
async function retirePrevious(
  host: SandboxHost,
  row: Row,
  signal: AbortSignal,
  fence: Fence,
): Promise<Patch> {
  if (row.prev_handle && row.prev_provider) {
    await retire(host, row.device_id, row.prev_provider, row.prev_handle, signal, fence);
    return { prev_provider: null, prev_handle: null };
  }
  return {};
}

function direct(host: SandboxHost, p: DeviceProviderEntry): boolean {
  return host.providers.isolatedLocal?.(p) === true;
}

/** Under the lease: the row's device, or its org, is deleted (read again, never assumed). */
async function deviceGoneNow(host: SandboxHost, row: Row): Promise<boolean> {
  const gone = await host.db
    .selectFrom("devices as d")
    .innerJoin("orgs as o", "o.id", "d.org_id")
    .select("d.id")
    .where("d.id", "=", row.device_id)
    .where("d.org_id", "=", row.org_id)
    .where((eb) => eb.or([eb("d.deleted_at", "is not", null), eb("o.deleted_at", "is not", null)]))
    .executeTakeFirst();
  return gone !== undefined;
}

async function destroyFiles(row: Row, p: DeviceProviderEntry, signal: AbortSignal): Promise<void> {
  assertOwnRow(row, p);
  const id = row.device_id;
  if (row.fs_handle !== null) await p.impl.destroyFileSystem(row.fs_handle, signal);
  else await p.impl.destroyFileSystemByName(deviceResourceName(id), signal);
}

/**
 * Under the lease: `instance` destroys the instance and marks the row `destroyed` (the file
 * system stays); `device` also destroys the file system and deletes the row.
 */
async function destroyRow(
  host: SandboxHost,
  row: Row,
  p: DeviceProviderEntry,
  held: SandboxLease,
  mode: "instance" | "device",
  directDelete = false,
): Promise<void> {
  const id = row.device_id;
  const kernelOnly = directDelete && mode === "device" && (await deviceGoneNow(host, row));
  // Only an interrupted create can be destroyed by name. A missing handle on
  // a running or suspended row cannot count as a successful provider response.
  if (mode === "instance" && !row.handle && row.status !== "creating")
    throw new Error("Cannot confirm destruction without the instance handle");
  const fence = { gen: row.generation };
  // the fenced increment first, so the token the provider calls carry is this holder's own
  await host.fenced(held, id, fence, {});
  const signal = opSignal(held);
  const prev = kernelOnly
    ? await retirePrevious(host, row, signal, fence)
    : await destroyInstance(host, row, p, signal, held, fence);
  if (mode === "device" && !kernelOnly) await destroyFiles(row, p, signal);
  if (!(await held.renew())) throw new SandboxLockLostError(id);
  if (mode === "instance") {
    await host.fenced(held, id, fence, {
      status: "destroyed",
      destroyed_at: sql<Date>`now()`,
      running_since: null,
      instance_limits: null,
      sweep_failed_at: null,
      ...prev,
    });
    host.log.info("sandbox instance destroyed", { deviceId: id });
    return;
  }
  // The acknowledgement and removal of its exact handles commit together. A dial-in
  // provider may acknowledge an offline machine without having destroyed its files.
  const result = await sql<{ retired: boolean }>`
    WITH removed AS (
      DELETE FROM capybara.device_instances WHERE device_id = ${id}
        AND org_id = ${row.org_id} AND generation = ${fence.gen}
      RETURNING device_id, org_id, provider
    ), proof AS (
      UPDATE capybara.devices d SET files_destroyed_at = now() FROM removed r
      WHERE d.id = r.device_id AND d.org_id = r.org_id
        AND d.provider = r.provider AND r.provider = ${p.plugin}
        AND d.demoted_from_provider IS NULL AND ${!servesDialIn(p)}
        AND (d.deleted_at IS NOT NULL OR EXISTS (
          SELECT FROM capybara.orgs o WHERE o.id = d.org_id AND o.deleted_at IS NOT NULL
        ))
    ) SELECT EXISTS (SELECT FROM removed) AS retired
  `.execute(host.db.db);
  if (!result.rows[0]?.retired) throw new SandboxLockLostError(id, "generation");
  host.log.info("device destroyed", { deviceId: id });
}

/** Due for suspension: made by this provider, running, and idle or running for too long. */
function suspendDue(host: SandboxHost, now: Date, plugin: string) {
  const lim = host.config.get().sandbox.limits;
  const idleBefore = new Date(now.getTime() - lim.suspendAfterIdleMinutes * 60_000);
  const runningBefore = new Date(now.getTime() - lim.maxRunningMinutes * 60_000);
  return (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
    eb.and([
      eb("status", "=", "running"),
      eb("provider", "=", plugin),
      eb.or([eb("last_used_at", "<", idleBefore), eb("running_since", "<", runningBefore)]),
    ]);
}

/** The device was deleted, or its org was: the instance and the files go. */
function deviceGone(
  eb: ExpressionBuilder<KernelDatabase, "device_instances">,
): Expression<SqlBool> {
  // org-filter: a sweep condition fragment (a deleted device of any org, correlated to the
  // instance row), run only by candidates(), inside its asPlatform
  return eb.or([
    eb.exists(
      eb
        .selectFrom("devices")
        .select("devices.id")
        .whereRef("devices.id", "=", "device_instances.device_id")
        .where("devices.deleted_at", "is not", null),
    ),
    eb.exists(
      eb
        .selectFrom("orgs")
        .select("orgs.id")
        .whereRef("orgs.id", "=", "device_instances.org_id")
        .where("orgs.deleted_at", "is not", null),
    ),
  ]);
}

/** Due for instance destruction: an instance (or a create in progress) unused for too long. */
function instanceDue(host: SandboxHost, now: Date) {
  const days = host.config.get().sandbox.limits.destroyAfterInactiveDays;
  const before = new Date(now.getTime() - days * 24 * 3_600_000);
  return (eb: ExpressionBuilder<KernelDatabase, "device_instances">) =>
    eb.and([
      eb("status", "in", ["creating", "running", "suspended"]),
      eb("last_used_at", "<", before),
    ]);
}
