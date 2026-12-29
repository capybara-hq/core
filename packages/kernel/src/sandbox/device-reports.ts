import { setTimeout as delay } from "node:timers/promises";
import {
  type DeviceRef,
  type DeviceReport,
  parseDeviceReport,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { type ConnectionReport, takeConnectionReport } from "../dial-in/isolated-connections.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope, withOrgScope } from "../infra/database/org-scope.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { untilAborted } from "../until-aborted.js";
import { WORKER_AUTHORITY } from "./device-call-authority.js";
import type { E2bMaintenance } from "./e2b-maintenance.js";
import { type SandboxLease, SandboxLeases, SandboxLockLostError, sandboxBusy } from "./leases.js";
import { PermissionCeilingWrites } from "./permission-ceiling-writes.js";

import { type DeviceProviderEntry, DeviceProviders } from "./providers.js";

/** How long a provider's `report` may take before the refresh gives up (keeps the stored one). */
export const DEVICE_REPORT_TIMEOUT_MS = 10_000;
class ReconfirmConnection extends Error {}

/** Overrides {@link DEVICE_REPORT_TIMEOUT_MS} (ms; tests only). */
export const DEVICE_REPORT_TIMEOUT = Symbol("DEVICE_REPORT_TIMEOUT");

/** A device's report failures are logged at most once per this window. */
const FAILURE_LOG_WINDOW_MS = 60 * 60_000;

const failureLogKey = (deviceId: string): string => `capk:device-report-failure:${deviceId}`;

/** The revision of a stored report, or null when none (or not a readable one) is stored. */
export function storedRevision(stored: unknown): string | null {
  if (typeof stored !== "object" || stored === null) return null;
  const revision = (stored as { revision?: unknown }).revision;
  return typeof revision === "string" ? revision : null;
}

export function storedReport(stored: unknown): DeviceReport | null {
  if (typeof stored !== "object" || stored === null) return null;
  try {
    return parseDeviceReport(stored);
  } catch {
    return null;
  }
}

/**
 * What {@link DeviceReports.changed} did: `bumped` (the revision changed and the device authority
 * epoch moved), `same` (stored again, nothing published), `not-served` (the device is not a live
 * device bound to the calling provider; nothing read or written).
 */
export type DeviceReportChange = "bumped" | "same" | "not-served";

/** Store only validated reports. Replacing a revision invalidates pending authority
 * under the device writer lock. Reports never grant capabilities or change consent. */
@Injectable()
export class DeviceReports {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) private readonly locks: Pick<LockService, "lease">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(PermissionCeilingWrites)
    private readonly ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice" | "isolatedReport">,
    @Inject(SandboxLeases)
    private readonly leases: Pick<SandboxLeases, "tryShared" | "holderLive" | "acquireShared">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Optional()
    @Inject(DEVICE_REPORT_TIMEOUT)
    private readonly timeoutMs: number = DEVICE_REPORT_TIMEOUT_MS,
  ) {}

  // This store is below the extension host. Only the worker composition root has
  // both the host-backed maintenance transport and the sandbox lease provider.
  private e2b?: { worker: E2bMaintenance; leases: Pick<SandboxLeases, "tryShared"> };
  registerE2bWorker(worker: E2bMaintenance, leases: Pick<SandboxLeases, "tryShared">) {
    if (this.e2b) throw new Error("Duplicate E2B report worker");
    this.e2b = { worker, leases };
  }

  /**
   * Asks `entry` for the report of `ref`'s device (given up after {@link DEVICE_REPORT_TIMEOUT_MS}
   * or on `signal`, even when the provider ignores its signal), checks it ({@link parseDeviceReport})
   * and stores it with `report_at`, only while the device is live and still bound to `entry` (`devices.provider = entry.plugin`);
   * a replaced revision publishes the device authority change (see the class).
   * `changed`: the stored revision differs from the one before (true for a first report). Never
   * throws: a failing or invalid report leaves the stored one as it was and is logged at most
   * once per device per hour; an abort of `signal` is not logged. Call it outside any transaction
   * (the provider calls must not hold one open).
   */
  async refresh(
    entry: DeviceProviderEntry,
    ref: DeviceRef,
    signal: AbortSignal,
    held?: SandboxLease,
  ): Promise<{ changed: boolean }> {
    let answer: DeviceReport;
    try {
      if (entry.plugin !== "device-e2b") {
        const { changed } = await this.readAndStore(entry, ref, signal, held);
        return { changed };
      }
      const result = await this.boundReport(ref, signal);
      if (result) return { changed: result.changed };
      answer = await this.ask(entry, ref, signal);
    } catch (err) {
      if (!signal.aborted) await this.noteFailure(entry, ref.deviceId, "fetch", err);
      return { changed: false };
    }
    try {
      return { changed: (await this.store(entry.plugin, ref, answer)).changed };
    } catch (err) {
      await this.noteFailure(entry, ref.deviceId, "store", err);
      return { changed: false };
    }
  }

  /**
   * `ctx.devices.reportChanged(deviceId)` returns `not-served` unless the device is live, bound to
   * `plugin`, and in the caller's org if the caller has an org scope. Reads and validates the report outside the transaction.
   * Propagate failures so the provider can notify again.
   */
  async changed(
    plugin: string,
    deviceId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<DeviceReportChange> {
    return this.refreshChanged(plugin, deviceId, signal);
  }
  async connected(ticket: object): Promise<void> {
    const report = takeConnectionReport(ticket);
    const { socket } = report;
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== socket.orgId || !(await report.confirm()))
      throw new Error("Connection refused");
    const outcome = await this.refreshChanged(
      report.provider,
      socket.deviceId,
      report.callbackSignal,
      report,
    );
    if (outcome === "not-served") throw new Error("Connection refused");
  }
  private async refreshChanged(
    plugin: string,
    deviceId: string,
    signal: AbortSignal,
    report?: ConnectionReport,
  ): Promise<DeviceReportChange> {
    return runOutsideTransaction(async () => {
      const scope = currentScope();
      const lookup = () => {
        const query = this.db
          .selectFrom("devices as d")
          .innerJoin("orgs as o", "o.id", "d.org_id")
          .select("d.org_id")
          .where("d.id", "=", deviceId)
          .where("d.provider", "=", plugin)
          .where("d.deleted_at", "is", null)
          .where("o.deleted_at", "is", null);
        return (
          scope?.kind === "org" ? query.where("d.org_id", "=", scope.orgId) : query
        ).executeTakeFirst();
      };
      const device = scope
        ? await lookup()
        : await asPlatform("resolve the org of a device served by the notifying provider", lookup);
      if (!device) return "not-served";
      return withOrgScope(device.org_id, async () => {
        const entry = this.providers.forDevice(plugin);
        if (!entry) throw new Error(`Device provider ${plugin} is not loaded on this replica`);
        if (plugin === "device-e2b") {
          const ref = await this.currentRef(plugin, device.org_id, deviceId);
          const result = await this.boundReport(ref, signal);
          if (result) return result.published ? "bumped" : "same";
          const answer = await this.ask(entry, ref, signal);
          return (await this.store(plugin, ref, answer)).published ? "bumped" : "same";
        }
        const { published } = await this.readAndStore(
          entry,
          { deviceId, orgId: device.org_id },
          signal,
          undefined,
          report,
        );
        return published ? "bumped" : "same";
      });
    });
  }

  /**
   * The stored report of a live device of `orgId`, checked again ({@link parseDeviceReport});
   * null when none is stored, the stored one no longer passes, or there is no such device.
   * Reads PG only.
   */
  async read(orgId: string, deviceId: string): Promise<DeviceReport | null> {
    const row = await this.db
      .selectFrom("devices")
      .select("report")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return storedReport(row?.report);
  }

  /** A ledger-backed device never delegates its report to a plugin. Resolve
   * the worker lazily because the reporting store sits below the extension host. */
  private async boundReport(ref: DeviceRef, signal: AbortSignal) {
    const rows = await this.db
      .selectFrom("device_provider_allocations")
      .select(["allocation_id", "instance_generation", "state", "engine_resource_id"])
      .where("org_id", "=", ref.orgId)
      .where("device_id", "=", ref.deviceId)
      .where("provider", "=", "device-e2b")
      .where("resource_role", "=", "instance")
      .where("state", "!=", "retired")
      .limit(2)
      .execute();
    if (!rows.length) return;
    const a = rows[0];
    const worker = this.e2b?.worker;
    if (
      !worker ||
      !a ||
      rows.length !== 1 ||
      a.state !== "bound" ||
      !a.engine_resource_id ||
      ref.handle?.id !== a.engine_resource_id
    )
      throw new Error("E2B report unavailable");
    const lease = await this.e2b?.leases.tryShared(ref.deviceId, worker.reportCap);
    if (!lease) throw new Error("E2B report lease unavailable");
    const call = linkSignals([signal, lease.signal]);
    call.deadline(Math.min(this.timeoutMs, DEVICE_REPORT_TIMEOUT_MS));
    try {
      const check = async () => {
        call.signal.throwIfAborted();
        if (!(await lease.renew())) throw new Error("Lost E2B report lease");
      };
      const key = {
        orgId: ref.orgId,
        deviceId: ref.deviceId,
        instanceId: a.engine_resource_id,
        allocationId: a.allocation_id,
      };
      const report = await untilAborted(
        worker.report(key, WORKER_AUTHORITY, call.signal, check),
        call.signal,
      );
      call.signal.throwIfAborted();
      return await this.store("device-e2b", ref, parseDeviceReport(report), {
        id: a.allocation_id,
        generation: a.instance_generation,
        signal: call.signal,
      });
    } finally {
      call.dispose();
      await lease.release();
    }
  }

  private async ask(
    entry: DeviceProviderEntry,
    ref: DeviceRef,
    signal: AbortSignal,
  ): Promise<DeviceReport> {
    // abort-any(rare): once per device report refresh at a lifecycle step
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    return parseDeviceReport(await untilAborted(entry.impl.report(ref, bounded), bounded));
  }

  /** Resolve the handle and commit the report before an exclusive lifecycle writer can enter. */
  private async readAndStore(
    entry: DeviceProviderEntry,
    device: DeviceRef | Pick<DeviceRef, "deviceId" | "orgId">,
    signal: AbortSignal,
    held?: SandboxLease,
    report?: ConnectionReport,
  ): Promise<{ changed: boolean; published: boolean }> {
    const { deviceId, orgId } = device;
    const isolated = this.providers.isolatedReport(entry);
    if (report && !isolated) throw new Error("Connection refused");
    const acquiredResult =
      isolated && !held ? await this.acquireReportLease(deviceId, signal, report) : undefined;
    if (acquiredResult?.deferred) return { changed: false, published: false };
    const acquired = acquiredResult?.lease;
    const lease = held ?? acquired;
    if (isolated && !lease) throw sandboxBusy();
    try {
      if (report?.socket.pendingConsent()) {
        report.socket.deferReport();
        throw sandboxBusy();
      }
      const ref =
        "handle" in device ? device : await this.currentRef(entry.plugin, orgId, deviceId);
      // abort-any(rare): one bounded provider call per device report
      const lifetime = AbortSignal.any([
        signal,
        AbortSignal.timeout(this.timeoutMs),
        ...(lease ? [lease.signal] : []),
      ]);
      lifetime.throwIfAborted();
      const answer = await this.fetchReport(entry, ref, isolated, lease, report, lifetime);
      lifetime.throwIfAborted();
      const parsed = parseDeviceReport(answer);
      if (!report) return await this.store(entry.plugin, ref, parsed, undefined, lease?.signal);
      return await this.storeConfirmedReport(entry.plugin, ref, parsed, report, lifetime);
    } finally {
      await this.releaseReportLease(deviceId, acquired);
    }
  }

  private async acquireReportLease(
    deviceId: string,
    signal: AbortSignal,
    report?: ConnectionReport,
  ): Promise<{ lease: SandboxLease | null; deferred: boolean }> {
    // Create and resume lend their exclusive lease. Standalone reports share the command cap.
    // Only a host-minted connection report can borrow one slot above the
    // ordinary command cap. Exclusive leases and pending writers still win.
    const cap = this.config.get().sandbox.maxConcurrentCommands;
    if (!report) return { lease: await this.leases.tryShared(deviceId, cap), deferred: false };
    if (!report.socket.ready()) {
      // A lifecycle writer may itself need ready. Leave the stored report
      // untouched and let the gateway perform this read after the handshake.
      const lease = await this.leases.tryShared(deviceId, cap + 1);
      if (!lease) {
        signal.throwIfAborted();
        report.socket.deferReport();
        return { lease: null, deferred: true };
      }
      return { lease, deferred: false };
    }
    try {
      const lease = await this.leases.acquireShared(deviceId, cap + 1, signal, this.timeoutMs);
      return { lease, deferred: false };
    } catch (error) {
      // The host sees the cause before the control codec erases it.
      // Keep a long writer ahead of readers, even across wait windows.
      if (error instanceof ApiError && error.code === "sandbox.busy" && !signal.aborted) {
        report.socket.deferReport();
      }
      throw error;
    }
  }

  private async fetchReport(
    entry: DeviceProviderEntry,
    ref: DeviceRef,
    isolated:
      | ((ref: DeviceRef, lease: SandboxLease, signal: AbortSignal) => Promise<DeviceReport>)
      | undefined,
    lease: SandboxLease | null | undefined,
    report: ConnectionReport | undefined,
    lifetime: AbortSignal,
  ): Promise<DeviceReport> {
    if (isolated && lease) {
      const answer = await untilAborted(
        report ? report.read(ref, lifetime) : isolated(ref, lease, lifetime),
        lifetime,
      );
      if (!(await this.leases.holderLive(ref.deviceId, lease.token))) {
        throw new SandboxLockLostError(ref.deviceId);
      }
      return answer;
    }
    return untilAborted(entry.impl.report(ref, lifetime), lifetime);
  }

  private async storeConfirmedReport(
    plugin: string,
    ref: DeviceRef,
    parsed: DeviceReport,
    report: ConnectionReport,
    lifetime: AbortSignal,
  ): Promise<{ changed: boolean; published: boolean }> {
    // Retry only the transaction, never the report RPC. All attempts share
    // the original lifetime. Reauthorization can borrow a DB connection.
    let backoff = 10;
    for (;;) {
      lifetime.throwIfAborted();
      if (!(await untilAborted(report.confirm(), lifetime))) {
        throw new Error("Connection refused");
      }
      try {
        return await this.store(plugin, ref, parsed, undefined, lifetime, report.canCommit);
      } catch (error) {
        if (!(error instanceof ReconfirmConnection)) throw error;
        await delay(backoff, undefined, { signal: lifetime });
        backoff = Math.min(250, backoff * 2);
      }
    }
  }

  private async releaseReportLease(
    deviceId: string,
    acquired: SandboxLease | null | undefined,
  ): Promise<void> {
    if (!acquired) return;
    try {
      await acquired.release();
    } catch (err) {
      this.log.warn("cannot release the device report lease", { deviceId, err });
    }
  }

  private async currentRef(plugin: string, orgId: string, deviceId: string): Promise<DeviceRef> {
    const instance = await this.db
      .selectFrom("device_instances")
      .select("handle")
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("provider", "=", plugin)
      .executeTakeFirst();
    return { deviceId, orgId, handle: (instance?.handle ?? null) as SandboxHandle | null };
  }

  /**
   * Writes the answer on the device if it is live and bound to `plugin`, under the row lock and
   * then the device authority writer lock, so two stores of one device compare against each
   * other's writes, never against the same old value.
   * `changed`: the revision differs from the stored one; `published`: a stored revision was
   * replaced, so the device authority change was published in this transaction.
   */
  @Transactional()
  private async store(
    plugin: string,
    ref: DeviceRef,
    answer: DeviceReport,
    pin?: { id: string; generation: string; signal: AbortSignal },
    leaseSignal?: AbortSignal,
    canCommit?: ConnectionReport["canCommit"],
  ): Promise<{ changed: boolean; published: boolean }> {
    const subject = { orgId: ref.orgId, deviceId: ref.deviceId };
    const row = await this.db
      .selectFrom("devices")
      .select("report")
      .where("id", "=", ref.deviceId)
      .where("org_id", "=", ref.orgId)
      .where("provider", "=", plugin)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    // deleted, or bound to another provider than the one that answered: nothing is written
    if (!row) return { changed: false, published: false };
    // the device row first, then the device authority writer: the order of the device writers
    // (`DevicesService` removal and network)
    await this.ceilings.lock(subject, "device");
    if (pin) {
      pin.signal.throwIfAborted();
      await this.db
        .selectFrom("device_provider_allocations")
        .select("allocation_id")
        .where("org_id", "=", ref.orgId)
        .where("device_id", "=", ref.deviceId)
        .where("provider", "=", "device-e2b")
        .where("state", "=", "bound")
        .where("allocation_id", "=", pin.id)
        .where("instance_generation", "=", pin.generation)
        .where("engine_resource_id", "=", ref.handle?.id ?? "")
        .forShare()
        .executeTakeFirstOrThrow();
      pin.signal.throwIfAborted();
    }
    // The lease may have expired while waiting for the connection or either lock.
    const verdict = await canCommit?.();
    if (verdict === "reconfirm") throw new ReconfirmConnection();
    if (verdict === false) throw new Error("Connection refused");
    leaseSignal?.throwIfAborted();
    const report = answer;
    await this.db
      .updateTable("devices")
      .set({ report: JSON.stringify(report), report_at: sql<Date>`now()` })
      .where("id", "=", ref.deviceId)
      .where("org_id", "=", ref.orgId)
      .execute();
    const before = storedRevision(row.report);
    const changed = before !== report.revision;
    if (!changed || before === null) return { changed, published: false };
    await this.ceilings.publishLocked(subject, "device", false, false);
    return { changed, published: true };
  }

  /** Logs a refresh failure, at most once per device per hour (a Redis key with a TTL). */
  private async noteFailure(
    entry: DeviceProviderEntry,
    deviceId: string,
    stage: "fetch" | "store",
    err: unknown,
  ) {
    let first = true;
    try {
      first = await this.locks.lease(failureLogKey(deviceId), "1", FAILURE_LOG_WINDOW_MS);
    } catch {
      // Redis unavailable: log anyway rather than hiding it
    }
    if (first)
      this.log.warn("cannot refresh the device report; the stored one is kept", {
        deviceId,
        provider: entry.plugin,
        ...(entry.plugin === "device-e2b" ? { stage } : { err }),
      });
  }
}
