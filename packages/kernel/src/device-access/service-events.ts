import {
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_ID_RE,
  type DeviceAccessCtx,
} from "@capybara-hq/plugin-sdk";
import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { Job, Worker } from "bullmq";
import { sql } from "kysely";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionHost } from "../extensions/host.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { runJob } from "../infra/queue/run-job.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { withServiceEventAttempt } from "./service-event-attempt.js";
import { SERVICE_EVENTS_BACKEND } from "./token.js";

/** The queue of device service event deliveries (one consumer, {@link ServiceEventProcessor}). */
export const SERVICE_EVENTS_QUEUE = "cap-device-service-events";
/** The job name of a delivery (registered in `infra/outbox/registry.ts`). */
export const SERVICE_EVENTS_JOB = "device-service-events";
/** The sweep of delivered events (scheduler key and lock; no `:`). */
export const SERVICE_EVENTS_SWEEP_JOB = "device-service-events-sweep";
/** Delivered events are kept this long, then deleted by the sweep. */
export const SERVICE_EVENTS_RETAIN_DAYS = 7;
/** One handler call's time limit. */
export const SERVICE_EVENT_HANDLER_TIMEOUT_MS = 30_000;

/** Concurrent deliveries per worker replica (a job whose service is busy ends at once). */
const DELIVERY_CONCURRENCY = 4;
/** The lifetime of a delivery lock without renewal (renewed while held). */
const DELIVERY_LOCK_TTL_MS = 30_000;
/** Undelivered events read per round of a delivery. */
const DELIVERY_BATCH = 100;
/** Delivered events deleted per statement of the sweep. */
const SWEEP_BATCH = 5_000;
/** Stalled services owed again per sweep (the next sweep takes the rest). */
const STALL_BATCH = 1_000;
/**
 * How old a service's first undelivered event may get before the sweep owes its delivery again:
 * past the delivery job's retries (about 17 minutes) only for an event whose retries ran out, but
 * a job that is still retrying is owed under another id and simply takes the lock in turn.
 */
export const SERVICE_EVENTS_STALL_MS = 5 * 60_000;

/** The handler an extension registers with `ctx.deviceAccess.onServiceEvent`. */
export type ServiceEventHandler = Parameters<DeviceAccessCtx["onServiceEvent"]>[1];

/** The data of a {@link SERVICE_EVENTS_JOB}: one service's events (`orgId` scopes the job). */
export interface ServiceEventsJobData {
  orgId: string;
  deviceId: string;
  extension: string;
  service: string;
}

/**
 * The deterministic job id of the delivery owed by the event `seq` (no `:`; device ids, extension
 * names and service names carry none). One id per event, not per service: a job of the service
 * that is already running would swallow an add of its own id, and the event stored after its last
 * read would wait for the next one. Deliveries of one service take its lock in turn.
 */
export const serviceEventsJobId = (d: ServiceEventsJobData, seq: number): string =>
  `dse-${d.deviceId}-${d.extension}-${d.service}-${seq}`;

/** The delivery lock of one service (no `:`; `LockService` adds its prefix). */
const deliveryLockKey = (d: ServiceEventsJobData): string =>
  `service-events-${d.deviceId}-${d.extension}-${d.service}`;

/** What `ctx.devices.serviceEvent` reports (the provider is told the event was stored or not). */
export type ServiceEventOutcome = "stored" | "dropped" | "not-served";

/** One event as `ctx.devices.serviceEvent` passes it (validated by {@link ServiceEvents.record}). */
export interface ServiceEventInput {
  deviceId: string;
  /** The provider's service id, `<extension>.<service>`. */
  service: string;
  seq: number;
  body: Uint8Array;
}

/** What `ctx.devices.serviceEvent` calls through (`ServiceEvents`), found at the time of use. */
export type ServiceEventsBackend = Pick<ServiceEvents, "record">;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Device service events (local agents spec, Part 1): a host service on a personal machine emits
 * events; its provider reports each one ({@link record}, `ctx.devices.serviceEvent`) and the
 * kernel delivers it to the extension's `ctx.deviceAccess.onServiceEvent` handler, at least once,
 * in `seq` order per (device, extension, service).
 *
 * - **Store** ({@link record}, any role: the provider's dial-in handler runs on the gateway): the
 *   device must be bound to the reporting provider and the service must be a host service the
 *   kernel placed there (`device_host_services`) or one it already delivered events of there (a
 *   delivery cursor, `device_service_event_cursors`: the events a stopped service sent before its
 *   stop still arrive); the row is inserted (a seq stored before is a no-op) with an outbox job
 *   owed in the same transaction, so the provider acks the machine only once both are committed.
 * - **Deliver** ({@link deliver}, worker role): under the service's lock, the undelivered rows in
 *   `seq` order go to the handler of the extension's instance loaded here, each marked delivered
 *   once it resolved. The first failure fails the job (BullMQ retries it) and the events after it
 *   wait. An extension not enabled in the org, or loaded without a handler for the service, drops
 *   the event with a log line; an extension not loaded on this replica fails the job (another
 *   replica or a later attempt has it).
 * - **Sweep** ({@link ServiceEventSweepJob}): delivered rows older than
 *   {@link SERVICE_EVENTS_RETAIN_DAYS} days are deleted.
 */
@Injectable()
export class ServiceEvents {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(LockService) private readonly locks: Pick<LockService, "acquire">,
    /** The extension's instance loaded on this replica, and its handlers. */
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "current">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  /**
   * Stores one event `provider` reported and owes its delivery. Throws a `TypeError` for a
   * malformed event (seqs start at 1); `not-served` when the device is not bound to `provider`;
   * `dropped` (logged) when the service is not a host service the kernel placed on the device and
   * none of its events was ever delivered there (an event of a service stopped since, still in
   * flight or resent on a reconnect, is stored: the device numbered it, and dropping it would hold
   * the service's next start behind the hole).
   */
  async record(provider: string, e: ServiceEventInput): Promise<ServiceEventOutcome> {
    if (typeof e?.deviceId !== "string" || e.deviceId === "")
      throw new TypeError("serviceEvent deviceId must be a device id");
    if (typeof e.service !== "string" || !DEVICE_SERVICE_ID_RE.test(e.service))
      throw new TypeError("serviceEvent service must be the service id <extension>.<service>");
    if (!Number.isSafeInteger(e.seq) || e.seq < 1)
      throw new TypeError("serviceEvent seq must be a positive safe integer (seqs start at 1)");
    if (!(e.body instanceof Uint8Array))
      throw new TypeError("serviceEvent body must be a Uint8Array");
    if (e.body.byteLength > DEVICE_SERVICE_EVENT_MAX_BODY)
      throw new TypeError(
        `serviceEvent body of ${e.body.byteLength} bytes exceeds ${DEVICE_SERVICE_EVENT_MAX_BODY} bytes`,
      );
    // copied now: what is stored is what was checked
    const body = Buffer.from(e.body);
    const dot = e.service.indexOf(".");
    const extension = e.service.slice(0, dot);
    const service = e.service.slice(dot + 1);
    // org-filter: the device's org is what this lookup finds (the provider's report names only
    // the device); the reporting provider must serve it
    const device = await asPlatform("resolve a reported device's org", () =>
      this.kdb.db
        .selectFrom("devices")
        .select(["org_id", "provider"])
        .where("id", "=", e.deviceId)
        .executeTakeFirst(),
    );
    if (!device || device.provider !== provider) return "not-served";
    const data: ServiceEventsJobData = {
      orgId: device.org_id,
      deviceId: e.deviceId,
      extension,
      service,
    };
    const stored = await withOrgScope(device.org_id, () => this.store(data, e.seq, body));
    if (!stored) {
      this.log.warn("device service event dropped: no host service of the kind runs there", {
        deviceId: e.deviceId,
        extension,
        service,
        seq: e.seq,
      });
      return "dropped";
    }
    return "stored";
  }

  /**
   * The insert and its owed delivery, in one transaction; false when the service is neither placed
   * on the device nor known there by a delivery cursor (it never ran there as a host service).
   */
  @Transactional()
  private async store(d: ServiceEventsJobData, seq: number, body: Buffer): Promise<boolean> {
    // Serialize new rows even before the service has a cursor. Delivery can only free capacity.
    await this.kdb.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("id", "=", d.deviceId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const placed = await this.kdb.db
      .selectFrom("device_host_services")
      .select("service")
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .executeTakeFirst();
    const cursor = await this.kdb.db
      .selectFrom("device_service_event_cursors")
      .select("delivered_seq")
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .executeTakeFirst();
    // a stopped service's events (its placement is gone) are kept once it delivered there
    if (!placed && !cursor) return false;
    const inserted = await this.kdb.db
      .insertInto("device_service_events")
      .values({
        org_id: d.orgId,
        device_id: d.deviceId,
        extension: d.extension,
        service: d.service,
        seq,
        body,
      })
      .onConflict((oc) => oc.columns(["device_id", "extension", "service", "seq"]).doNothing())
      .executeTakeFirst();
    const isNew = Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0;
    // Throw inside the transaction so the device receives no acknowledgement. Existing
    // sequences still recover their delivery job when a previous acknowledgement was lost.
    if (isNew) {
      if (seq - Number(cursor?.delivered_seq ?? 0) > 4096)
        throw new RangeError("Device service event sequence exceeds the delivery window");
      const usage = await this.kdb.db
        .selectFrom("device_service_events")
        .select([
          sql<string>`count(*)`.as("rows"),
          sql<string>`sum(octet_length(body))`.as("bytes"),
        ])
        .where("org_id", "=", d.orgId)
        .where("device_id", "=", d.deviceId)
        .where("extension", "=", d.extension)
        .where("service", "=", d.service)
        .where("delivered_at", "is", null)
        .executeTakeFirstOrThrow();
      if (Number(usage.rows) > 1024 || Number(usage.bytes) > 16 * 1024 * 1024)
        throw new RangeError("Device service event backlog is full. Retry after delivery.");
    }
    if (isNew && cursor && seq <= Number(cursor.delivered_seq))
      // a new event behind the cursor (late after a gap was skipped, or a device directory
      // restored from an older copy) is marked delivered without a handler call
      this.log.warn("device service event seq at or below the delivered cursor; not delivered", {
        deviceId: d.deviceId,
        extension: d.extension,
        service: d.service,
        seq,
        cursor: Number(cursor.delivered_seq),
      });
    if (!isNew) {
      // a resend is the same event; another body under a stored seq breaks the seq contract
      const kept = await this.kdb.db
        .selectFrom("device_service_events")
        .select("body")
        .where("org_id", "=", d.orgId)
        .where("device_id", "=", d.deviceId)
        .where("extension", "=", d.extension)
        .where("service", "=", d.service)
        .where("seq", "=", String(seq))
        .executeTakeFirst();
      if (kept && !kept.body.equals(body))
        this.log.warn(
          "device service event seq stored before with another body; the first is kept",
          {
            deviceId: d.deviceId,
            extension: d.extension,
            service: d.service,
            seq,
          },
        );
    }
    // owed again for a seq stored before: a delivery whose retries ran out resumes with it
    await this.outbox.add({
      queue: SERVICE_EVENTS_QUEUE,
      name: SERVICE_EVENTS_JOB,
      jobId: serviceEventsJobId(d, seq),
      data: d,
      orgId: d.orgId,
    });
    return true;
  }

  /**
   * One delivery job (the consumer {@link ServiceEventProcessor} calls it, in the job's org
   * scope). Order per service: the seqs right after the service's cursor (the last seq delivered,
   * `device_service_event_cursors`, 0 before the first: seqs start at 1) go out in turn. A gap (a
   * seq not stored yet: the device resends what it was not acked for) holds the delivery, at most
   * {@link SERVICE_EVENTS_STALL_MS} after the event behind it was stored; then the missing seqs are
   * skipped with a warning (the sweep owes the held delivery again). A seq at or below the cursor
   * is a duplicate: marked delivered without a call.
   *
   * The service's lock is only tried, never waited for: a busy lock ends the job at once (no
   * worker slot waits). The holder reads until nothing is deliverable, and after releasing the
   * lock checks once more and owes a `-tail` job when an event stored meanwhile became deliverable.
   */
  async deliver(d: ServiceEventsJobData, stop: AbortSignal): Promise<void> {
    const lock = await this.locks.acquire(deliveryLockKey(d), {
      ttlMs: DELIVERY_LOCK_TTL_MS,
      waitMs: 0,
      signal: stop,
    });
    // the holder delivers this job's event too, or owes the tail that does
    if (!lock) return;
    // the processor's stop outlives this job: a linked signal, detached in the finally
    const job = linkSignals([stop, lock.lost]);
    try {
      const signal = job.signal;
      let cursor = await this.cursorOf(d);
      for (;;) {
        signal.throwIfAborted();
        const rows = await this.undelivered(d, DELIVERY_BATCH);
        if (rows.length === 0) break;
        let held = false;
        for (const row of rows) {
          signal.throwIfAborted();
          const seq = Number(row.seq);
          if (seq <= cursor) {
            // the same event stored again under its seq after the cursor passed it
            await this.markDelivered(d, seq);
            continue;
          }
          if (seq > cursor + 1) {
            if (!gapExpired(row.created_at)) {
              this.log.info("device service events wait for a missing seq", {
                deviceId: d.deviceId,
                extension: d.extension,
                service: d.service,
                missing: cursor + 1,
                next: seq,
              });
              held = true;
              break;
            }
            this.log.warn(`device service events skipped missing seqs ${cursor + 1}..${seq - 1}`, {
              deviceId: d.deviceId,
              extension: d.extension,
              service: d.service,
              from: cursor + 1,
              to: seq - 1,
            });
          }
          await this.deliverOne(d, seq, row.body, signal);
          cursor = seq;
        }
        if (held) break;
      }
    } finally {
      job.dispose();
      await lock.release();
    }
    await this.oweTailIfDeliverable(d);
  }

  /**
   * After the lock is released: when the service's first undelivered event can go now (an event
   * stored while the holder was past its last read, whose own job found the lock busy), owes one
   * tail delivery for it.
   */
  private async oweTailIfDeliverable(d: ServiceEventsJobData): Promise<void> {
    const [first] = await this.undelivered(d, 1);
    if (!first) return;
    const seq = Number(first.seq);
    const cursor = await this.cursorOf(d);
    if (seq > cursor + 1 && !gapExpired(first.created_at)) return;
    await this.oweTail(d, seq);
  }

  @Transactional()
  private async oweTail(d: ServiceEventsJobData, seq: number): Promise<void> {
    await this.outbox.add({
      queue: SERVICE_EVENTS_QUEUE,
      name: SERVICE_EVENTS_JOB,
      jobId: `${serviceEventsJobId(d, seq)}-tail`,
      data: d,
      orgId: d.orgId,
    });
  }

  /** The service's undelivered events in seq order (at most `limit`). */
  private undelivered(d: ServiceEventsJobData, limit: number) {
    return this.kdb.db
      .selectFrom("device_service_events")
      .select(["seq", "body", "created_at"])
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .where("delivered_at", "is", null)
      .orderBy("seq")
      .limit(limit)
      .execute();
  }

  /** The last seq delivered for the service (0 before the first). */
  private async cursorOf(d: ServiceEventsJobData): Promise<number> {
    const row = await this.kdb.db
      .selectFrom("device_service_event_cursors")
      .select("delivered_seq")
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .executeTakeFirst();
    return row ? Number(row.delivered_seq) : 0;
  }

  /**
   * Owes the delivery again of every service whose first undelivered event is older than
   * {@link SERVICE_EVENTS_STALL_MS} (its job ran out of retries, or a gap holds it), under a fresh
   * id per stall window; logs a stall once (`stalled_at`). Returns the services owed again.
   */
  async resumeStalled(signal?: AbortSignal): Promise<number> {
    // org-filter: deployment-wide scan for stalled deliveries, in every org; each one is owed
    // again in its own org's scope
    const stalled = await asPlatform("find stalled device service event deliveries", () =>
      this.kdb.db
        .selectFrom("device_service_events")
        .distinctOn(["org_id", "device_id", "extension", "service"])
        .select(["org_id", "device_id", "extension", "service", "seq", "stalled_at"])
        .where("delivered_at", "is", null)
        .where(
          "created_at",
          "<",
          sql<Date>`now() - make_interval(secs => ${SERVICE_EVENTS_STALL_MS / 1000})`,
        )
        .orderBy("org_id")
        .orderBy("device_id")
        .orderBy("extension")
        .orderBy("service")
        .orderBy("seq")
        .limit(STALL_BATCH)
        .execute(),
    );
    const windowId = Math.floor(Date.now() / SERVICE_EVENTS_STALL_MS);
    for (const r of stalled) {
      signal?.throwIfAborted();
      const d: ServiceEventsJobData = {
        orgId: r.org_id,
        deviceId: r.device_id,
        extension: r.extension,
        service: r.service,
      };
      const seq = Number(r.seq);
      const first = await withOrgScope(d.orgId, () => this.oweAgain(d, seq, windowId));
      if (first)
        this.log.warn("device service event delivery stalled; owed again", {
          deviceId: d.deviceId,
          extension: d.extension,
          service: d.service,
          seq,
        });
    }
    return stalled.length;
  }

  /** The stalled delivery owed again; true when the stall of `seq` was not noted before. */
  @Transactional()
  private async oweAgain(d: ServiceEventsJobData, seq: number, windowId: number): Promise<boolean> {
    const noted = await this.kdb.db
      .updateTable("device_service_events")
      .set({ stalled_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .where("seq", "=", String(seq))
      .where("stalled_at", "is", null)
      .executeTakeFirst();
    await this.outbox.add({
      queue: SERVICE_EVENTS_QUEUE,
      name: SERVICE_EVENTS_JOB,
      jobId: `${serviceEventsJobId(d, seq)}-stall${windowId}`,
      data: d,
      orgId: d.orgId,
    });
    return Number(noted.numUpdatedRows) > 0;
  }

  /** One event: to the handler, or dropped with a log line; then marked delivered. */
  private async deliverOne(
    d: ServiceEventsJobData,
    seq: number,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<void> {
    const fields = { deviceId: d.deviceId, extension: d.extension, service: d.service, seq };
    if (!(await isExtensionEnabled(this.kdb.db, d.orgId, d.extension))) {
      this.log.info("device service event dropped: the extension is not enabled in the org", {
        ...fields,
        orgId: d.orgId,
      });
      return this.markDelivered(d, seq);
    }
    const instance = this.host.current(d.extension);
    // another replica or a later attempt may have it loaded
    if (!instance) throw new Error(`extension ${d.extension} is not loaded on this replica`);
    const handler = instance.serviceEventHandlers.get(d.service);
    if (!handler) {
      // A handler withdrawn by a revocation (the host key or the device realm): the service is
      // stopped and a later grant means a new start, so the event has no consumer. Say so
      // rather than "no handler"; an unconfirmed grant retries (fail closed).
      const grant = await instance.owedEffectGrant(`${DEVICE_HOST_KEY_PREFIX}${d.service}`);
      if (grant === "unconfirmed")
        throw new Error(`the grant of ${d.extension} cannot be confirmed now`);
      if (grant === "revoked") {
        this.log.info(
          "device service event dropped: the host service permission was revoked",
          fields,
        );
        return this.markDelivered(d, seq);
      }
      this.log.warn("device service event dropped: the extension registered no handler", fields);
      return this.markDelivered(d, seq);
    }
    const accountId = await this.ownerOf(d);
    if (accountId === undefined) {
      this.log.info("device service event dropped: the device is gone", fields);
      return this.markDelivered(d, seq);
    }
    const event = {
      orgId: d.orgId,
      deviceId: d.deviceId,
      accountId,
      body: new Uint8Array(body),
      seq,
    };
    // Withdrawal ends this attempt without advancing its cursor, so delivery can retry. An
    // in-process callback has no signal and may still finish, but lease checks refuse its
    // withdrawn authority; an isolated one ends with the attempt (`serviceEventAttemptSignal`).
    await instance.inflight.run(signal, (s) => callWithin(() => handler(event), s), [
      `${DEVICE_HOST_KEY_PREFIX}${d.service}`,
    ]);
    await this.markDelivered(d, seq);
  }

  /** The device's owner (the person the host service runs for); undefined when it is gone. */
  private async ownerOf(d: ServiceEventsJobData): Promise<string | undefined> {
    const row = await this.kdb.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("org_id", "=", d.orgId)
      .where("id", "=", d.deviceId)
      .executeTakeFirst();
    return row?.owner_account_id;
  }

  /**
   * Marks the event delivered and moves the service's cursor to it, in one transaction.
   *
   * Lock order: `devices` (`FOR KEY SHARE`), then `device_service_events`, then
   * `device_service_event_cursors`, matching `DELETE FROM devices` (cascade order from migration
   * 0223) and `AccountDeviceCleanup.batch`. Taking `FOR KEY SHARE` on `devices` first prevents a
   * deadlock when inserting a new cursor row (whose foreign key check locks `devices`), and
   * updating `device_service_events` before `device_service_event_cursors` prevents a deadlock
   * against the cascade order when updating an existing cursor.
   */
  @Transactional()
  private async markDelivered(d: ServiceEventsJobData, seq: number): Promise<void> {
    const device = await this.kdb.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("id", "=", d.deviceId)
      .forKeyShare()
      .executeTakeFirst();
    if (!device) return;
    await this.kdb.db
      .updateTable("device_service_events")
      .set({ delivered_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .where("seq", "=", String(seq))
      .where("delivered_at", "is", null)
      .execute();
    await this.kdb.db
      .insertInto("device_service_event_cursors")
      .values({
        org_id: d.orgId,
        device_id: d.deviceId,
        extension: d.extension,
        service: d.service,
        delivered_seq: seq,
      })
      .onConflict((oc) =>
        oc.columns(["device_id", "extension", "service"]).doUpdateSet({
          delivered_seq: sql`GREATEST(device_service_event_cursors.delivered_seq, excluded.delivered_seq)`,
          updated_at: sql`now()`,
        }),
      )
      .execute();
  }

  /** A job failed (the worker's `failed` event): a retry warns, the last attempt logs an error. */
  onFailed(j: Job<ServiceEventsJobData> | undefined, err: Error): void {
    if (!j) return;
    const fields = {
      jobId: j.id,
      deviceId: j.data.deviceId,
      extension: j.data.extension,
      service: j.data.service,
      attempt: j.attemptsMade,
      error: errMsg(err),
    };
    if (j.attemptsMade >= (j.opts.attempts ?? 1))
      this.log.error(
        "device service event delivery failed on its last attempt; the sweep owes it again",
        fields,
      );
    else this.log.warn("device service event delivery failed; retrying", fields);
  }
}

/** Whether a gap held before the event stored at `createdAt` has been waited out. */
const gapExpired = (createdAt: Date): boolean =>
  Date.now() - new Date(createdAt).getTime() >= SERVICE_EVENTS_STALL_MS;

/** Runs `fn`, rejecting after {@link SERVICE_EVENT_HANDLER_TIMEOUT_MS} or when `signal` aborts. */
export async function callWithin(fn: () => Promise<void>, signal: AbortSignal): Promise<void> {
  // a linked signal with a cleared deadline: nothing stays on `signal` (the instance's) after the call
  const bounded = linkSignals([signal]);
  bounded.deadline(SERVICE_EVENT_HANDLER_TIMEOUT_MS);
  const limit = bounded.signal;
  limit.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(limit.reason);
    limit.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    await Promise.race([Promise.resolve().then(() => withServiceEventAttempt(limit, fn)), aborted]);
  } finally {
    limit.removeEventListener("abort", onAbort);
    bounded.dispose();
  }
}

/**
 * The consumer of {@link SERVICE_EVENTS_QUEUE}: {@link ServiceEvents.deliver}. Worker role only
 * (`DeviceServiceEventWorkersModule`); built with `autorun: false`, started by the worker role
 * after the extensions loaded (their handlers are registered at setup).
 */
@Injectable()
@Processor(SERVICE_EVENTS_QUEUE, { autorun: false, concurrency: DELIVERY_CONCURRENCY })
export class ServiceEventProcessor extends WorkerHost<Worker<ServiceEventsJobData>> {
  private readonly stopping = new AbortController();

  constructor(
    @Inject(ServiceEvents) private readonly events: ServiceEvents,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "error">,
  ) {
    super();
  }

  async process(job: Job<ServiceEventsJobData>): Promise<void> {
    // the queue's only job; anything else (a malformed add) is never run without its org
    const d = job.data as Partial<ServiceEventsJobData> | undefined;
    if (
      job.name !== SERVICE_EVENTS_JOB ||
      [d?.orgId, d?.deviceId, d?.extension, d?.service].some((v) => typeof v !== "string" || !v)
    ) {
      this.log.error("device service event job ignored: not a delivery", {
        jobId: job.id,
        name: job.name,
      });
      return;
    }
    return runJob(SERVICE_EVENTS_QUEUE, job, () =>
      this.events.deliver(job.data, this.stopping.signal),
    );
  }

  /** Starts consuming (worker role, after the extensions loaded). */
  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  /** Aborts the handler calls in flight (retried) and closes the worker. */
  async close(): Promise<void> {
    this.stopping.abort(new Error("replica stopping"));
    await this.worker.close();
  }

  @OnWorkerEvent("failed")
  failed(job: Job<ServiceEventsJobData> | undefined, err: Error): void {
    this.events.onFailed(job, err);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("device service event worker error", { err });
  }
}

/**
 * The device service event sweep, every 5 minutes (a `@LockedCron`, once per tick across
 * replicas, under `WorkerModule`): owes again the deliveries that stalled
 * ({@link ServiceEvents.resumeStalled}: a job whose retries ran out leaves its events undelivered
 * until something owes a delivery of the service again), then deletes delivered events older
 * than {@link SERVICE_EVENTS_RETAIN_DAYS} days, in batches.
 */
@Injectable()
export class ServiceEventSweepJob {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ServiceEvents) private readonly events: Pick<ServiceEvents, "resumeStalled">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("*/5 * * * *", { name: SERVICE_EVENTS_SWEEP_JOB })
  async sweep(signal?: AbortSignal): Promise<void> {
    const r = await this.runOnce(signal);
    if (r.deleted > 0)
      this.log.info("delivered device service events deleted", { count: r.deleted });
  }

  /** One sweep (the test seam): the stalled services owed again and the rows deleted. */
  async runOnce(signal?: AbortSignal): Promise<{ resumed: number; deleted: number }> {
    const resumed = await this.events.resumeStalled(signal);
    return { resumed, deleted: await this.deleteDelivered(signal) };
  }

  private async deleteDelivered(signal?: AbortSignal): Promise<number> {
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const n = await asPlatform("sweep delivered device service events", async () => {
        // org-filter: deployment-wide sweep of delivered events past their retention, in every org
        const r = await sql`
          DELETE FROM capybara.device_service_events
          WHERE ctid IN (
            SELECT ctid FROM capybara.device_service_events
            WHERE delivered_at IS NOT NULL
              AND delivered_at < now() - make_interval(days => ${SERVICE_EVENTS_RETAIN_DAYS})
            LIMIT ${SWEEP_BATCH}
          )`.execute(this.kdb.db);
        return Number(r.numAffectedRows ?? 0);
      });
      total += n;
      if (n < SWEEP_BATCH) return total;
    }
  }
}

const SERVICE_EVENTS_QUEUE_MODULE = QueueModule.registerQueue(SERVICE_EVENTS_QUEUE);

/**
 * Device service events on every role: storing them (`ctx.devices.serviceEvent`, found by the
 * extension host at the time of use through {@link SERVICE_EVENTS_BACKEND}) and the queue the
 * outbox adds their deliveries to.
 */
@Module({
  imports: [ExtensionsModule, SERVICE_EVENTS_QUEUE_MODULE],
  providers: [ServiceEvents, { provide: SERVICE_EVENTS_BACKEND, useExisting: ServiceEvents }],
  exports: [ServiceEvents, SERVICE_EVENTS_BACKEND, SERVICE_EVENTS_QUEUE_MODULE],
})
export class DeviceServiceEventsModule {}

/** The deliveries' consumer and the sweep; imported only by the worker role (`WorkerModule`). */
@Module({
  imports: [DeviceServiceEventsModule],
  providers: [ServiceEventProcessor, ServiceEventSweepJob],
  exports: [ServiceEventProcessor],
})
export class DeviceServiceEventWorkersModule {}
