import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { resolveCapacity } from "../config/capacity-presets.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { FENCE_DEADLINE_MS, GRANT_EPOCH_POLL_MS } from "./grant-epoch.js";
import { CleanupOwners } from "./isolated/cleanup-guard.js";
import { PersonalStorageAdmission, releaseReservation } from "./isolated/storage-admission.js";
import { type PersonalStorageIdentity, STORAGE_PLUGIN, storagePin } from "./personal-storage.js";
import { StorageCleanupConsent } from "./storage-cleanup-consent.js";
import { CleanupFenceError } from "./storage-cleanup-policy.js";
import { listenForStorageFences } from "./storage-cleanup-watch.js";

@Injectable()
export class ProfileStore {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(StorageCleanupConsent) private readonly consent?: StorageCleanupConsent,
    @Inject(KernelConfigService) private readonly config?: KernelConfigService,
  ) {}

  cleanupCapacity() {
    if (!this.config) throw new CleanupFenceError();
    const limits = resolveCapacity(this.config.get().extensionHost.capacity);
    return Math.min(limits.callsPerLane, limits.standardStreamsPerLane);
  }
  watchCleanup() {
    if (!this.config) throw new CleanupFenceError();
    return listenForStorageFences(this.config);
  }

  async reserve(...args: Parameters<StorageCleanupConsent["reserve"]>) {
    if (!this.consent) throw new CleanupFenceError();
    return this.consent.reserve(...args);
  }

  private async lock(profile: string, batch: string | null) {
    const db = this.kdb.db;
    await sql`insert into capybara.extension_profile(profile,batch) values (${profile},${batch}) on conflict do nothing`.execute(
      db,
    );
    const row = (
      await sql<{
        profile: string;
        generation: string;
        batch: string | null;
      }>`select profile,generation,batch from capybara.extension_profile where singleton for update`.execute(
        db,
      )
    ).rows[0];
    if (!row) throw new Error("Missing deployment profile");
    await sql`select incarnation from capybara.extension_profile_leases order by incarnation for update`.execute(
      db,
    );
    await sql`delete from capybara.extension_profile_leases where expires_at<=clock_timestamp()`.execute(
      db,
    );
    return row;
  }

  /** Called inside the transaction that verified the batch and recorded its grants. */
  @Transactional()
  async approve(profile: string, batch: string) {
    const row = await this.lock(profile, batch);
    const db = this.kdb.db;
    if (row.profile !== profile) {
      if (
        (await sql`select 1 from capybara.extension_profile_leases limit 1`.execute(db)).rows.length
      )
        throw new Error("Stop all replicas and drain profile leases before switching");
      await sql`update capybara.extension_profile set generation=generation+1,profile=${profile},batch=${batch} where singleton`.execute(
        db,
      );
    } else if (row.batch !== batch) {
      await sql`update capybara.extension_profile set batch=${batch} where singleton`.execute(db);
    }
  }

  async acquire(profile: string, incarnation: string) {
    const generation = await this.tryAcquire(profile, incarnation);
    if (!generation) throw new CleanupFenceError();
    return generation;
  }

  @Transactional({ propagation: "requires_new" })
  private async tryAcquire(profile: string, incarnation: string) {
    // Match the install and the live grant under the same locks used by promotion.
    if (profile.startsWith("personal_storage:")) {
      if (!this.consent || !(await this.consent.checkReplica()).valid) return undefined;
      const pin = await storagePin();
      const sha512 = Buffer.from(pin.integrity.slice(7), "base64").toString("hex");
      const installed = (
        await sql<{ generation: number }>`select i.approved_generation as generation
from capybara.extension_installs i join capybara.extension_packages p on p.sha256=i.sha256 and p.name=i.name and p.version=i.version
where i.name=${STORAGE_PLUGIN} and i.required and i.source='bootstrap' and i.desired_state='enabled'
and i.version=${pin.version} and p.sha512=${sha512} and p.blob_store='pg'
and i.approved_version=i.version and i.approved_sha512=p.sha512 and i.candidate_version is null
for share of i`.execute(this.kdb.db)
      ).rows[0];
      if (!installed) throw new Error("Personal storage profile needs the reviewed installation");
      const match = await sql`select 1 from capybara.extension_revision_grants g
where g.plugin=${STORAGE_PLUGIN} and g.version=${pin.version} and g.sha512=${sha512} and g.generation=${installed.generation}
and g.personal_storage is not null and g.approval_scope='all' and g.state='approved' and g.realms='{}'::jsonb
and g.source in ('operator_config','operator_cli','review')
for share of g`.execute(this.kdb.db);
      if (!match.rows.length)
        throw new Error("Personal storage profile needs an approved required installation");
    }
    const row = await this.lock(profile, null);
    if (row.profile !== profile || (profile.startsWith("personal_storage:") && !row.batch))
      throw new Error("Deployment profile requires a matching bootstrap review");
    await sql`insert into capybara.extension_profile_leases values (${incarnation},${row.generation},clock_timestamp()+interval '10 seconds')`.execute(
      this.kdb.db,
    );
    return row.generation;
  }

  @Transactional()
  async renew(incarnation: string, generation: string, expected: string) {
    const db = this.kdb.db;
    const profile =
      await sql`select 1 from capybara.extension_profile where singleton and generation=${generation} and profile=${expected} for share`.execute(
        db,
      );
    if (!profile.rows.length) throw new Error("Deployment profile changed");
    const result =
      await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()+interval '10 seconds'
where incarnation=${incarnation} and generation=${generation} and expires_at>clock_timestamp() returning incarnation`.execute(
        db,
      );
    if (!result.rows.length) throw new Error("Deployment profile lease expired");
  }

  @Transactional()
  async release(incarnation: string) {
    await sql`delete from capybara.extension_profile_leases where incarnation=${incarnation}`.execute(
      this.kdb.db,
    );
  }
}

/** One watchdog per process incarnation, like the grant epoch. A late reply cannot
 * revive a fenced process. A clean stop releases only after the host has drained. */
@Injectable()
export class DeploymentProfileLease {
  private readonly incarnation = randomUUID();
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly owners = new CleanupOwners(
    this.signal,
    () => this.assertFresh(),
    () => this.store.cleanupCapacity(),
    () => this.store.watchCleanup(),
  );
  drainStorage(ms: number) {
    return this.owners.drain(ms);
  }
  // The watchdog and every renewal must use the same clocks and timer handles
  // for the lifetime of this lease, even if the global timers are replaced.
  private readonly clock = {
    now: performance.now.bind(performance),
    wall: Date.now,
    setTimeout,
    clearTimeout,
  };
  private heartbeat?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private deadline = 0;
  private wallDeadline = 0;
  private current?: string;
  private profile?: string;
  get generation() {
    return this.current;
  }
  constructor(
    @Inject(ProfileStore) private readonly store: ProfileStore,
    @Inject(KERNEL_LOGGER) private readonly log?: KernelLogger,
  ) {}
  async start(profile: string) {
    const started = this.clock.now(),
      wall = this.clock.wall();
    this.current = await this.store.acquire(profile, this.incarnation);
    this.profile = profile;
    this.arm(started, wall);
  }
  /** Captured only by the host after exact personal placement. Publication and
   * live revision checks run on each Create, never during setup or a probe. */
  bindStorage(
    pin: PersonalStorageIdentity,
    generation: number,
    role: string,
    live: { serving: () => boolean; checkGrant: () => Promise<boolean> },
  ) {
    this.assertFresh();
    const profile_generation = this.current;
    if (
      !profile_generation ||
      this.profile !== ["personal_storage", pin.npm, pin.version, pin.integrity].join(":")
    )
      throw new CleanupFenceError();
    const lease = { profile_generation, incarnation: this.incarnation };
    const serving = () => {
      try {
        this.assertFresh();
        return this.current === profile_generation && live.serving();
      } catch {
        return false;
      }
    };
    return new PersonalStorageAdmission(
      async (signing, signal, remainingMs) => {
        const deadline = performance.now() + remainingMs;
        const check = async () => {
          signal.throwIfAborted();
          this.assertFresh();
          if (
            !serving() ||
            !(await live.checkGrant()) ||
            !serving() ||
            performance.now() >= deadline
          )
            throw new CleanupFenceError();
          this.assertFresh();
          signal.throwIfAborted();
        };
        await check();
        const reservation = await this.store.reserve(
          pin,
          generation,
          role,
          lease,
          signing,
          deadline - performance.now(),
        );
        try {
          await check();
          return reservation;
        } catch (error) {
          await releaseReservation(reservation, this.log);
          throw error;
        }
      },
      serving,
      this.owners,
    );
  }

  private arm(started: number, wall: number) {
    this.deadline = started + FENCE_DEADLINE_MS;
    this.wallDeadline = wall + FENCE_DEADLINE_MS;
    this.assertFresh();
    this.clock.clearTimeout(this.watchdog);
    this.watchdog = this.clock
      .setTimeout(
        () => this.close(),
        Math.min(this.deadline - this.clock.now(), this.wallDeadline - this.clock.wall()),
      )
      .unref();
    this.heartbeat = this.clock
      .setTimeout(() => void this.renew().catch(() => this.close()), GRANT_EPOCH_POLL_MS)
      .unref();
  }
  assertFresh() {
    if (
      this.signal.aborted ||
      !this.current ||
      this.clock.now() >= this.deadline ||
      this.clock.wall() >= this.wallDeadline
    ) {
      this.close();
      throw new Error("Deployment profile lease is unavailable");
    }
  }
  async renew() {
    try {
      this.assertFresh();
      this.clock.clearTimeout(this.heartbeat);
      const started = this.clock.now(),
        wall = this.clock.wall();
      if (!this.current || !this.profile) throw new Error("Missing profile generation");
      await this.store.renew(this.incarnation, this.current, this.profile);
      this.assertFresh();
      this.arm(started, wall);
    } catch (error) {
      this.close();
      throw error;
    }
  }
  private close() {
    this.clock.clearTimeout(this.watchdog);
    this.clock.clearTimeout(this.heartbeat);
    this.controller.abort();
  }
  /** A failed drain or a lost fence leaves its row until database expiry. */
  async stop(drained: boolean) {
    if (this.signal.aborted) return;
    const clean = await this.drainStorage(0);
    if (this.signal.aborted) return;
    this.close();
    if (clean && drained && this.current) await this.store.release(this.incarnation);
  }
}
