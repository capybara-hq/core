import {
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
import type { KernelLogger } from "../log.js";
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

/** Concurrent deliveries per worker replica (each holds its service's lock). */
const DELIVERY_CONCURRENCY = 4;
/** The lifetime of a delivery lock without renewal (renewed while held). */
const DELIVERY_LOCK_TTL_MS = 30_000;
/** How long a delivery waits for another delivery of the same service before it is retried. */
const DELIVERY_LOCK_WAIT_MS = 10_000;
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
 *   kernel placed there (`device_host_services`); the row is inserted (a seq stored before is a
 *   no-op) with an outbox job owed in the same transaction, so the provider acks the machine only
 *   once both are committed.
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
   * malformed event; `not-served` when the device is not bound to `provider`; `dropped` (logged)
   * when the service is not a host service the kernel placed on the device.
   */
  async record(provider: string, e: ServiceEventInput): Promise<ServiceEventOutcome> {
    if (typeof e?.deviceId !== "string" || e.deviceId === "")
      throw new TypeError("serviceEvent deviceId must be a device id");
    if (typeof e.service !== "string" || !DEVICE_SERVICE_ID_RE.test(e.service))
      throw new TypeError("serviceEvent service must be the service id <extension>.<service>");
    if (!Number.isSafeInteger(e.seq) || e.seq < 0)
      throw new TypeError("serviceEvent seq must be a non-negative safe integer");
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

  /** The insert and its owed delivery, in one transaction; false when no placement exists. */
  @Transactional()
  private async store(d: ServiceEventsJobData, seq: number, body: Buffer): Promise<boolean> {
    const placed = await this.kdb.db
      .selectFrom("device_host_services")
      .select("service")
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .executeTakeFirst();
    if (!placed) return false;
    await this.kdb.db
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
      .execute();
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
   * scope): the service's undelivered events in `seq` order, under the service's lock.
   */
  async deliver(d: ServiceEventsJobData, stop: AbortSignal): Promise<void> {
    // order per service: only the run of seqs right after the last delivered one goes out; a gap
    // (a seq the provider has not stored yet: the device resends what it was not acked for) stops
    // the delivery until the missing seq is stored and owes its own job
    const lock = await this.locks.acquire(deliveryLockKey(d), {
      ttlMs: DELIVERY_LOCK_TTL_MS,
      waitMs: DELIVERY_LOCK_WAIT_MS,
      signal: stop,
    });
    // the holder delivers this job's event too, or this job's retry does
    if (!lock) throw new Error("another delivery of the service's events runs; retried");
    try {
      const signal = AbortSignal.any([stop, lock.lost]);
      let last = await this.lastDelivered(d);
      for (;;) {
        signal.throwIfAborted();
        const rows = await this.kdb.db
          .selectFrom("device_service_events")
          .select(["seq", "body"])
          .where("org_id", "=", d.orgId)
          .where("device_id", "=", d.deviceId)
          .where("extension", "=", d.extension)
          .where("service", "=", d.service)
          .where("delivered_at", "is", null)
          .orderBy("seq")
          .limit(DELIVERY_BATCH)
          .execute();
        if (rows.length === 0) return;
        for (const row of rows) {
          signal.throwIfAborted();
          const seq = Number(row.seq);
          if (last !== undefined && seq > last + 1) {
            this.log.info("device service events wait for a missing seq", {
              deviceId: d.deviceId,
              extension: d.extension,
              service: d.service,
              missing: last + 1,
              next: seq,
            });
            return;
          }
          // a seq at or below the last delivered one comes only from a service that numbered its
          // events again from a lower seq (a restart): delivered, never held back forever
          if (last !== undefined && seq <= last)
            this.log.warn(
              "device service event below the last delivered seq; delivered as it came",
              {
                deviceId: d.deviceId,
                extension: d.extension,
                service: d.service,
                seq,
                last,
              },
            );
          await this.deliverOne(d, seq, row.body, signal);
          last = last === undefined ? seq : Math.max(last, seq);
        }
      }
    } finally {
      await lock.release();
    }
  }

  /** The highest delivered seq of the service still kept (undefined: none, the first goes). */
  private async lastDelivered(d: ServiceEventsJobData): Promise<number | undefined> {
    const row = await this.kdb.db
      .selectFrom("device_service_events")
      .select((eb) => eb.fn.max("seq").as("last"))
      .where("org_id", "=", d.orgId)
      .where("device_id", "=", d.deviceId)
      .where("extension", "=", d.extension)
      .where("service", "=", d.service)
      .where("delivered_at", "is not", null)
      .executeTakeFirst();
    return row?.last == null ? undefined : Number(row.last);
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
    await instance.inflight.run(signal, (s) => callWithin(() => handler(event), s));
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

  private async markDelivered(d: ServiceEventsJobData, seq: number): Promise<void> {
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

/** Runs `fn`, rejecting after {@link SERVICE_EVENT_HANDLER_TIMEOUT_MS} or when `signal` aborts. */
async function callWithin(fn: () => Promise<void>, signal: AbortSignal): Promise<void> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(SERVICE_EVENT_HANDLER_TIMEOUT_MS)]);
  limit.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(limit.reason);
    limit.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    await Promise.race([Promise.resolve().then(fn), aborted]);
  } finally {
    limit.removeEventListener("abort", onAbort);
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
